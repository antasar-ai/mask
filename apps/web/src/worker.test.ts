// The job worker, run here in Node: messages in, answers out. The word lists come from packages/core/data;
// the AI model is a stand-in each test controls.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FromWorker, ToWorker } from './protocol.ts';

const DATA = resolve(import.meta.dirname, '../../../packages/core/data');

/** The stand-in for PiiModel.load: each test sets what it does. */
const model = vi.hoisted(() => ({ load: (_o: { onLoad?: (p: object) => void; device: string }): Promise<unknown> => Promise.reject(new Error('no model')) }));
vi.mock('@antasar/mask-model', () => ({ PiiModel: { load: (o: { onLoad?: (p: object) => void; device: string }) => model.load(o) } }));
/** Counts how often a key file is opened: each time runs its password through PBKDF2. */
const keys = vi.hoisted(() => ({ opened: 0 }));
vi.mock('@antasar/mask-core', async (actual) => {
  const real = await actual<typeof import('@antasar/mask-core')>();
  return { ...real, readRestoreFile: (...a: Parameters<typeof real.readRestoreFile>) => (keys.opened++, real.readRestoreFile(...a)) };
});
/** How many times loading the format handlers fails before it works. */
const handlers = vi.hoisted(() => ({ failures: 0 }));
vi.mock('./handlers.ts', async (actual) => {
  const real = await actual<typeof import('./handlers.ts')>();
  return { loadHandlers: () => (handlers.failures-- > 0 ? Promise.reject(new Error('The PDF reader did not load.')) : real.loadHandlers()) };
});

let posts: FromWorker[] = [];
let waiting = new Map<number, (m: FromWorker) => void>();
let seq = 0;
let fetched: string[] = [];

/** A fresh worker module: its state starts empty. */
async function boot(fetchHook?: (url: string) => Response | undefined) {
  vi.resetModules();
  posts = [];
  waiting = new Map();
  fetched = [];
  const self = {
    crossOriginIsolated: false,
    postMessage: (m: FromWorker) => {
      posts.push(m);
      if (m.id !== undefined) waiting.get(m.id)?.(m), waiting.delete(m.id);
    },
    addEventListener: () => undefined,
    onmessage: undefined as unknown as (e: { data: ToWorker }) => Promise<void>,
  };
  vi.stubGlobal('self', self);
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(url);
    const hooked = fetchHook?.(url);
    if (hooked) return hooked;
    if (url.startsWith('/data/')) return new Response(readFileSync(join(DATA, url.slice(6))));
    if (url.includes('/ort/')) return new Response(new Uint8Array([0, 0, 0, 0]));
    return new Response(null, { status: 404 });
  });
  await import('./worker.ts');
  return self;
}

function send<M extends ToWorker>(m: M): Promise<FromWorker> {
  const id = ++seq;
  const answer = new Promise<FromWorker>((resolve) => waiting.set(id, resolve));
  void (globalThis as unknown as { self: { onmessage(e: { data: ToWorker }): Promise<void> } }).self.onmessage({ data: { ...m, id } });
  return answer;
}

const file = (path: string, text: string) => ({ path, file: new File([text], path.split('/').pop()!) });
/** A file that takes a moment to read, as a large one does: other messages come in meanwhile. */
function slow(path: string, text: string) {
  const f = new File([text], path.split('/').pop()!);
  const read = f.arrayBuffer.bind(f);
  Object.defineProperty(f, 'arrayBuffer', { value: () => new Promise((r) => setTimeout(() => r(read()), 20)) });
  return { path, file: f };
}

