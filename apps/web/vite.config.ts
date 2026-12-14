// Vite config for the app. Word lists and the ONNX Runtime files are served from this site, never
// a CDN; the model files come from /models (the repo's models/ folder in dev and preview, a separate
// route in production).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin, type Rollup } from 'vite';
import { licencesPage } from './licenses.ts';
import { HOME_TITLE, PAGES } from './pages.ts';
import { CSP, headersFile, SECURITY_HEADERS } from './security.ts';

const ROOT = resolve(import.meta.dirname, '../..');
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
      this.emitFile({ type: 'asset', fileName: '.assetsignore', source: `${NOT_DEPLOYED.join('\n')}\n` });
      // the Worker runs for the model only (wrangler.jsonc): every other file gets its headers from here
      this.emitFile({ type: 'asset', fileName: '_headers', source: headersFile() });
    },
  };
}

const SITE = 'https://mask.antasar.com/';
/** index.html for another address: its own title, description and address, wherever the home page's stand. */
function headFor(html: string, page: string): string {
  const { title, description } = PAGES[page]!;
  const home = html.match(/<meta name="description" content="([^"]*)"/)?.[1];
  if (!home || !html.includes(HOME_TITLE) || !html.includes(`"${SITE}"`)) throw new Error('index.html: no title, description or address to replace');
  const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  // the structured data describes the app at its home address only
  html = html.replace(/\s*<script type="application\/ld\+json">[\s\S]*?<\/script>/, '');
  return html.replaceAll(HOME_TITLE, attr(title)).replaceAll(home, attr(description)).replaceAll(`"${SITE}"`, `"${SITE}${page}"`);
}

/** Addresses the app shows a screen of its own at (App.tsx, pages.ts): each ships as index.html with its own title
 * and description, which Cloudflare serves for the address without .html, so a link to one or a reload opens the app
 * there and not the 404 page. */
function pages(): Plugin {
  return {
    name: 'antasar-pages',
    apply: 'build',
    // after Vite writes index.html, and before offline() lists the files (it comes later in plugins)
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const index = bundle['index.html'];
        if (index?.type !== 'asset') return this.error('index.html: missing from the build');
        for (const p of Object.keys(PAGES)) this.emitFile({ type: 'asset', fileName: `${p}.html`, source: headFor(String(index.source), p) });
      },
    },
  };
}

/** Files of the build that are not uploaded (.assetsignore), and the same as one test. */
const NOT_DEPLOYED = ['assets/ort-wasm-*.wasm', '*.map'];
const notDeployed = (f: string) => /^assets\/ort-wasm-.*\.wasm$|\.map$/.test(f);

/**
 * The service worker (src/sw.ts) as /sw.js, with the list of the app's files written in: the files the pages load
 * first (their HTML, scripts and styles) and every other file the site serves. Its version is a hash of all their
 * contents, so any change to the build makes a new service worker, which stores the new files.
 */
function offline(): Plugin {
  const SW = 'sw.js';
  return {
    name: 'antasar-offline',
    apply: 'build',
    enforce: 'post',
    buildStart() {
      this.emitFile({ type: 'chunk', id: resolve(import.meta.dirname, 'src/sw.ts'), fileName: SW });
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        // the copies of index.html are not stored: offline, the service worker answers their addresses with the page
        const copies = new Set(Object.keys(PAGES).map((p) => `${p}.html`));
        const files = Object.keys(bundle).filter((f) => f !== SW && !f.startsWith('.') && f !== '_headers' && !notDeployed(f) && !copies.has(f));
        // the pages and what they load before anything else: their chunks, the chunks those import, and their styles
        const shell = new Set<string>(files.filter((f) => f.endsWith('.html')));
        const add = (f: string) => {
          const c = bundle[f];
          if (shell.has(f) || c?.type !== 'chunk') return;
          shell.add(f);
          for (const css of c.viteMetadata?.importedCss ?? []) shell.add(css);
          c.imports.forEach(add);
        };
        for (const c of Object.values(bundle)) if (c.type === 'chunk' && c.isEntry && c.fileName !== SW) add(c.fileName);
        const hash = createHash('sha256');
        for (const f of files.sort()) hash.update(f).update(content(bundle[f]!));
        // the page itself is stored under the site's address, as it is loaded; /index.html may redirect there
        const path = (f: string) => (f === 'index.html' ? '' : f);
        const manifest = { version: hash.digest('hex').slice(0, 16), pages: Object.keys(PAGES), shell: [...shell].map(path), rest: files.filter((f) => !shell.has(f)).map(path) };
        const sw = bundle[SW];
        if (sw?.type !== 'chunk' || sw.code.split('__PRECACHE__').length !== 2) return this.error(`${SW}: expected one __PRECACHE__ to fill in`);
        sw.code = sw.code.replace('__PRECACHE__', JSON.stringify(manifest));
      },
    },
  };
}
const content = (o: Rollup.OutputAsset | Rollup.OutputChunk) => (o.type === 'chunk' ? o.code : o.source);

const headers = SECURITY_HEADERS;

export default defineConfig({
  plugins: [react(), localAssets(), licencesPage(version), pages(), offline()],
  define: { __VERSION__: JSON.stringify(version) },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@huggingface/transformers', 'onnxruntime-web', '@embedpdf/engine-runtime-wasm32'] },
  server: { headers: { ...headers, 'Content-Security-Policy': CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'") }, port: 5173 },
  preview: { headers, port: 4173 },
  build: {
    target: 'es2022',
    sourcemap: true,
    // the app, and the page for addresses the site does not have (Cloudflare serves 404.html for those)
    rolldownOptions: { input: { index: resolve(import.meta.dirname, 'index.html'), notfound: resolve(import.meta.dirname, '404.html') } },
  },
});
