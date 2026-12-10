// Vite config for the app. Word lists and the ONNX Runtime files are served from this site, never
// a CDN; the model files come from /models (the repo's models/ folder in dev and preview, a separate
// route in production).

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { CSP, SECURITY_HEADERS } from './security.ts';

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
const TYPES: Record<string, string> = { '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.mjs': 'text/javascript', '.onnx': 'application/octet-stream', '.onnx_data': 'application/octet-stream' };

/** Same-origin data: word lists, ONNX Runtime, and (dev and preview only) the model. */
function localAssets(): Plugin {
  const middleware = (req: { url?: string }, res: import('node:http').ServerResponse, next: () => void) => {
    const url = decodeURIComponent((req.url ?? '').split('?')[0]!);
    for (const [prefix, dir] of Object.entries(MOUNTS)) {
      if (!url.startsWith(prefix)) continue;
      const base = dir();
      const file = resolve(base, url.slice(prefix.length));
      if (!file.startsWith(base) || !existsSync(file) || !statSync(file).isFile()) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
      res.setHeader('Content-Length', String(statSync(file).size));
      // all of them, as in production: the runtime's thread workers start from /ort/ and get shared memory
      // only when their own script is cross-origin isolated too; without COEP they wait forever
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      createReadStream(file).pipe(res);
      return;
    }
    next();
  };
  return {
    name: 'antasar-local-assets',
    configureServer: (s) => void s.middlewares.use(middleware),
    configurePreviewServer: (s) => void s.middlewares.use(middleware),
    generateBundle() {
      // word lists and the runtime ship with the app; the model does not (309 MB)
      for (const prefix of ['/data/', '/ort/']) {
        const dir = MOUNTS[prefix]!();
        for (const name of readdirSync(dir)) {
          // the plain threaded build: CPU only, half the size of the asyncify build WebGPU would need
          if (prefix === '/ort/' && !/^ort-wasm-simd-threaded\.(mjs|wasm)$/.test(name)) continue;
          if (prefix === '/data/' && !/\.(json|txt)$/.test(name)) continue;
          this.emitFile({ type: 'asset', fileName: `${prefix.slice(1)}${name}`, source: readFileSync(join(dir, name)) });
        }
      }
      // Cloudflare static assets stop at 25 MiB: the runtime (14 MB) is one, the model comes from R2
      // (worker/index.ts). Vite's own copy of the runtime is never loaded, as the app passes wasmPaths.
      this.emitFile({ type: 'asset', fileName: '.assetsignore', source: 'assets/ort-wasm-*.wasm\n*.map\n' });
    },
  };
}

const headers = SECURITY_HEADERS;

export default defineConfig({
  plugins: [react(), localAssets()],
  define: { __EDITION__: JSON.stringify(edition), __VERSION__: JSON.stringify(version) },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@huggingface/transformers', 'onnxruntime-web', 'mupdf'] },
  server: { headers: { ...headers, 'Content-Security-Policy': CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") }, port: 5173 },
  preview: { headers, port: 4173 },
  build: { target: 'es2022', sourcemap: true },
});
