// With no database at all, Deluxe Main (on Blob) still signs people in; Deluxe Drive's file routes say what is missing.
// Run: node tests/blob-only.test.mjs
import assert from 'node:assert/strict';
import { createServer } from '../server/vercel.js';
import { blobRepo } from '../worker/main/repo-blob.js';
import { FakeBlob } from './fakes.mjs';

const handle = createServer({ env: {}, mainRepo: blobRepo(new FakeBlob()) });
const call = (method, p, body) => handle(new Request('https://drive.deluxemain.com' + p, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }));
let r = await call('POST', '/main/api/accounts', { name: 'Solo One', salt: 'aa'.repeat(16), hash: 'bb'.repeat(32) });
assert.ok(r.status < 300, 'an account is made with no database');
r = await call('GET', '/api/health');
assert.equal(r.status, 503);
assert.match((await r.json()).error, /SUPABASE_DB_URL/);
console.log('ok 1 Main works on Blob alone; Drive files ask for the database\nall 1 passed');
