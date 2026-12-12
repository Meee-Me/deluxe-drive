// The whole server with Deluxe Main's accounts and sessions in (fake) Vercel Blob. Run: node tests/blob-main.test.mjs
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createServer, pgSql } from '../server/vercel.js';
import { blobRepo } from '../worker/main/repo-blob.js';
import { FakeBlob } from './fakes.mjs';

// One real Postgres (in-process) shared by Main and Hub, like one Supabase project: the
// table prefixes keep their identical names (accounts, sessions, meta) apart.
const fakeBlob = new FakeBlob();
const objects = new Map();
const store = { name: 'fake', directToken: async (key, size) => `tok:${key}:${size}`, size: async (key) => (objects.has(key) ? objects.get(key) : null), delete: async (k) => { [].concat(k).forEach((x) => objects.delete(x)); }, deletePrefix: async () => {}, put: async () => ({ size: 0 }), get: async () => null };
const pg = new PGlite();
const query = (text, values) => pg.query(text, values, { parsers: { 20: Number, 1700: Number } });
const O = 'https://drive.deluxemain.com';
const handle = createServer({ mainSql: pgSql(query, 'deluxe_main_'), hubSql: pgSql(query, 'deluxe_hub_'), env: { ALLOW_LOCALHOST: '0' }, store, mainRepo: blobRepo(fakeBlob) });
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

const salt = randomBytes(16).toString('hex'), hash = derive('password123', salt);
let r = await call('POST', '/main/api/accounts', { body: { name: 'Blob One', salt, hash } });
assert.ok(r.status < 300);
const mainToken = (await r.json()).token;
assert.ok([...fakeBlob.m.keys()].some((k) => k.startsWith('main/a/')), 'the account is a file in Blob');
r = await call('POST', '/main/api/accounts', { body: { name: 'blob one', salt, hash } });
assert.ok(r.status >= 400, 'the same name is refused');
r = await call('POST', '/main/api/auth/login', { body: { name: 'Blob One', hash } });
assert.equal(r.status, 200);
r = await call('POST', '/main/api/connect/approve', { token: mainToken, body: { return: `${O}/` } });
const code = /deluxe_code=(\w+)/.exec((await r.json()).redirect)[1];
r = await call('POST', '/main/api/connect/exchange', { body: { code }, headers: { Origin: O } });
assert.equal(r.status, 200);
const token = (await r.json()).token;
r = await call('POST', '/main/api/connect/exchange', { body: { code }, headers: { Origin: O } });
assert.ok(r.status >= 400, 'the code works once');
r = await call('PUT', '/api/db/blobs/f1', { token, raw: new TextEncoder().encode('hi'), headers: { 'Content-Length': '2' } });
assert.equal(r.status, 201, 'Drive accepts a key made in Blob');
r = await call('POST', '/main/api/account/delete', { token: mainToken, body: { hash } });
assert.equal(r.status, 200);
assert.deepEqual([...fakeBlob.m.keys()].filter((k) => /\/(a|s|sa|g|c|ca)\//.test(k)), [], 'deleting the account leaves no sign-in files');
ok('accounts, sessions and codes live in Blob and work end to end');
console.log(`all ${n} passed`);
