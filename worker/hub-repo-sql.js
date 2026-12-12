// Deluxe Drive's hub storage on SQL (Durable Object SQLite, or Postgres through server/vercel.js).
// Same methods as hub-repo-blob.js (Vercel Blob). The legacy* methods serve old Drive-only accounts, which only exist on SQL.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS accounts (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, name_lc TEXT NOT NULL UNIQUE,
     salt TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS nodes (
     account_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (account_id, id))`,
  `CREATE TABLE IF NOT EXISTS settings (
     account_id TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (account_id, key))`,
  `CREATE TABLE IF NOT EXISTS blobs (
     account_id TEXT NOT NULL, id TEXT NOT NULL, mime TEXT, size INTEGER, updated_at INTEGER,
     PRIMARY KEY (account_id, id))`,
  `CREATE TABLE IF NOT EXISTS shares (
     token TEXT PRIMARY KEY, account_id TEXT NOT NULL, blob_id TEXT NOT NULL, name TEXT, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT, scope TEXT, created_at INTEGER, expires_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS link_codes (
     code_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS chunks (key TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, idx))`,
];

export function hubSqlRepo(sql) {
  const all = async (query, ...params) => (await sql.exec(query, ...params)).toArray();
  const one = async (query, ...params) => (await all(query, ...params))[0] || null;
  const run = async (query, ...params) => { await sql.exec(query, ...params); };
  return {
    name: 'sql',
    async init() {
      for (const statement of SCHEMA) await sql.exec(statement);
      try {
        await sql.exec(`ALTER TABLE blobs ADD COLUMN name TEXT`);
      } catch (error) {
        /* already there */
      }
    },

    /* old Drive-only accounts, their file list and settings (moved to Deluxe Main when their owner signs in) */
    legacyAccount: (id) => one(`SELECT * FROM accounts WHERE id = ?`, id),
    legacyAccountByNameLc: (lc) => one(`SELECT * FROM accounts WHERE name_lc = ?`, lc),
    async deleteLegacyAccount(id) {
      await run(`DELETE FROM accounts WHERE id = ?`, id);
      await run(`DELETE FROM sessions WHERE user_id = ?`, id);
      await run(`DELETE FROM link_codes WHERE account_id = ?`, id);
    },
    async legacyNodes(accountId) { return (await all(`SELECT json FROM nodes WHERE account_id = ?`, accountId)).map((row) => row.json); },
    legacySettings: (accountId) => all(`SELECT key, json FROM settings WHERE account_id = ?`, accountId),
    async clearLegacyData(accountId) {
      await run(`DELETE FROM nodes WHERE account_id = ?`, accountId);
      await run(`DELETE FROM settings WHERE account_id = ?`, accountId);
    },
    async meta(key) { const row = await one(`SELECT value FROM meta WHERE key = ?`, key); return row ? row.value : null; },
    metaIfAbsent: (key, value) => run(`INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, key, value),

    /* file records (what a stored file is called, how big it is) */
    blobRow: (accountId, id) => one(`SELECT mime, size, updated_at, name FROM blobs WHERE account_id = ? AND id = ?`, accountId, id),
    saveBlobRow: (r) => run(
      `INSERT INTO blobs (account_id, id, mime, size, updated_at, name) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, id) DO UPDATE SET mime = excluded.mime, size = excluded.size,
         updated_at = excluded.updated_at, name = excluded.name`, r.account_id, r.id, r.mime, r.size, r.updated_at, r.name),
    deleteBlobRow: (accountId, id) => run(`DELETE FROM blobs WHERE account_id = ? AND id = ?`, accountId, id),
    async usage(accountId) {
      const row = await one(`SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM blobs WHERE account_id = ?`, accountId);
      return { files: Number(row.files) || 0, bytes: Number(row.bytes) || 0 };
    },
    async clearAccount(accountId) {
      for (const table of ['nodes', 'settings', 'blobs', 'shares']) await run(`DELETE FROM ${table} WHERE account_id = ?`, accountId);
    },

    /* share links */
    shareFor: (accountId, blobId) => one(`SELECT token FROM shares WHERE account_id = ? AND blob_id = ?`, accountId, blobId),
    renameShare: (token, name) => run(`UPDATE shares SET name = ? WHERE token = ?`, name, token),
    addShare: (s) => run(`INSERT INTO shares (token, account_id, blob_id, name, created_at) VALUES (?, ?, ?, ?, ?)`, s.token, s.account_id, s.blob_id, s.name, s.created_at),
    shareByToken: (token) => one(`SELECT * FROM shares WHERE token = ?`, token),
    deleteShares: (accountId, blobId) => run(`DELETE FROM shares WHERE account_id = ? AND blob_id = ?`, accountId, blobId),
    listShares: (accountId) => all(`SELECT * FROM shares WHERE account_id = ? ORDER BY created_at DESC`, accountId),
  };
}
