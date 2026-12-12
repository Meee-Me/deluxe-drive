// Deluxe Main's storage on Vercel Blob (a PRIVATE store): one small JSON file per item.
// Same methods as repo-sql.js. `blob` is the @vercel/blob module (or a stand-in in tests).
//
//   a/<id>                account                    n/<sha256 name_lc>   -> { id }   (unique name)
//   h/<sha256 handle>     -> { id } (unique handle)  m/<key>              meta
//   s/<token_hash>        session                    sa/<account>/<token_hash>  session index
//   g/<account>/<app>     grant                      c/<hash>  code      ca/<account>/<app>  -> { hash }
//   d/<hash>  device code   da/<account> -> { hash }  u/<kind>/<hash>  "used" marker
//   k/<account>/<app>/<key>  saved item { json, updated_at }
//
// Blob has no queries and no locking, so: a name or handle is claimed by creating its file with allowOverwrite:false (only one
// creator wins), and a one-time code is spent by creating its "used" marker (only one spender wins).
// shortcut: two edits to the SAME account at once can overwrite each other (last write wins), and listing a big
// saved-items folder reads every item; move to a database when either matters.

const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (text) => hex(await crypto.subtle.digest('SHA-256', enc.encode(String(text))));
const gone = (e) => !!e && (e.name === 'BlobNotFoundError' || /not.?found/i.test(String(e.message || '')));
const taken = (e) => /already exists/i.test(String((e && e.message) || ''));

