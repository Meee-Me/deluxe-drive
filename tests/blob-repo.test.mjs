// Deluxe Main's Blob storage (worker/main/repo-blob.js) on a fake store: the races Blob must still get right.
// Run: node tests/blob-repo.test.mjs
import assert from 'node:assert/strict';
import { blobRepo } from '../worker/main/repo-blob.js';
import { FakeBlob } from './fakes.mjs';

const fake = new FakeBlob();
const repo = blobRepo(fake);
let n = 0; const ok = (m) => console.log(`ok ${++n} ${m}`);
const acct = (id, name, handle) => ({ id, name, name_lc: name.toLowerCase(), handle, salt: 'aa', verifier: 'bb', created_at: 1, updated_at: 1 });

// Two sign-ups with the same name at once: exactly one wins, and the loser leaves nothing behind.
const results = await Promise.allSettled([repo.insertAccount(acct('u1', 'Sam', 'sam')), repo.insertAccount(acct('u2', 'SAM', 'sam2'))]);
assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
const winner = (await repo.accountByNameLc('sam')).id;
assert.equal((await repo.account(winner)).name_lc, 'sam');
const loser = winner === 'u1' ? 'u2' : 'u1';
assert.equal(await repo.account(loser), null);
assert.equal(await repo.accountByHandle(loser === 'u1' ? 'sam' : 'sam2'), null, 'the loser\'s handle is released');
ok('two sign-ups with one name: one wins, the other leaves nothing');

// A taken handle releases the name it claimed.
await assert.rejects(repo.insertAccount(acct('u3', 'Tess', 'sam')));
assert.equal(await repo.accountByNameLc('tess'), null);
ok('a taken handle frees the name');

// One-time code used twice at once: only one gets it.
await repo.addCode({ code_hash: 'c1', account_id: winner, app: 'docs', origin: 'https://x', expires_at: 9e15 }, 0);
const takes = await Promise.all([repo.takeCode('c1'), repo.takeCode('c1'), repo.takeCode('c1')]);
assert.equal(takes.filter(Boolean).length, 1);
assert.equal(await repo.takeCode('c1'), null);
ok('a sign-in code can be spent only once, even at the same moment');

// A new code replaces the earlier one for the same app.
await repo.addCode({ code_hash: 'c2', account_id: winner, app: 'docs', origin: 'https://x', expires_at: 9e15 }, 0);
await repo.addCode({ code_hash: 'c3', account_id: winner, app: 'docs', origin: 'https://x', expires_at: 9e15 }, 0);
assert.equal(await repo.takeCode('c2'), null);
assert.ok(await repo.takeCode('c3'));
ok('a new code replaces the old one');

// Renaming frees the old name and refuses a taken one.
await repo.renameAccount(winner, 'Samuel', 5);
assert.equal(await repo.accountByNameLc('sam'), null);
assert.equal((await repo.accountByNameLc('samuel')).id, winner);
await repo.insertAccount(acct('u9', 'Other', 'other'));
await assert.rejects(repo.renameAccount('u9', 'samuel', 6));
ok('rename frees the old name and refuses a used one');

// Deleting an account removes everything of it.
await repo.addSession({ token_hash: 't1', account_id: winner, app: 'docs', created_at: 1, expires_at: 9e15, last_seen: 1 }, 0);
await repo.addGrant(winner, 'docs', 1);
await repo.putData(winner, 'docs', 'a/b', '{"x":1}', 1);
await repo.addDeviceCode({ code_hash: 'd1', account_id: winner, expires_at: 9e15, made_by: '' }, 0);
await repo.deleteAccountAll(winner);
const left = [...fake.m].filter(([k, v]) => k.includes(`/${winner}`) || v.text.includes(winner) || /\/(t1|c3|d1)$/.test(k)).map(([k]) => k);
assert.deepEqual(left, []);
assert.equal(await repo.accountByNameLc('samuel'), null);
ok('deleting an account leaves no files of it');
console.log(`all ${n} passed`);