/** A folder to save into, in memory: what was written, and how often a folder was opened. */
function folder(failOn?: string) {
  const seen = { opened: 0, written: new Map<string, unknown>(), aborted: [] as string[] };
  const dir = (at: string): FileSystemDirectoryHandle =>
    ({
      name: at,
      getDirectoryHandle: async (n: string) => (seen.opened++, dir(`${at}${n}/`)),
      getFileHandle: async (n: string) => ({
        createWritable: async () => ({
          write: async (b: unknown) => {
            if (`${at}${n}` === failOn) throw new Error('The disk is full.');
            seen.written.set(`${at}${n}`, b);
          },
          close: async () => undefined,
          abort: async () => void seen.aborted.push(`${at}${n}`),
        }),
      }),
    }) as unknown as FileSystemDirectoryHandle;
  return { root: dir(''), seen };
}

beforeEach(() => {
  handlers.failures = 0;
  model.load = () => Promise.reject(new Error('no model'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('job worker', () => {
  it('two scans sent at once each answer for their own files', async () => {
    await boot();
    await send({ type: 'scan', files: [file('warm.txt', 'x')], options: {} });
    const a = send({ type: 'scan', files: [slow('a/one.txt', 'Herr Okonkwo schreibt.'), slow('a/two.txt', 'Frau Weiß antwortet.')], options: {} });
    const b = send({ type: 'scan', files: [file('b/three.txt', 'Hallo Jürgen.'), file('b/four.txt', 'Danke.'), file('b/five.txt', 'Gruß')], options: {} });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.type).toBe('scanned');
    expect(rb.type).toBe('scanned');
    if (ra.type !== 'scanned' || rb.type !== 'scanned') return;
    expect(ra.summary.files).toBe(2);
    expect(rb.summary.files).toBe(3);
    // the later scan is the one the check and the save work on
    const p = await send({ type: 'preview', path: 'b/three.txt' });
    expect(p.type).toBe('preview');
  });

  it('a model that answers after the scan gave up on it is closed, and says nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await boot();
    let late: (m: unknown) => void = () => undefined;
    const dispose = vi.fn(async () => undefined);
    model.load = () => new Promise((resolve) => (late = resolve));
    const scanned = send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'cpu' });
    await vi.advanceTimersByTimeAsync(90_000);
    // masking does not go on without the model: the scan ends, and says why
    const r = await scanned;
    expect(r.type === 'error' && r.message).toMatch(/^Local AI could not run\. .*did not start/);
    posts = [];
    late({ dispose, detect: async () => [[]] });
    await vi.advanceTimersByTimeAsync(10);
    expect(dispose).toHaveBeenCalledOnce();
    expect(posts).toEqual([]);
  });

  it('model download progress comes at most every 100 ms, and the last of it always', async () => {
    await boot();
    model.load = async (o) => {
      for (let i = 1; i <= 500; i++) o.onLoad?.({ status: 'progress', file: 'model.onnx', loaded: i, total: 500 });
      return { dispose: async () => undefined, detect: async (t: string[]) => t.map(() => []) };
    };
    await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'cpu' });
    const shown = posts.filter((m) => m.type === 'progress' && m.phase === 'model');
    expect(shown.length).toBeLessThanOrEqual(3);
    expect(shown.at(-1)).toMatchObject({ done: 500, total: 500 });
  });

  it('when the graphics card fails and the processor cannot start either, both reasons show', async () => {
    await boot();
    model.load = async (o) => Promise.reject(new Error(o.device === 'webgpu' ? 'The card has no memory left.' : 'model_quantized.onnx: 404'));
    const r = await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'gpu' });
    expect(r.type === 'error' && r.message).toMatch(/^Local AI could not run\. [\s\S]*no memory left[\s\S]*404/);
  });

  it('a model that fails while it reads ends the scan too', async () => {
    await boot();
    model.load = async () => ({ dispose: async () => undefined, detect: async () => Promise.reject(new Error('Array buffer allocation failed')) });
    const r = await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'cpu' });
    expect(r.type === 'error' && r.message).toBe('Local AI could not run. Array buffer allocation failed');
  });

  it('a set up that failed halfway is done again on the next scan', async () => {
    await boot();
    handlers.failures = 1;
    const first = await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {} });
    expect(first).toMatchObject({ type: 'error', message: 'The PDF reader did not load.' });
    const again = await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {} });
    expect(again).toMatchObject({ type: 'scanned', summary: { skipped: 0 } });
  });

  it('a file that fails to save is cancelled, not left half written', async () => {
    await boot();
    await send({ type: 'scan', files: [file('docs/one.txt', 'Herr Okonkwo schreibt.')], options: {} });
    const { root, seen } = folder('docs/one.txt');
    const r = await send({ type: 'write', out: root, restore: false });
    expect(r).toMatchObject({ type: 'error', message: 'The disk is full.' });
    expect(seen.aborted).toEqual(['docs/one.txt']);
  });

  it('a folder is opened once, however many files go into it', async () => {
    await boot();
    const files = ['one', 'two', 'three', 'four'].map((n) => file(`docs/notes/${n}.txt`, 'Herr Okonkwo schreibt.'));
    await send({ type: 'scan', files, options: {} });
    const { root, seen } = folder();
    expect(await send({ type: 'write', out: root, restore: false })).toMatchObject({ type: 'written' });
    expect(seen.written.size).toBe(4);
    expect(seen.opened).toBe(2);
  });

  it('without private storage the ZIP comes back as one Blob, not copied into a buffer', async () => {
    await boot();
    await send({ type: 'scan', files: [file('docs/one.txt', 'Herr Okonkwo schreibt.')], options: {} });
    const r = await send({ type: 'write', restore: false });
    expect(r.type).toBe('written');
    if (r.type !== 'written') return;
    expect(r.zip).toBeInstanceOf(Blob);
    const bytes = new Uint8Array(await (r.zip as unknown as Blob).arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]);
  });

  it('a ZIP the page lets go of is deleted even while a stopped worker still holds it open', async () => {
    const files = new Set(['masked-1.zip', 'masked-2.zip']);
    let busy = 2; // the stopped worker's handle closes after two tries
    const root = {
      entries: async function* () {
        for (const n of [...files]) yield [n, {}];
      },
      removeEntry: async (n: string) => {
        if (n === 'masked-1.zip' && busy-- > 0) throw new DOMException('open', 'NoModificationAllowedError');
        files.delete(n);
      },
    };
    vi.stubGlobal('navigator', { ...navigator, storage: { getDirectory: async () => root }, locks: { request: async () => undefined } });
    await boot();
    expect(await send({ type: 'forget', name: 'masked-1.zip' })).toMatchObject({ type: 'done' });
    expect([...files]).toEqual(['masked-2.zip']);
    vi.unstubAllGlobals();
  });

  it('a key file is opened once for the same bytes and password', async () => {
    await boot();
    await send({ type: 'scan', files: [file('docs/one.txt', 'Herr Okonkwo schreibt an Frau Weiß.')], options: {} });
    const w = await send({ type: 'write', out: folder().root, restore: true, restorePassword: 'K7QM-4TXR-9WPB-H3TW' });
    if (w.type !== 'written') throw new Error(w.type);
    keys.opened = 0;
    const key = () => ({ bytes: w.restore!.slice(0), password: 'K7QM-4TXR-9WPB-H3TW' });
    expect(await send({ type: 'key', key: key() })).toMatchObject({ state: 'ok' });
    expect(await send({ type: 'unmask', text: 'Hallo', key: key() })).toMatchObject({ type: 'unmasked' });
    expect(await send({ type: 'unmask', text: 'Hallo again', key: key() })).toMatchObject({ type: 'unmasked' });
    expect(keys.opened).toBe(1);
    expect(await send({ type: 'key', key: { ...key(), password: 'wrong' } })).toMatchObject({ state: 'wrong' });
  });

  it('two scans at the start load the word lists once', async () => {
    await boot();
    await Promise.all([send({ type: 'scan', files: [file('one.txt', 'x')], options: {} }), send({ type: 'scan', files: [file('two.txt', 'y')], options: {} })]);
    expect(fetched.filter((u) => u === '/data/surnames.json')).toHaveLength(1);
  });
});
