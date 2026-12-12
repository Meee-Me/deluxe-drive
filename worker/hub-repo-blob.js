// Deluxe Drive's hub storage on Vercel Blob (a PRIVATE store): file records and share links as small JSON files.
// Same methods as hub-repo-sql.js. The file contents themselves are in server/blob-store.js.
//
//   b/<account>/<id>       file record { mime, size, updated_at, name }
//   sh/<token>             share link { token, account_id, blob_id, name, created_at }
//   sb/<account>/<id>      -> { token }   (finds the share link of a file)
//   m/<key>                meta
// Old Drive-only accounts never existed on Vercel, so the legacy* methods have nothing to return.
// shortcut: usage() reads every file record of the account; fine for thousands of files, then keep a running total.
import { blobKv } from './blob-kv.js';

export function hubBlobRepo(blob, { prefix = 'hub/' } = {}) {
  const { read, write, remove, list, many } = blobKv(blob, prefix);
  return {
    name: 'blob',
    async init() {},

    legacyAccount: async () => null,
    legacyAccountByNameLc: async () => null,
    deleteLegacyAccount: async () => {},
    legacyNodes: async () => [],
    legacySettings: async () => [],
    clearLegacyData: async () => {},
    async meta(key) { const m = await read(`m/${key}`); return m ? m.value : null; },
    async metaIfAbsent(key, value) { await write(`m/${key}`, { value }, true); },

    /* file records */
    blobRow: (accountId, id) => read(`b/${accountId}/${id}`),
    saveBlobRow: (r) => write(`b/${r.account_id}/${r.id}`, { mime: r.mime, size: r.size, updated_at: r.updated_at, name: r.name }),
    deleteBlobRow: (accountId, id) => remove(`b/${accountId}/${id}`),
    async usage(accountId) {
      const rows = await many(await list(`b/${accountId}/`), (e) => read(e.path));
      return { files: rows.filter(Boolean).length, bytes: rows.reduce((n, r) => n + (r ? Number(r.size) || 0 : 0), 0) };
    },
    async clearAccount(accountId) {
      const pointers = await list(`sb/${accountId}/`);
      const tokens = await many(pointers, (e) => read(e.path));
      await remove([
        ...(await list(`b/${accountId}/`)).map((e) => e.path),
        ...pointers.map((e) => e.path),
        ...tokens.filter(Boolean).map((p) => `sh/${p.token}`),
      ]);
    },

    /* share links */
    shareFor: (accountId, blobId) => read(`sb/${accountId}/${blobId}`),
    async renameShare(token, name) {
      const s = await read(`sh/${token}`);
      if (s) await write(`sh/${token}`, { ...s, name });
    },
    async addShare(s) {
      await write(`sh/${s.token}`, s);
      await write(`sb/${s.account_id}/${s.blob_id}`, { token: s.token });
    },
    shareByToken: (token) => read(`sh/${token}`),
    async deleteShares(accountId, blobId) {
      const p = await read(`sb/${accountId}/${blobId}`);
      await remove([`sb/${accountId}/${blobId}`, p && `sh/${p.token}`]);
    },
    async listShares(accountId) {
      const pointers = await many(await list(`sb/${accountId}/`), (e) => read(e.path));
      const rows = await many(pointers.filter(Boolean), (p) => read(`sh/${p.token}`));
      return rows.filter(Boolean).sort((a, b) => b.created_at - a.created_at);
    },
  };
}
