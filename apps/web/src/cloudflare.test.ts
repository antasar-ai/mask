// The Cloudflare Worker in front of the app: how it answers for the model files in R2.

import { describe, expect, it, vi } from 'vitest';
import site from '../worker/index.ts';

const ETAG = '"abc123"';
const SIZE = 1000;
const UPLOADED = new Date('2026-12-01T10:00:00Z');

/** An R2 bucket with one file, models/x/model.onnx, that behaves as R2 does on conditions and ranges. */
function bucket() {
  const meta = { size: SIZE, httpEtag: ETAG, uploaded: UPLOADED, writeHttpMetadata: () => undefined };
  return {
    head: vi.fn(async (key: string) => (key === 'models/x/model.onnx' ? meta : null)),
    get: vi.fn(async (key: string, o: { onlyIf: Headers; range: Headers }) => {
      if (key !== 'models/x/model.onnx') return null;
      const im = o.onlyIf.get('if-match');
      const inm = o.onlyIf.get('if-none-match');
      if ((im && im !== ETAG) || inm === ETAG) return meta;
      const range = o.range.get('range')?.match(/bytes=(\d+)-(\d*)/);
      if (range && Number(range[1]) >= SIZE) throw new Error('get: The requested range is not satisfiable (10039)');
      const offset = range ? Number(range[1]) : undefined;
      return { ...meta, body: new Blob([new Uint8Array(SIZE)]).stream(), range: range ? { offset, length: (range[2] ? Number(range[2]) + 1 : SIZE) - offset! } : undefined };
    }),
  };
}

async function ask(path: string, init: RequestInit = {}) {
  const LARGE = bucket();
  const res = await site.fetch(new Request(`https://mask.example${path}`, init), { LARGE, ASSETS: { fetch: async () => new Response('asset') } });
  return { res, LARGE };
}

describe('the model files from R2', () => {
  it('a HEAD asks R2 for the file details only, not the file', async () => {
    const { res, LARGE } = await ask('/models/x/model.onnx', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(SIZE));
    expect(LARGE.get).not.toHaveBeenCalled();
  });

  it('a HEAD for a missing file is 404', async () => {
    expect((await ask('/models/x/none.onnx', { method: 'HEAD' })).res.status).toBe(404);
  });

  it('a failed If-Match is 412; a matching If-None-Match is 304', async () => {
    expect((await ask('/models/x/model.onnx', { headers: { 'If-Match': '"other"' } })).res.status).toBe(412);
    expect((await ask('/models/x/model.onnx', { headers: { 'If-None-Match': ETAG } })).res.status).toBe(304);
    expect((await ask('/models/x/model.onnx', { method: 'HEAD', headers: { 'If-None-Match': ETAG } })).res.status).toBe(304);
    expect((await ask('/models/x/model.onnx', { method: 'HEAD', headers: { 'If-Match': '"other"' } })).res.status).toBe(412);
  });

  it('a range past the end is 416, with the size', async () => {
    const { res } = await ask('/models/x/model.onnx', { headers: { Range: 'bytes=5000-' } });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe(`bytes */${SIZE}`);
  });

  it('a range within the file is 206', async () => {
    const { res } = await ask('/models/x/model.onnx', { headers: { Range: 'bytes=0-99' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 0-99/${SIZE}`);
  });

  it('a path that is not valid percent-encoding is 400', async () => {
    expect((await ask('/models/x/%E0%A4%A.onnx')).res.status).toBe(400);
  });
});