export function blobRepo(blob, { prefix = 'main/' } = {}) {
  const P = (path) => prefix + path;

  async function read(path) {
    try {
      const got = await blob.get(P(path), { access: 'private', useCache: false });
      if (!got || !got.stream) return null;
      return JSON.parse(await new Response(got.stream).text());
    } catch (error) {
      if (gone(error)) return null;
      throw error;
    }
  }
  // create: true makes it fail (false) when the file is already there.
  async function write(path, value, create = false) {
    try {
      await blob.put(P(path), JSON.stringify(value), { access: 'private', addRandomSuffix: false, allowOverwrite: !create, contentType: 'application/json' });
      return true;
    } catch (error) {
      if (create && taken(error)) return false;
      throw error;
    }
  }
  async function remove(paths) {
    const list = [].concat(paths).filter(Boolean).map(P);
    for (let i = 0; i < list.length; i += 100) await blob.del(list.slice(i, i + 100));
  }
  async function list(path) {
    const out = [];
    let cursor;
    do {
      const page = await blob.list({ prefix: P(path), cursor, limit: 1000 });
      for (const b of page.blobs) out.push({ path: b.pathname.slice(prefix.length), size: b.size, at: new Date(b.uploadedAt).getTime() || 0 });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  }
  async function many(items, fn, width = 16) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
    }));
    return out;
  }
  const unique = (what) => Object.assign(new Error(`UNIQUE constraint failed: accounts.${what}`), { code: 'unique' });

  // The sessions of an account, with their index files.
  async function sessionsOf(accountId) {
    const entries = await list(`sa/${accountId}/`);
    return many(entries, async (e) => ({ hash: e.path.split('/').pop(), ...(await read(e.path)) }));
  }
  async function dropSessions(accountId, rows) {
    await remove(rows.flatMap((r) => [`s/${r.hash}`, `sa/${accountId}/${r.hash}`]));
  }
  // Spends a one-time item: its row, or null if none or someone else spent it first.
  async function spend(kind, hash) {
    const row = await read(`${kind}/${hash}`);
    if (!row) return null;
    if (!(await write(`u/${kind}/${hash}`, { at: Date.now() }, true))) return null;
    const stillThere = await read(`${kind}/${hash}`); // a rival may have finished and cleaned up between our two steps
    await remove([`${kind}/${hash}`, `u/${kind}/${hash}`]);
    return stillThere ? row : null;
  }

  return {
    name: 'blob',
    async init() {},

    /* accounts */
    account: (id) => read(`a/${id}`),
    async accountByNameLc(lc) { const i = await read(`n/${await sha(lc)}`); return i ? read(`a/${i.id}`) : null; },
    async accountByHandle(handle) { const i = await read(`h/${await sha(handle)}`); return i ? read(`a/${i.id}`) : null; },
    async insertAccount(a) {
      const nameKey = `n/${await sha(a.name_lc)}`, handleKey = `h/${await sha(a.handle)}`;
      if (!(await write(nameKey, { id: a.id }, true))) throw unique('name_lc');
      if (!(await write(handleKey, { id: a.id }, true))) { await remove(nameKey); throw unique('handle'); }
      await write(`a/${a.id}`, a);
    },
    async renameAccount(id, name, ts) {
      const a = await read(`a/${id}`);
      if (!a) return;
      const lc = name.toLowerCase();
      if (lc !== a.name_lc) {
        if (!(await write(`n/${await sha(lc)}`, { id }, true))) throw unique('name_lc');
        await remove(`n/${await sha(a.name_lc)}`);
      }
      await write(`a/${id}`, { ...a, name, name_lc: lc, updated_at: ts });
    },
    async setPassword(id, salt, verifier, ts) {
      const a = await read(`a/${id}`);
      if (a) await write(`a/${id}`, { ...a, salt, verifier, updated_at: ts });
    },
    async deleteAccountAll(id) {
      const a = await read(`a/${id}`);
      await dropSessions(id, await sessionsOf(id));
      const codes = await Promise.all([read(`ca/${id}`), read(`da/${id}`)]);
      const paths = [`ca/${id}`, `da/${id}`];
      if (codes[0]) paths.push(`c/${codes[0].hash}`, `u/c/${codes[0].hash}`);
      if (codes[1]) paths.push(`d/${codes[1].hash}`, `u/d/${codes[1].hash}`);
      for (const prefixPath of [`ca/${id}/`, `g/${id}/`, `k/${id}/`]) {
        for (const e of await list(prefixPath)) {
          paths.push(e.path);
          if (prefixPath === `ca/${id}/`) { const p = await read(e.path); if (p) paths.push(`c/${p.hash}`, `u/c/${p.hash}`); }
        }
      }
      if (a) paths.push(`a/${id}`, `n/${await sha(a.name_lc)}`, `h/${await sha(a.handle)}`);
      await remove(paths);
    },

    /* meta */
    async meta(key) { const m = await read(`m/${key}`); return m ? m.value : null; },
    async metaIfAbsent(key, value) { await write(`m/${key}`, { value }, true); },

    /* sessions */
    async addSession(s, now) {
      // Tidy this account's expired sessions as we go.
      const old = (await sessionsOf(s.account_id)).filter((r) => r.expires_at <= now);
      if (old.length) await dropSessions(s.account_id, old);
      await write(`s/${s.token_hash}`, s);
      await write(`sa/${s.account_id}/${s.token_hash}`, { app: s.app, last_seen: s.last_seen, expires_at: s.expires_at });
    },
    session: (hash) => read(`s/${hash}`),
    async touchSession(hash, last, expires) {
      const s = await read(`s/${hash}`);
      if (!s) return;
      await write(`s/${hash}`, { ...s, last_seen: last, expires_at: expires });
      await write(`sa/${s.account_id}/${hash}`, { app: s.app, last_seen: last, expires_at: expires });
    },
    async deleteSession(hash) {
      const s = await read(`s/${hash}`);
      await remove([`s/${hash}`, s && `sa/${s.account_id}/${hash}`]);
    },
    async appSessions(accountId, now) {
      const by = new Map();
      for (const r of await sessionsOf(accountId)) {
        if (r.app === 'main' || r.expires_at <= now) continue;
        const e = by.get(r.app) || { app: r.app, count: 0, last_seen: 0 };
        e.count += 1;
        e.last_seen = Math.max(e.last_seen, r.last_seen || 0);
        by.set(r.app, e);
      }
      return [...by.values()];
    },
    async deleteSessions(accountId, { app, exceptHash } = {}) {
      const rows = (await sessionsOf(accountId)).filter((r) => (!app || r.app === app) && r.hash !== exceptHash);
      await dropSessions(accountId, rows);
    },

    /* grants */
    addGrant: (accountId, app, ts) => write(`g/${accountId}/${app}`, { created_at: ts }),
    async hasGrant(accountId, app) { return !!(await read(`g/${accountId}/${app}`)); },
    deleteGrant: (accountId, app) => remove(`g/${accountId}/${app}`),

    /* one-time sign-in codes */
    async addCode(c, now) {
      const pointer = `ca/${c.account_id}/${c.app}`;
      const prev = await read(pointer);
      if (prev) await remove([`c/${prev.hash}`, `u/c/${prev.hash}`]);
      await write(`c/${c.code_hash}`, c);
      await write(pointer, { hash: c.code_hash });
    },
    takeCode: (hash) => spend('c', hash),

    /* device codes */
    async addDeviceCode(c, now) {
      const prev = await read(`da/${c.account_id}`);
      if (prev) await remove([`d/${prev.hash}`, `u/d/${prev.hash}`]);
      await write(`d/${c.code_hash}`, c);
      await write(`da/${c.account_id}`, { hash: c.code_hash });
    },
    takeDeviceCode: (hash) => spend('d', hash),

    /* each website's saved items */
    async listData(accountId, app, prefix, desc, count, values) {
      const base = `k/${accountId}/${app}/`;
      const entries = (await list(base + prefix)).map((e) => ({ ...e, key: e.path.slice(base.length) }));
      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      if (desc) entries.reverse();
      const chosen = entries.slice(0, count);
      if (!values) return chosen.map((e) => ({ key: e.key, updated_at: e.at }));
      return (await many(chosen, async (e) => { const v = await read(e.path); return v && { key: e.key, json: v.json, updated_at: v.updated_at }; })).filter(Boolean);
    },
    async getData(accountId, app, key) { return read(`k/${accountId}/${app}/${key}`); },
    putData: (accountId, app, key, json, ts) => write(`k/${accountId}/${app}/${key}`, { json, updated_at: ts }),
    deleteData: (accountId, app, key) => remove(`k/${accountId}/${app}/${key}`),
    async clearData(accountId, app, prefix) {
      await remove((await list(`k/${accountId}/${app}/${prefix}`)).map((e) => e.path));
    },
    async usage(accountId) {
      const by = new Map();
      for (const e of await list(`k/${accountId}/`)) {
        const app = e.path.split('/')[2];
        const u = by.get(app) || { app, items: 0, bytes: 0 };
        u.items += 1;
        u.bytes += e.size;
        by.set(app, u);
      }
      return [...by.values()];
    },
  };
}
