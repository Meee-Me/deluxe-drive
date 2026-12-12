// Deluxe Main's storage on SQL (Durable Object SQLite, or Postgres through server/vercel.js).
// Every method is async. The same methods exist in repo-blob.js (Vercel Blob).
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS accounts (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, name_lc TEXT NOT NULL UNIQUE, handle TEXT NOT NULL UNIQUE,
     salt TEXT NOT NULL, verifier TEXT NOT NULL, created_at INTEGER, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, app TEXT NOT NULL,
     created_at INTEGER, expires_at INTEGER, last_seen INTEGER)`,
  `CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id, app)`,
  `CREATE TABLE IF NOT EXISTS grants (account_id TEXT NOT NULL, app TEXT NOT NULL, created_at INTEGER, PRIMARY KEY (account_id, app))`,
  `CREATE TABLE IF NOT EXISTS device_codes (
     code_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS codes (
     code_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, app TEXT NOT NULL, origin TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS data (
     account_id TEXT NOT NULL, app TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER,
     PRIMARY KEY (account_id, app, key))`,
];

export function sqlRepo(sql) {
  const all = async (query, ...params) => (await sql.exec(query, ...params)).toArray();
  const one = async (query, ...params) => (await all(query, ...params))[0] || null;
  const run = async (query, ...params) => { await sql.exec(query, ...params); };
  return {
    name: 'sql',

    // Creates the tables once, on the first request (the database may be remote).
    async init() {
      for (const statement of SCHEMA) await sql.exec(statement);
      try {
        await sql.exec(`ALTER TABLE device_codes ADD COLUMN made_by TEXT DEFAULT ''`);
      } catch (error) {
        /* already there */
      }
    },

    /* accounts */
    account: (id) => one(`SELECT * FROM accounts WHERE id = ?`, id),
    accountByNameLc: (lc) => one(`SELECT * FROM accounts WHERE name_lc = ?`, lc),
    accountByHandle: (handle) => one(`SELECT * FROM accounts WHERE handle = ?`, handle),
    insertAccount: (a) => run(
      `INSERT INTO accounts (id, name, name_lc, handle, salt, verifier, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      a.id, a.name, a.name_lc, a.handle, a.salt, a.verifier, a.created_at, a.updated_at
    ),
    renameAccount: (id, name, ts) => run(`UPDATE accounts SET name = ?, name_lc = ?, updated_at = ? WHERE id = ?`, name, name.toLowerCase(), ts, id),
    setPassword: (id, salt, verifier, ts) => run(`UPDATE accounts SET salt = ?, verifier = ?, updated_at = ? WHERE id = ?`, salt, verifier, ts, id),
    async deleteAccountAll(id) {
      await run(`DELETE FROM accounts WHERE id = ?`, id);
      for (const table of ['sessions', 'grants', 'codes', 'device_codes', 'data']) await run(`DELETE FROM ${table} WHERE account_id = ?`, id);
    },

    /* meta */
    async meta(key) { const row = await one(`SELECT value FROM meta WHERE key = ?`, key); return row ? row.value : null; },
    metaIfAbsent: (key, value) => run(`INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, key, value),

    /* sessions */
    async addSession(s, now) {
      await run(`DELETE FROM sessions WHERE expires_at <= ?`, now);
      await run(
        `INSERT INTO sessions (token_hash, account_id, app, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`,
        s.token_hash, s.account_id, s.app, s.created_at, s.expires_at, s.last_seen
      );
    },
    session: (hash) => one(`SELECT * FROM sessions WHERE token_hash = ?`, hash),
    touchSession: (hash, last, expires) => run(`UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?`, last, expires, hash),
    deleteSession: (hash) => run(`DELETE FROM sessions WHERE token_hash = ?`, hash),
    // { app, count, last_seen } for each other website this account is signed in to.
    appSessions: (accountId, now) => all(
      `SELECT app, COUNT(*) AS count, MAX(last_seen) AS last_seen FROM sessions
       WHERE account_id = ? AND app != 'main' AND expires_at > ? GROUP BY app`, accountId, now),
    // Ends sessions of an account: all but exceptHash, or only one app's (or only main's, with exceptHash).
    async deleteSessions(accountId, { app, exceptHash } = {}) {
      if (app && exceptHash) await run(`DELETE FROM sessions WHERE account_id = ? AND app = ? AND token_hash != ?`, accountId, app, exceptHash);
      else if (app) await run(`DELETE FROM sessions WHERE account_id = ? AND app = ?`, accountId, app);
      else await run(`DELETE FROM sessions WHERE account_id = ? AND token_hash != ?`, accountId, exceptHash);
    },

    /* grants */
    addGrant: (accountId, app, ts) => run(`INSERT OR IGNORE INTO grants (account_id, app, created_at) VALUES (?, ?, ?)`, accountId, app, ts),
    async hasGrant(accountId, app) { return !!(await one(`SELECT 1 AS ok FROM grants WHERE account_id = ? AND app = ?`, accountId, app)); },
    deleteGrant: (accountId, app) => run(`DELETE FROM grants WHERE account_id = ? AND app = ?`, accountId, app),

    /* one-time sign-in codes (a new one replaces the account's earlier one for that app) */
    async addCode(c, now) {
      await run(`DELETE FROM codes WHERE expires_at <= ? OR (account_id = ? AND app = ?)`, now, c.account_id, c.app);
      await run(`INSERT INTO codes (code_hash, account_id, app, origin, expires_at) VALUES (?, ?, ?, ?, ?)`, c.code_hash, c.account_id, c.app, c.origin, c.expires_at);
    },
    // Uses a code up: its row, or null when there is none (or someone else just used it).
    async takeCode(hash) {
      const row = await one(`SELECT * FROM codes WHERE code_hash = ?`, hash);
      if (row) await run(`DELETE FROM codes WHERE code_hash = ?`, hash);
      return row;
    },

    /* device codes (one per account at a time) */
    async addDeviceCode(c, now) {
      await run(`DELETE FROM device_codes WHERE account_id = ? OR expires_at <= ?`, c.account_id, now);
      await run(`INSERT INTO device_codes (code_hash, account_id, expires_at, made_by) VALUES (?, ?, ?, ?)`, c.code_hash, c.account_id, c.expires_at, c.made_by);
    },
    async takeDeviceCode(hash) {
      const row = await one(`SELECT * FROM device_codes WHERE code_hash = ?`, hash);
      if (row) await run(`DELETE FROM device_codes WHERE code_hash = ?`, hash);
      return row;
    },

    /* each website's saved items */
    listData: (accountId, app, prefix, desc, count, values) => all(
      `SELECT key, ${values ? 'json,' : ''} updated_at FROM data
       WHERE account_id = ? AND app = ? AND substr(key, 1, ?) = ?
       ORDER BY key ${desc ? 'DESC' : 'ASC'} LIMIT ?`, accountId, app, prefix.length, prefix, count),
    getData: (accountId, app, key) => one(`SELECT json, updated_at FROM data WHERE account_id = ? AND app = ? AND key = ?`, accountId, app, key),
    putData: (accountId, app, key, json, ts) => run(
      `INSERT INTO data (account_id, app, key, json, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (account_id, app, key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`, accountId, app, key, json, ts),
    deleteData: (accountId, app, key) => run(`DELETE FROM data WHERE account_id = ? AND app = ? AND key = ?`, accountId, app, key),
    clearData: (accountId, app, prefix) => run(`DELETE FROM data WHERE account_id = ? AND app = ? AND substr(key, 1, ?) = ?`, accountId, app, prefix.length, prefix),
    usage: (accountId) => all(`SELECT app, COUNT(*) AS items, COALESCE(SUM(LENGTH(json)), 0) AS bytes FROM data WHERE account_id = ? GROUP BY app`, accountId),
  };
}
