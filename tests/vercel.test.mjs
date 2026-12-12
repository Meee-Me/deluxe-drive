// The Vercel server (server/vercel.js): the same Main and Hub code on Postgres (Supabase). Run: node tests/vercel.test.mjs
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createServer, pgSql } from '../server/vercel.js';

// One real Postgres (in-process) shared by Main and Hub, like one Supabase project: the
// table prefixes keep their identical names (accounts, sessions, meta) apart.
const pg = new PGlite();
const query = (text, values) => pg.query(text, values, { parsers: { 20: Number, 1700: Number } });
const O = 'https://drive.deluxemain.com';
const handle = createServer({ mainSql: pgSql(query, 'deluxe_main_'), hubSql: pgSql(query, 'deluxe_hub_'), env: { ALLOW_LOCALHOST: '0' } });
const derive = (pw, s) => pbkdf2Sync(pw, Buffer.from(s, 'hex'), 120000, 32, 'sha256').toString('hex');
async function call(method, p, { token, body, headers = {}, raw, viaRewrite } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = raw;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  // vercel.json sends every path to /api/s and keeps the real one in __path.
  const url = viaRewrite ? `${O}/api/s?__path=${p.split('?')[0]}${p.includes('?') ? '&' + p.split('?')[1] : ''}` : O + p;
  return handle(new Request(url, { method, headers: h, body: payload }));
}
let n = 0;
const ok = (m) => console.log(`ok ${++n} ${m}`);

let r = await call('GET', '/main/api/health', { viaRewrite: true });
assert.equal((await r.json()).name, 'Deluxe Main');
assert.equal(r.headers.get('access-control-allow-origin'), '*');
r = await call('OPTIONS', '/api/health', { viaRewrite: true });
assert.equal(r.status, 204);
r = await call('GET', '/nothing', {});
assert.equal(r.status, 404);
ok('both servers answer through the rewrite path, with CORS');

const salt = randomBytes(16).toString('hex'), hash = derive('password123', salt);
r = await call('POST', '/main/api/accounts', { body: { name: 'Vercel One', salt, hash } });
assert.ok(r.status < 300, 'account created');
const mainToken = (await r.json()).token;
assert.ok(mainToken, 'an account is made in the async database');
r = await call('POST', '/main/api/auth/login', { body: { name: 'Vercel One', hash } });
assert.equal(r.status, 200, 'the same account signs in again');
ok('accounts are saved and read back through async SQL');

r = await call('POST', '/main/api/connect/approve', { token: mainToken, body: { return: `${O}/` } });
const code = /deluxe_code=(\w+)/.exec((await r.json()).redirect)[1];
r = await call('POST', '/main/api/connect/exchange', { body: { code }, headers: { Origin: O } });
assert.equal(r.status, 200, 'drive.deluxemain.com may sign in');
const driveToken = (await r.json()).token;
r = await call('PUT', '/api/db/blobs/f1', { token: driveToken, raw: new TextEncoder().encode('hello'), headers: { 'Content-Length': '5' } });
assert.equal(r.status, 201, 'Drive accepts the key: the Hub checked it with Main');
r = await call('GET', '/api/db/blobs/f1', { token: driveToken });
assert.equal(await r.text(), 'hello', 'the file comes back from the database');
ok('drive.deluxemain.com signs in, stores a file and reads it back');

r = await call('POST', '/main/api/account/delete', { token: mainToken, body: { hash } });
assert.equal(r.status, 200);
r = await call('GET', '/api/db/blobs/f1', { token: driveToken });
assert.notEqual(r.status, 200, 'the file is gone');
ok('deleting the account empties its files');
r = await pg.query(`SELECT c.relname AS t, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'`);
assert.ok(r.rows.length >= 13 && r.rows.every((x) => x.t.startsWith('deluxe_') && x.rls), 'every table is prefixed and has row-level security on');
ok('both servers share one database without clashing, and every table is closed to the public API');
console.log(`all ${n} passed`);
