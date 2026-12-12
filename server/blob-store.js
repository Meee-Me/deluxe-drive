import * as blob from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';

// Drive file bytes in a PRIVATE Vercel Blob store (same interface as the hub's R2 store).
// shortcut: a range is asked for with a Range header; if Blob ignores it, the stream is trimmed here, slower for big seeks.
export function blobStore() {
  const missing = (error) => error && (error.name === 'BlobNotFoundError' || /not.?found/i.test(error.message || ''));
  return {
    name: 'blob',

    // Big files skip the 4.5 MB function limit: the browser uploads straight to Blob with this one-file, 10-minute token.
    directToken: (key, size) => generateClientTokenFromReadWriteToken({
      token: process.env.BLOB_READ_WRITE_TOKEN, pathname: key, maximumSizeInBytes: size,
      allowOverwrite: true, addRandomSuffix: false, validUntil: Date.now() + 10 * 60 * 1000,
    }),

    async size(key) {
      try { return (await blob.head(key)).size; } catch (error) { if (missing(error)) return null; throw error; }
    },

    async put(key, body) {
      const data = body && typeof body.getReader === 'function' ? body : body ? new Blob([body]) : '';
      await blob.put(key, data, { access: 'private', addRandomSuffix: false, allowOverwrite: true });
      return { size: (await blob.head(key)).size };
    },

    async get(key, options) {
      let size;
      try {
        size = (await blob.head(key)).size;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
      const start = options && options.range ? options.range.offset : 0;
      const end = Math.min(size, options && options.range ? start + options.range.length : size);
      const headers = options && options.range ? { Range: `bytes=${start}-${end - 1}` } : undefined;
      const got = await blob.get(key, { access: 'private', useCache: false, headers });
      if (!got || !got.stream) return null;
      const ranged = !!(got.headers && got.headers.get('content-range'));
      let skip = ranged ? 0 : start;
      let left = end - start;
      const reader = got.stream.getReader();
      return {
        size: end - start,
        body: new ReadableStream({
          async pull(controller) {
            for (;;) {
              if (left <= 0) { controller.close(); reader.cancel().catch(() => {}); return; }
              const { done, value } = await reader.read();
              if (done) return controller.close();
              let chunk = value;
              if (skip) {
                if (skip >= chunk.length) { skip -= chunk.length; continue; }
                chunk = chunk.subarray(skip);
                skip = 0;
              }
              if (chunk.length > left) chunk = chunk.subarray(0, left);
              left -= chunk.length;
              return controller.enqueue(chunk);
            }
          },
          cancel: () => reader.cancel().catch(() => {}),
        }),
      };
    },

    async delete(keys) {
      const list = [].concat(keys);
      if (list.length) await blob.del(list);
    },

    async deletePrefix(prefix) {
      let cursor;
      do {
        const page = await blob.list({ prefix, cursor, limit: 500 });
        if (page.blobs.length) await blob.del(page.blobs.map((b) => b.url));
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
    },
  };
}
