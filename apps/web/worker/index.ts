// Cloudflare Worker in front of the static app. Files over the 25 MiB asset limit (the ONNX Runtime
// .wasm and the model) live in R2 under ort/ and models/; everything else is a static asset.
// Every response gets the same security headers. Nothing here sees user files: they never leave the browser.

import { SECURITY_HEADERS } from '../security.ts';

interface R2Range {
  offset?: number;
  length?: number;
  suffix?: number;
}
interface R2Object {
  size: number;
  httpEtag: string;
  range?: R2Range;
  writeHttpMetadata(h: Headers): void;
}
interface R2ObjectBody extends R2Object {
  body: ReadableStream;
}
interface R2Bucket {
  get(key: string, o?: { onlyIf?: Headers; range?: Headers }): Promise<R2Object | R2ObjectBody | null>;
}
interface Env {
  ASSETS: { fetch(r: Request): Promise<Response> };
  LARGE: R2Bucket;
}

const TYPES: Record<string, string> = {
  wasm: 'application/wasm',
  mjs: 'text/javascript',
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const large = /^\/(models|ort)\//.test(url.pathname);
    const res = large ? await fromR2(env.LARGE, decodeURIComponent(url.pathname.slice(1)), request) : await env.ASSETS.fetch(request);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
    return out;
  },
};

async function fromR2(bucket: R2Bucket, key: string, request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  if (key.includes('..')) return new Response(null, { status: 400 });
  const obj = await bucket.get(key, { onlyIf: request.headers, range: request.headers });
  if (!obj) return new Response('Not found', { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  headers.set('Content-Type', TYPES[key.split('.').pop() ?? ''] ?? 'application/octet-stream');
  headers.set('Cache-Control', 'public, max-age=86400');
  headers.set('Accept-Ranges', 'bytes');
  if (!('body' in obj)) return new Response(null, { status: 304, headers });
  const r = obj.range;
  if (r && request.headers.has('range')) {
    const start = r.suffix !== undefined ? obj.size - r.suffix : (r.offset ?? 0);
    const length = r.suffix ?? r.length ?? obj.size - start;
    headers.set('Content-Range', `bytes ${start}-${start + length - 1}/${obj.size}`);
    headers.set('Content-Length', String(length));
    return new Response(request.method === 'HEAD' ? null : obj.body, { status: 206, headers });
  }
  headers.set('Content-Length', String(obj.size));
  return new Response(request.method === 'HEAD' ? null : obj.body, { headers });
}
