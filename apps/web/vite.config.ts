// Vite config for the app. Word lists and the ONNX Runtime files are served from this site, never
// a CDN; the model files come from /models (the repo's models/ folder in dev and preview, a separate
// route in production).

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { CSP, headersFile, SECURITY_HEADERS } from './security.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const edition = process.env.MASK_EDITION === 'enterprise' ? 'enterprise' : 'standard';
// the version in reports: package version and commit, so a run can be traced to its source
const commit = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
})();
const version = `${JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).version}+${commit}`;

function ortDist(): string {
  const req = createRequire(realpathSync(join(ROOT, 'packages/model/node_modules/@huggingface/transformers/package.json')));
  return dirname(req.resolve('onnxruntime-web'));
}

const MOUNTS: Record<string, () => string> = {
  '/data/': () => join(ROOT, 'packages/core/data'),
  '/ort/': ortDist,
  '/models/': () => join(ROOT, 'models'),
};
const TYPES: Record<string, string> = { '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.mjs': 'text/javascript', '.gz': 'application/gzip' };
/** The one runtime the app loads, for the processor and the graphics card alike: the build with WebGPU. Its .wasm
 * (27 MB) is over Cloudflare's 25 MiB a file, so it ships gzipped (6.6 MB) and the job worker unpacks it. */
const RUNTIME = 'ort-wasm-simd-threaded.asyncify';
const packed = new Map<string, Buffer>();
const gzipped = (file: string) => packed.get(file) ?? packed.set(file, gzipSync(readFileSync(file), { level: 9 })).get(file)!;

/** Same-origin data: word lists, ONNX Runtime, and (dev and preview only) the model. */
function localAssets(): Plugin {
  const middleware = (req: { url?: string }, res: import('node:http').ServerResponse, next: () => void) => {
    const url = decodeURIComponent((req.url ?? '').split('?')[0]!);
    for (const [prefix, dir] of Object.entries(MOUNTS)) {
      if (!url.startsWith(prefix)) continue;
      const base = dir();
      const file = resolve(base, url.slice(prefix.length));
      // the runtime as the build ships it: gzipped here from the package's own file
      const pack = prefix === '/ort/' && file.endsWith('.wasm.gz') && !existsSync(file) ? file.slice(0, -3) : undefined;
      const real = pack ?? file;
      // base + sep: a sibling folder whose name starts the same (data-old next to data) is outside
      if (!real.startsWith(base + sep) || !existsSync(real) || !statSync(real).isFile()) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const body = pack ? gzipped(pack) : undefined;
      res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
      res.setHeader('Content-Length', String(body?.length ?? statSync(file).size));
      // all of them, as in production: the runtime's thread workers start from /ort/ and get shared memory
      // only when their own script is cross-origin isolated too; without COEP they wait forever
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      if (body) res.end(body);
      else createReadStream(file).pipe(res);
      return;
    }
    next();
  };
  return {
    name: 'antasar-local-assets',
    configureServer: (s) => void s.middlewares.use(middleware),
    configurePreviewServer: (s) => void s.middlewares.use(middleware),
    generateBundle() {
      // word lists and the runtime ship with the app; the model does not (309 and 420 MB)
      const data = MOUNTS['/data/']!();
      for (const name of readdirSync(data)) if (/\.(json|txt)$/.test(name)) this.emitFile({ type: 'asset', fileName: `data/${name}`, source: readFileSync(join(data, name)) });
      const ort = ortDist();
      this.emitFile({ type: 'asset', fileName: `ort/${RUNTIME}.mjs`, source: readFileSync(join(ort, `${RUNTIME}.mjs`)) });
      this.emitFile({ type: 'asset', fileName: `ort/${RUNTIME}.wasm.gz`, source: gzipped(join(ort, `${RUNTIME}.wasm`)) });
      // Cloudflare static assets stop at 25 MiB: the model comes from R2 (worker/index.ts). Vite's own copy of the
      // runtime is never loaded, as the app passes the runtime itself.
      this.emitFile({ type: 'asset', fileName: '.assetsignore', source: 'assets/ort-wasm-*.wasm\n*.map\n' });
      // the Worker runs for the model only (wrangler.jsonc): every other file gets its headers from here
      this.emitFile({ type: 'asset', fileName: '_headers', source: headersFile() });
    },
  };
}

const headers = SECURITY_HEADERS;

export default defineConfig({
  plugins: [react(), localAssets()],
  define: { __EDITION__: JSON.stringify(edition), __VERSION__: JSON.stringify(version) },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@huggingface/transformers', 'onnxruntime-web', '@embedpdf/engine-runtime-wasm32'] },
  server: { headers: { ...headers, 'Content-Security-Policy': CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") }, port: 5173 },
  preview: { headers, port: 4173 },
  build: { target: 'es2022', sourcemap: true },
});
