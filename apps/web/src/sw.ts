// The service worker. It keeps the app's own files in the browser, so the page opens and masks with the network off:
// turn off Wi-Fi to see that nothing needs it. The AI model is not its business: transformers.js keeps that in a cache
// of its own, and requests for /models/ pass through untouched. The build (vite.config.ts) writes in the list of files
// and a version made from their contents, so every new build is a new service worker.
//
// Install stores the files the first page needs. The rest (the workers, word lists, runtimes, fonts) comes when the
// page says 'warm', once the user starts on a folder: a visitor who only reads the home page downloads no 20 MB.
// A new version waits until no tab uses the old one, then removes the old files: an open tab never loses its own.

export {};
declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE__: { version: string; pages: string[]; shell: string[]; rest: string[] };

const { version, pages, shell, rest } = __PRECACHE__;
const CACHE = `app-${version}`;
const BASE = new URL(self.registration.scope).pathname;
/** Every file of the app by its path: '' is the page itself. */
const FILES = new Set([...shell, ...rest].map((f) => BASE + f));
/** The addresses the page itself answers: the site's own, and those of the app's screens (How it works). */
const APP = new Set([BASE, `${BASE}index.html`, ...pages.map((p) => BASE + p)]);

/** A copy any request can be answered with: a response that was redirected cannot answer a page load. */
const plain = async (r: Response) => (r.redirected ? new Response(await r.blob(), { status: r.status, statusText: r.statusText, headers: r.headers }) : r);

/** Fetches a file into the cache unless it is there; the network's copy, not the browser's HTTP cache. */
async function store(cache: Cache, path: string): Promise<void> {
  if (await cache.match(path)) return;
  const r = await fetch(path, { cache: 'reload' });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  await cache.put(path, await plain(r));
}

// without the first page complete, this version does not install: the one before stays, or the site loads as usual
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => Promise.all(shell.map((f) => store(c, BASE + f))))));

self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('app-') && k !== CACHE) await caches.delete(k);
      // the tab that installed this worker uses it from now on, not only after a reload
      await self.clients.claim();
    })(),
  ),
);

// one file that fails is fetched when the page asks for it; the others are stored all the same
self.addEventListener('message', (e) => {
  if (e.data === 'warm') e.waitUntil(caches.open(CACHE).then((c) => Promise.all(rest.map((f) => store(c, BASE + f).catch(() => undefined)))));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || req.headers.has('range')) return;
  if (req.mode === 'navigate') e.respondWith(page(req, url));
  else if (FILES.has(url.pathname)) e.respondWith(file(e, req, url.pathname));
});

/** A page load: from the site while it answers, so a new version shows at once; from the browser when it does not. */
async function page(req: Request, url: URL): Promise<Response> {
  try {
    return await fetch(req);
  } catch (error) {
    const c = await caches.open(CACHE);
    const kept = await c.match(APP.has(url.pathname) ? BASE : `${BASE}404.html`);
    if (kept) return kept;
    throw error;
  }
}

/** A file of the app: its name changes with its content (or the version does), so a stored copy is always right. */
async function file(e: FetchEvent, req: Request, path: string): Promise<Response> {
  const c = await caches.open(CACHE);
  const kept = await c.match(path);
  if (kept) return kept;
  const r = await fetch(req);
  if (r.ok && !r.redirected) e.waitUntil(c.put(path, r.clone()));
  return r;
}
