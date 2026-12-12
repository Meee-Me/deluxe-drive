// The Deluxe data server on Vercel: the same Main and Hub code the Cloudflare Worker runs
// (worker/main/core.js, worker/hub.js), with Supabase Postgres instead of Durable Objects.
// shortcut: no live rooms (Arena stays on the Cloudflare Worker) and files go in the database, so
// uploads are capped by Vercel's 4.5 MB request limit; move files to Vercel Blob if that bites.
import { HubCore } from '../worker/hub.js';
import { blobStore } from './blob-store.js';
import { blobRepo } from '../worker/main/repo-blob.js';
import { hubBlobRepo } from '../worker/hub-repo-blob.js';
import * as blobModule from '@vercel/blob';
import { MainCore } from '../worker/main/core.js';

const INTERNAL = 'https://deluxe.internal';

// Any site may call the API: every request carries its own bearer token and no cookies are used.
function withCors(request, response) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', request.headers.get('Origin') || '*');
  headers.set('Vary', 'Origin');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, X-Deluxe-Mime, X-Deluxe-Name, X-Deluxe-App, X-Deluxe-Account');
  headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Range, Accept-Ranges');
  headers.set('Access-Control-Max-Age', '86400');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const fail = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } });

// mainSql / hubSql: { exec(query, ...params) -> Promise<{ toArray() }> }, the shape the cores expect.
export function createServer({ mainSql, hubSql, env, store, mainRepo, hubRepo: givenHubRepo }) {
  // MAIN_STORE=blob keeps accounts, sessions and saved items in Vercel Blob instead of the database.
  const repo = mainRepo || (env.MAIN_STORE === 'blob' && env.BLOB_READ_WRITE_TOKEN ? blobRepo(blobModule) : undefined);
  // DRIVE_STORE=blob keeps Deluxe Drive's file records and share links in Vercel Blob too.
  const hubRepo = givenHubRepo || (env.DRIVE_STORE === 'blob' && env.BLOB_READ_WRITE_TOKEN ? hubBlobRepo(blobModule) : undefined);
  // Without a database or a Blob repo for the hub, only Deluxe Main works; Deluxe Drive's file routes answer 503.
  const hasHub = !!(hubSql || hubRepo);
  const main = new MainCore(mainSql, env, { repo, drive: hasHub ? (path, init = {}) => hub.handle(new Request(`${INTERNAL}${path}`, init)) : undefined });
  const hub = !hasHub ? null : new HubCore(hubSql, env, {
    repo: hubRepo,
    // Files go to Vercel Blob when it is connected, otherwise into the database.
    store: store || (env.BLOB_READ_WRITE_TOKEN ? blobStore() : undefined),
    verify: (token) => main.handle(new Request(`${INTERNAL}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })),
  });

  return async function handle(request) {
    const url = new URL(request.url);
    // vercel.json rewrites everything to /api/s and keeps the real path in __path.
    const real = url.searchParams.get('__path');
    if (real) {
      url.searchParams.delete('__path');
      url.pathname = real;
      request = new Request(url, request);
    }
    const { pathname } = url;
    if (request.method === 'OPTIONS') return withCors(request, new Response(null, { status: 204 }));
    try {
      if (pathname.startsWith('/main/api/')) {
        const inner = new URL(url);
        inner.pathname = pathname.slice('/main'.length);
        return withCors(request, await main.handle(new Request(inner, request)));
      }
      if (/^\/(api|s)\//.test(pathname)) {
        if (!hub) return withCors(request, fail(503, 'Deluxe Drive is not set up yet: add SUPABASE_DB_URL in Vercel.'));
        return withCors(request, await hub.handle(request));
      }
      return withCors(request, fail(404, 'Not found.'));
    } catch (error) {
      console.error(error);
      return withCors(request, fail(500, 'The Deluxe server had a problem. Try again in a moment.'));
    }
  };
}

// SQLite's dialect (what the cores write) -> Postgres. Tables get a prefix ("deluxe_main_", "deluxe_hub_")
// because Main and Hub both use the names meta/accounts/sessions, and the database may be shared with other apps.
const TABLES = 'meta|accounts|nodes|settings|blobs|shares|sessions|link_codes|chunks|grants|device_codes|codes|data';
export function toPostgres(query, prefix) {
  let q = query;
  const ignore = /^\s*INSERT OR IGNORE\b/i.test(q);
  if (ignore) q = q.replace(/INSERT OR IGNORE/i, 'INSERT');
  q = q.replace(new RegExp(`\\b(FROM|INTO|UPDATE|TABLE(?: IF NOT EXISTS)?|ON)\\s+(${TABLES})\\b`, 'gi'), (m, keyword, table) => `${keyword} ${prefix}${table}`);
  q = q.replace(/\bINDEX IF NOT EXISTS (\w+)/i, (m, name) => `INDEX IF NOT EXISTS ${prefix}${name}`);
  if (/^\s*(CREATE|ALTER)\b/i.test(q)) q = q.replace(/\bINTEGER\b/g, 'BIGINT').replace(/\bBLOB\b/g, 'BYTEA');
  if (ignore) q += ' ON CONFLICT DO NOTHING';
  let n = 0;
  return q.replace(/'[^']*'|\?/g, (m) => (m === '?' ? `$${++n}` : m));
}

// query(text, params) -> Promise<{ rows }>: a pg Pool in production, PGlite in the tests.
// Shaped like the Durable Object's sql.exec(), which is what the cores expect.
export function pgSql(query, prefix) {
  return {
    async exec(text, ...params) {
      const values = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const result = await query(toPostgres(text, prefix), values);
      // Supabase exposes every table in public through its API: row-level security with no
      // policies keeps these closed to it (the server's own connection bypasses it).
      const created = /^\s*CREATE TABLE IF NOT EXISTS (\w+)/i.exec(text);
      if (created) await query(`ALTER TABLE ${prefix}${created[1]} ENABLE ROW LEVEL SECURITY`, []);
      const rows = result.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])));
      return { toArray: () => rows };
    },
  };
}

async function poolQuery(url) {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, Number); // bigint (timestamps, sizes) -> number
  pg.types.setTypeParser(1700, Number); // numeric (SUM of bigint) -> number
  const pool = new pg.Pool({ connectionString: url.replace(/[?&]sslmode=\w+/, ''), ssl: { rejectUnauthorized: false }, max: 2 });
  return (text, values) => pool.query(text, values);
}

let ready = null;
export function serverFromEnv(env = process.env) {
  if (!env.SUPABASE_DB_URL) {
    if (env.MAIN_STORE === 'blob' && env.BLOB_READ_WRITE_TOKEN) return Promise.resolve(createServer({ env })); // DRIVE_STORE=blob adds Drive
    return Promise.resolve(async () => fail(503, 'The server is not set up: add SUPABASE_DB_URL in Vercel.'));
  }
  ready = ready || poolQuery(env.SUPABASE_DB_URL).then((query) => createServer({ mainSql: pgSql(query, 'deluxe_main_'), hubSql: pgSql(query, 'deluxe_hub_'), env }));
  return ready;
}
