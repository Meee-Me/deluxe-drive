// Big files go straight to Vercel Blob; the server only hands out a token and records the file. Run: node tests/direct.test.mjs
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createServer, pgSql } from '../server/vercel.js';

// One real Postgres (in-process) shared by Main and Hub, like one Supabase project: the
// table prefixes keep their identical names (accounts, sessions, meta) apart.
const objects = new Map();
const store = { name: 'fake', directToken: async (key, size) => `tok:${key}:${size}`, size: async (key) => (objects.has(key) ? objects.get(key) : null), delete: async (k) => { [].concat(k).forEach((x) => objects.delete(x)); }, deletePrefix: async () => {}, put: async () => ({ size: 0 }), get: async () => null };
const pg = new PGlite();
const query = (text, values) => pg.query(text, values, { parsers: { 20: Number, 1700: Number } });
const O = 'https://drive.deluxemain.com';
const handle = createServer({ mainSql: pgSql(query, 'deluxe_main_'), hubSql: pgSql(query, 'deluxe_hub_'), env: { ALLOW_LOCALHOST: '0' }, store });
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

let r = await call('POST', '/main/api/accounts', { body: { name: 'Big One', salt: 'aa'.repeat(16), hash: derive('password123', 'aa'.repeat(16)) } });
const mainToken = (await r.json()).token;
r = await call('POST', '/main/api/connect/approve', { token: mainToken, body: { return: `${O}/` } });
const code = /deluxe_code=(\w+)/.exec((await r.json()).redirect)[1];
r = await call('POST', '/main/api/connect/exchange', { body: { code }, headers: { Origin: O } });
const token = (await r.json()).token;

r = await call('GET', '/api/health', {});
assert.equal((await r.json()).limits.direct, true, 'the server says direct uploads work');
r = await call('POST', '/api/db/blobs/big1/direct', { token, body: { size: 10 * 1024 * 1024 } });
const grant = await r.json();
assert.equal(r.status, 200);
assert.match(grant.pathname, /^b\/.+\/big1$/, 'the token is for this account\'s own file');
r = await call('POST', '/api/db/blobs/big1/direct', { token, body: { size: 10 ** 12 } });
assert.equal(r.status, 413, 'too big is refused before any upload');
r = await call('POST', '/api/db/blobs/big1/commit', { token, body: { mime: 'video/mp4', name: 'a.mp4' } });
assert.equal(r.status, 404, 'commit without an upload is refused');
objects.set(grant.pathname, 10 * 1024 * 1024);
r = await call('POST', '/api/db/blobs/big1/commit', { token, body: { mime: 'video/mp4', name: 'a.mp4' } });
assert.equal(r.status, 201);
assert.equal((await r.json()).size, 10 * 1024 * 1024);
ok('big file: token, upload, commit; refusals before and after');
console.log(`all ${n} passed`);
