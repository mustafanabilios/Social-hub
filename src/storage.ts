// Media storage: uses R2 when bound (MEDIA), otherwise Workers KV (MEDIA_KV) split into 20 MB chunks.
// KV needs no payment method on Cloudflare's free plan; R2 may ask for one.
import type { Env } from './core';

const CHUNK = 20 * 1024 * 1024;
type Meta = { size: number; mime: string; n: number };
export type Range = { offset: number; length: number };

const kv = (env: Env) => env.MEDIA_KV as KVNamespace;
const r2 = (env: Env) => env.MEDIA as R2Bucket | undefined;

export async function putMedia(env: Env, key: string, body: ReadableStream | ArrayBuffer, mime: string): Promise<number> {
  const bucket = r2(env);
  if (bucket) {
    await bucket.put(key, body, { httpMetadata: { contentType: mime } });
    return (await bucket.head(key))?.size ?? 0;
  }
  const stream = body instanceof ArrayBuffer ? new Blob([body]).stream() : body;
  const reader = stream.getReader();
  let buf = new Uint8Array(CHUNK), fill = 0, n = 0, size = 0;
  const flush = async () => { if (!fill) return; await kv(env).put(`c:${key}:${n++}`, buf.slice(0, fill)); fill = 0; };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let off = 0;
    while (off < value.length) {
      const take = Math.min(CHUNK - fill, value.length - off);
      buf.set(value.subarray(off, off + take), fill);
      fill += take; off += take; size += take;
      if (fill === CHUNK) await flush();
    }
  }
  await flush();
  await kv(env).put(`meta:${key}`, JSON.stringify({ size, mime, n } satisfies Meta));
  return size;
}

export async function headMedia(env: Env, key: string): Promise<{ size: number; mime: string } | null> {
  const bucket = r2(env);
  if (bucket) {
    const h = await bucket.head(key);
    return h ? { size: h.size, mime: h.httpMetadata?.contentType || 'application/octet-stream' } : null;
  }
  const m = await kv(env).get<Meta>(`meta:${key}`, 'json');
  return m ? { size: m.size, mime: m.mime } : null;
}

/** Returns a stream with a known length (usable as a fetch body that needs Content-Length). */
export async function streamMedia(env: Env, key: string, range?: Range): Promise<ReadableStream | null> {
  const head = await headMedia(env, key);
  if (!head) return null;
  const offset = range?.offset ?? 0;
  const length = range?.length ?? head.size - offset;
  const bucket = r2(env);
  if (bucket) {
    const obj = await bucket.get(key, range ? { range } : undefined);
    return obj ? obj.body : null;
  }
  const fixed = new FixedLengthStream(length);
  (async () => {
    const w = fixed.writable.getWriter();
    try {
      let pos = offset; const end = offset + length;
      while (pos < end) {
        const i = Math.floor(pos / CHUNK);
        const chunk = await kv(env).get(`c:${key}:${i}`, 'arrayBuffer');
        if (!chunk) throw new Error('missing chunk');
        const from = pos - i * CHUNK, to = Math.min(chunk.byteLength, end - i * CHUNK);
        await w.write(new Uint8Array(chunk, from, to - from));
        pos = i * CHUNK + to;
      }
      await w.close();
    } catch (e) { await w.abort(e); }
  })();
  return fixed.readable;
}

export async function bytesMedia(env: Env, key: string, range?: Range): Promise<ArrayBuffer | null> {
  const s = await streamMedia(env, key, range);
  return s ? new Response(s).arrayBuffer() : null;
}

export async function deleteMedia(env: Env, key: string) {
  const bucket = r2(env);
  if (bucket) return bucket.delete(key);
  const m = await kv(env).get<Meta>(`meta:${key}`, 'json');
  for (let i = 0; i < (m?.n || 0); i++) await kv(env).delete(`c:${key}:${i}`);
  await kv(env).delete(`meta:${key}`);
}
