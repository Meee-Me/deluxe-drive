// The Deluxe data server on Vercel: the same Main and Hub code the Cloudflare Worker runs
// (worker/main/core.js, worker/hub.js), with Turso (SQLite over HTTP) instead of Durable Objects.
// shortcut: no live rooms (Arena stays on the Cloudflare Worker) and files go in the database, so
// uploads are capped by Vercel's 4.5 MB request limit; move files to Vercel Blob if that bites.
import { HubCore } from '../worker/hub.js';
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
export function createServer({ mainSql, hubSql, env }) {
  const main = new MainCore(mainSql, env, { drive: (path, init = {}) => hub.handle(new Request(`${INTERNAL}${path}`, init)) });
  const hub = new HubCore(hubSql, env, {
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
      if (/^\/(api|s)\//.test(pathname)) return withCors(request, await hub.handle(request));
      return withCors(request, fail(404, 'Not found.'));
    } catch (error) {
      console.error(error);
      return withCors(request, fail(500, 'The Deluxe server had a problem. Try again in a moment.'));
    }
  };
}

// Turso over HTTP, shaped like the Durable Object's sql.exec().
export async function tursoSql(url, authToken) {
  const { createClient } = await import('@libsql/client/web');
  const db = createClient({ url, authToken });
  return {
    async exec(query, ...args) {
      const result = await db.execute({ sql: query, args });
      const rows = result.rows.map((row) => Object.fromEntries(result.columns.map((column, i) => [column, row[i]])));
      return { toArray: () => rows };
    },
  };
}

let ready = null;
export function serverFromEnv(env = process.env) {
  const need = ['TURSO_MAIN_URL', 'TURSO_MAIN_TOKEN', 'TURSO_HUB_URL', 'TURSO_HUB_TOKEN'].filter((name) => !env[name]);
  if (need.length) return Promise.resolve(async () => fail(503, `The server is not set up: add ${need.join(', ')} in Vercel.`));
  ready = ready || Promise.all([tursoSql(env.TURSO_MAIN_URL, env.TURSO_MAIN_TOKEN), tursoSql(env.TURSO_HUB_URL, env.TURSO_HUB_TOKEN)]).then(
    ([mainSql, hubSql]) => createServer({ mainSql, hubSql, env })
  );
  return ready;
}
