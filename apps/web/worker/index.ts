// Cloudflare Worker for the model: it is over the 25 MiB asset limit and lives in R2 under models/. It runs for
// /models/* only (wrangler.jsonc); every other file is a static asset with its headers from _headers, which costs
// no Worker request. Every response here gets the same security headers. Nothing here sees user files: they never
// leave the browser.

import { HSTS, SECURITY_HEADERS } from '../security.ts';

interface R2Range {
  offset?: number;
  length?: number;
  suffix?: number;
}
interface R2Object {
  size: number;
  httpEtag: string;
  uploaded: Date;
  range?: R2Range;
  writeHttpMetadata(h: Headers): void;
}
interface R2ObjectBody extends R2Object {
  body: ReadableStream;
}
interface R2Bucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string, o?: { onlyIf?: Headers; range?: Headers }): Promise<R2Object | R2ObjectBody | null>;
}
interface Env {
  ASSETS: { fetch(r: Request): Promise<Response> };
  LARGE: R2Bucket;
}

const TYPES: Record<string, string> = {
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const large = url.pathname.startsWith('/models/');
    const res = large ? await fromR2(env.LARGE, url.pathname.slice(1), request) : await env.ASSETS.fetch(request);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...HSTS })) out.headers.set(k, v);
    return out;
  },
};

async function fromR2(bucket: R2Bucket, path: string, request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  let key: string;
  try {
    key = decodeURIComponent(path);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (key.includes('..')) return new Response(null, { status: 400 });
  const describe = (obj: R2Object) => {
    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('ETag', obj.httpEtag);
    headers.set('Content-Type', TYPES[key.split('.').pop() ?? ''] ?? 'application/octet-stream');
    headers.set('Cache-Control', 'public, max-age=86400');
    headers.set('Accept-Ranges', 'bytes');
    return headers;
  };
  // the app asks for the size of each model file: the details are enough, the file is not read
  if (request.method === 'HEAD') {
    const obj = await bucket.head(key);
    if (!obj) return new Response(null, { status: 404 });
    const headers = describe(obj);
    const failed = precondition(obj, request.headers);
    if (failed) return new Response(null, { status: failed, headers });
    headers.set('Content-Length', String(obj.size));
    return new Response(null, { headers });
  }
  let obj: R2Object | R2ObjectBody | null;
  try {
    obj = await bucket.get(key, { onlyIf: request.headers, range: request.headers });
  } catch (e) {
    // R2 refuses a range past the end of the file
    if (!request.headers.has('range')) throw e;
    const head = await bucket.head(key);
    if (!head) return new Response('Not found', { status: 404 });
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${head.size}` } });
  }
  if (!obj) return new Response('Not found', { status: 404 });
  const headers = describe(obj);
  if (!('body' in obj)) return new Response(null, { status: precondition(obj, request.headers) ?? 304, headers });
  const r = obj.range;
  if (r && request.headers.has('range')) {
    const start = r.suffix !== undefined ? obj.size - r.suffix : (r.offset ?? 0);
    const length = r.suffix ?? r.length ?? obj.size - start;
    headers.set('Content-Range', `bytes ${start}-${start + length - 1}/${obj.size}`);
    headers.set('Content-Length', String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { headers });
}

/**
 * Which condition of the request failed: 412 for If-Match or If-Unmodified-Since, 304 for If-None-Match or
 * If-Modified-Since, in the order RFC 9110 evaluates them. If-Match compares strongly, If-None-Match weakly.
 */
function precondition(obj: R2Object, h: Headers): 412 | 304 | undefined {
  const tags = (v: string) => v.split(',').map((t) => t.trim());
  const weak = (t: string) => t.replace(/^W\//, '');
  const uploaded = Math.floor(obj.uploaded.getTime() / 1000) * 1000;
  const ifMatch = h.get('if-match');
  const since = Date.parse(h.get('if-unmodified-since') ?? '');
  if (ifMatch !== null ? ifMatch.trim() !== '*' && !tags(ifMatch).includes(obj.httpEtag) : uploaded > since) return 412;
  const ifNone = h.get('if-none-match');
  const modified = Date.parse(h.get('if-modified-since') ?? '');
  if (ifNone !== null ? ifNone.trim() === '*' || tags(ifNone).map(weak).includes(weak(obj.httpEtag)) : uploaded <= modified) return 304;
  return undefined;
}
