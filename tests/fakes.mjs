import { DatabaseSync } from 'node:sqlite';

export class NodeSql {
  constructor() { this.db = new DatabaseSync(':memory:'); }
  exec(query, ...params) {
    // The Durable Object takes ArrayBuffer for BLOBs; node:sqlite wants bytes.
    params = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
    const stmt = this.db.prepare(query);
    if (/^\s*(select|with)/i.test(query)) {
      const rows = stmt.all(...params);
      return { toArray: () => rows };
    }
    stmt.run(...params);
    return { toArray: () => [] };
  }
}

export class FakeR2 {
  constructor() { this.m = new Map(); }
  async put(key, body, opts) {
    let buf;
    if (body && typeof body.getReader === 'function') buf = new Uint8Array(await new Response(body).arrayBuffer());
    else buf = new Uint8Array(body);
    this.m.set(key, { buf, type: opts?.httpMetadata?.contentType });
    return { size: buf.length };
  }
  async get(key, opts) {
    const e = this.m.get(key); if (!e) return null;
    let b = e.buf;
    if (opts?.range) b = b.slice(opts.range.offset, opts.range.offset + opts.range.length);
    return { body: new Response(b).body, size: b.length };
  }
  async delete(keys) { for (const k of [].concat(keys)) this.m.delete(k); }
  async list({ prefix = '' } = {}) {
    const objects = [...this.m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key }));
    return { objects, truncated: false };
  }
}


// A stand-in for the @vercel/blob module (a private store in memory): the same rules that matter here.
export class FakeBlob {
  constructor() { this.m = new Map(); }
  async put(path, body, o = {}) {
    if (o.allowOverwrite === false && this.m.has(path)) throw new Error('This blob already exists, use `allowOverwrite: true` to overwrite it.');
    this.m.set(path, { text: String(body), at: new Date().toISOString() });
    return { pathname: path };
  }
  async get(path) {
    const e = this.m.get(path);
    return e ? { statusCode: 200, stream: new Response(e.text).body } : null;
  }
  async list({ prefix = '', cursor, limit = 1000 } = {}) {
    const all = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
    const from = cursor ? Number(cursor) : 0;
    const page = all.slice(from, from + limit);
    return { blobs: page.map((k) => ({ pathname: k, size: this.m.get(k).text.length, uploadedAt: this.m.get(k).at })), hasMore: from + limit < all.length, cursor: String(from + limit) };
  }
  async del(paths) { for (const p of [].concat(paths)) this.m.delete(p); }
}
