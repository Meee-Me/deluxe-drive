// Deluxe Main AND Deluxe Drive entirely on (fake) Vercel Blob, with no database: sign up, sign in to Drive, store a file, share it.
// Run: node tests/blob-all.test.mjs
import assert from 'node:assert/strict';
import { createServer } from '../server/vercel.js';
import { blobRepo } from '../worker/main/repo-blob.js';
import { hubBlobRepo } from '../worker/hub-repo-blob.js';
import { FakeBlob } from './fakes.mjs';

const kv = new FakeBlob();
const files = new Map(); // stand-in for the file contents store (server/blob-store.js)
const store = {
  name: 'fake',
  put: async (key, body) => { const b = new Uint8Array(await new Response(body).arrayBuffer()); files.set(key, b); return { size: b.length }; },
  get: async (key, o) => { const b = files.get(key); if (!b) return null; const s = o && o.range ? b.slice(o.range.offset, o.range.offset + o.range.length) : b; return { body: new Response(s).body, size: s.length }; },
  delete: async (k) => { [].concat(k).forEach((x) => files.delete(x)); },
  deletePrefix: async (p) => { for (const k of [...files.keys()]) if (k.startsWith(p)) files.delete(k); },
};
const handle = createServer({ env: { ALLOW_LOCALHOST: '0' }, store, mainRepo: blobRepo(kv), hubRepo: hubBlobRepo(kv) });
const O = 'https://drive.deluxemain.com';
const call = (method, p, { token, body, raw, headers = {} } = {}) => {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return handle(new Request(O + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : raw }));
};

let r = await call('POST', '/main/api/accounts', { body: { name: 'All Blob', salt: 'aa'.repeat(16), hash: 'bb'.repeat(32) } });
const mainToken = (await r.json()).token;
r = await call('POST', '/main/api/connect/approve', { token: mainToken, body: { return: `${O}/` } });
const code = /deluxe_code=(\w+)/.exec((await r.json()).redirect)[1];
r = await call('POST', '/main/api/connect/exchange', { body: { code }, headers: { Origin: O } });
const T = (await r.json()).token;
r = await call('PUT', '/api/db/blobs/f1', { token: T, raw: new TextEncoder().encode('hello'), headers: { 'Content-Length': '5', 'X-Deluxe-Name': 'a.txt' } });
assert.equal(r.status, 201);
r = await call('GET', '/api/db/blobs/f1', { token: T });
assert.equal(await r.text(), 'hello');
r = await call('GET', '/api/db/usage', { token: T });
assert.deepEqual(await r.json(), { files: 1, bytes: 5 });
r = await call('POST', '/api/files/f1/share', { token: T });
assert.ok(r.status < 300, 'a share link is made');
const share = await r.json();
const tok = share.token || /s\/([0-9a-f]+)/.exec(share.url || '')[1];
r = await call('GET', `/s/${tok}`);
assert.equal(await r.text(), 'hello', 'the share link opens the file');
r = await call('DELETE', '/api/db/blobs/f1', { token: T });
assert.equal(r.status, 200);
assert.equal((await call('GET', `/s/${tok}`)).status, 404, 'deleting the file ends the share link');
console.log('ok 1 Main and Drive run on Blob with no database\nall 1 passed');
