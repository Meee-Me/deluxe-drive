// Small JSON-file helpers over the @vercel/blob module (or a stand-in in tests), shared by the Blob storage of Main and Drive's hub.
const gone = (e) => !!e && (e.name === 'BlobNotFoundError' || /not.?found/i.test(String(e.message || '')));
const taken = (e) => /already exists/i.test(String((e && e.message) || ''));


export function blobKv(blob, prefix) {
  const P = (path) => prefix + path;

  async function read(path) {
    try {
      const got = await blob.get(P(path), { access: 'private', useCache: false });
      if (!got || !got.stream) return null;
      return JSON.parse(await new Response(got.stream).text());
    } catch (error) {
      if (gone(error)) return null;
      throw error;
    }
  }
  // create: true makes it fail (false) when the file is already there.
  async function write(path, value, create = false) {
    try {
      await blob.put(P(path), JSON.stringify(value), { access: 'private', addRandomSuffix: false, allowOverwrite: !create, contentType: 'application/json' });
      return true;
    } catch (error) {
      if (create && taken(error)) return false;
      throw error;
    }
  }
  async function remove(paths) {
    const list = [].concat(paths).filter(Boolean).map(P);
    for (let i = 0; i < list.length; i += 100) await blob.del(list.slice(i, i + 100));
  }
  async function list(path) {
    const out = [];
    let cursor;
    do {
      const page = await blob.list({ prefix: P(path), cursor, limit: 1000 });
      for (const b of page.blobs) out.push({ path: b.pathname.slice(prefix.length), size: b.size, at: new Date(b.uploadedAt).getTime() || 0 });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  }
  async function many(items, fn, width = 16) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
    }));
    return out;
  }
  return { read, write, remove, list, many };
}
