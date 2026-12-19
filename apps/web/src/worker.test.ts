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
  it('pauses a scan and save at checkpoints, and releases a paused save on cancel', async () => {
    await boot();
    const files = [slow('a.txt', 'Contact contact@firm.de'), slow('b.txt', 'Second')];
    const scan = send({ type: 'scan', files, options: {} });
    const run = seq;
    const pause = async (run: number) => {
      await send({ type: 'pause', run });
      await vi.waitFor(() => expect(posts).toContainEqual({ type: 'paused', run }));
      expect(posts.some((p) => p.id === run)).toBe(false);
    };
    await pause(run);
    await send({ type: 'resume', run });
    expect((await scan).type).toBe('scanned');
    const { root, seen } = folder();
    const save = () => send({ type: 'write', out: root, writers: 0, restore: true });
    const first = save();
    await pause(seq);
    expect(seen.written.size).toBe(0);
    await send({ type: 'stop' });
    expect((await first).type).toBe('error');
    const retry = save();
    const writing = seq;
    await pause(writing);
    await send({ type: 'resume', run: writing });
    expect(await retry).toMatchObject({ type: 'written', summary: { written: 2 } });
    expect(seen.written.size).toBe(2);
  });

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
      return { dispose: async () => undefined, detect: async (t: string[]) => t.map((s) => {
        const start = s.indexOf('Jürgen');
        return start < 0 ? [] : [{ start, end: start + 6, label: 'person', score: 1 }];
      }) };
    };
    await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'cpu' });
    const shown = posts.filter((m) => m.type === 'progress' && m.phase === 'model');
    expect(shown.length).toBeLessThanOrEqual(3);
    expect(shown.at(-1)).toMatchObject({ done: 500, total: 500 });
  });

  it('a model started ahead of the scan loads once, and the scan shows it running', async () => {
    await boot();
    let loads = 0;
    model.load = async () => (loads++, { dispose: async () => undefined, detect: async (t: string[]) => t.map((s) => {
      const start = s.indexOf('Jürgen');
      return start < 0 ? [] : [{ start, end: start + 6, label: 'person', score: 1 }];
    }) });
    expect((await send({ type: 'model', device: 'cpu' })).type).toBe('model');
    posts = [];
    await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'cpu' });
    expect(loads).toBe(1);
    expect(posts.filter((m) => m.type === 'progress' && m.phase === 'prepare')).toHaveLength(1);
  });

  it('a GPU startup failure never silently selects the lower precision build', async () => {
    await boot();
    const devices: string[] = [];
    model.load = async (o) => {
      devices.push(o.device);
      throw new Error('The card has no memory left.');
    };
    const r = await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'gpu' });
    expect(r.type === 'error' && r.message).toMatch(/^Local AI could not run\. .*no memory left/);
    expect(devices).toEqual(['webgpu']);
  });

  it('restarts on the same device and retries the failed batch', async () => {
    await boot();
    const devices: string[] = [];
    model.load = async (o) => {
      devices.push(o.device);
      return { dispose: async () => {}, detect: async (texts: string[]) => texts.map((s) => {
        const name = s.includes('Jürgen') ? 'Jürgen' : 'Okonkwo';
        if (name !== 'Jürgen' && devices.length === 1) throw new Error('device lost');
        const start = s.indexOf(name);
        return start < 0 ? [] : [{ start, end: start + name.length, label: 'person', score: 1 }];
      }) };
    };
    const r = await send({ type: 'scan', files: [file('one.txt', 'Herr Okonkwo schreibt.')], options: {}, device: 'gpu' });
    expect(r).toMatchObject({ type: 'scanned', usedModel: true, device: 'gpu' });
    expect(devices).toEqual(['webgpu', 'webgpu']);
    const { root, seen } = folder();
    await send({ type: 'write', out: root, restore: false });
    expect(new TextDecoder().decode(seen.written.get('one.txt') as Uint8Array)).toMatch(/Herr \[\[/);
  });

  it('refuses silent empty predictions halfway through a folder, even after restarting', async () => {
    await boot();
    let calls = 0;
    model.load = async () => ({ dispose: async () => {}, detect: async (texts: string[]) => {
      calls++;
      return texts.map((s) => {
        const start = s.indexOf('Jürgen');
        return calls === 1 && start >= 0 ? [{ start, end: start + 6, label: 'person', score: 1 }] : [];
      });
    } });
    const files = [file('early.txt', 'word '.repeat(51000)), file('late.txt', 'Late note')];
    const r = await send({ type: 'scan', files, device: 'cpu', options: {} });
    expect(r.type === 'error' && r.message).toContain('failed its test sentence');
    expect(calls).toBe(3);
  });

  it('stops on missing inference results', async () => {
    await boot();
    model.load = async () => ({ dispose: async () => {}, detect: async () => [] });
    const r = await send({ type: 'scan', files: [file('x.txt', 'Someone here')], device: 'cpu', options: {} });
    expect(r.type === 'error' && r.message).toMatch(/result for every document/);
  });

  it('keeps early local marks and runs the same AI on the last file past a text budget', async () => {
    await boot();
    const read: string[] = [];
    model.load = async () => ({ dispose: async () => {}, detect: async (texts: string[]) => texts.map((s) => {
      if (s.includes('Jürgen')) return [{ start: s.indexOf('Jürgen'), end: s.indexOf('Jürgen') + 6, label: 'person', score: 1 }];
      read.push(s);
      return [...s.matchAll(/Koch|Okonkwo/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, label: 'person', score: 1 }));
    }) });
    const files = [file('early.txt', 'Herr Koch. ' + 'word '.repeat(51000)), file('late.txt', 'Frau Okonkwo.')];
    const r = await send({ type: 'scan', files, device: 'cpu', options: { fullTextBudget: 1 } });
    expect(r).toMatchObject({ type: 'scanned', usedModel: true, skipped: [] });
    expect(read.join(' ')).toContain('Frau Okonkwo');
    expect(read.every((s) => s.length <= 100_000)).toBe(true);
    const { root, seen } = folder();
    expect(await send({ type: 'write', out: root, restore: false })).toMatchObject({ type: 'written', summary: { written: 2 } });
    for (const f of files) expect(new TextDecoder().decode(seen.written.get(f.path) as Uint8Array)).not.toMatch(/Koch|Okonkwo/);
  });

  it('isolates cloud errors, retries the same snapshot and allows a fresh save after exclusions', async () => {
    await boot();
    const f = file('ok.txt', 'OK');
    const read = f.file.arrayBuffer.bind(f.file);
    vi.spyOn(f.file, 'arrayBuffer').mockRejectedValueOnce(new DOMException('sync', 'NotReadableError')).mockImplementation(read);
    const files = [{ ...file('missing', ''), unreadable: 'folder' as const }, f];
    expect(await send({ type: 'scan', files, options: {} })).toMatchObject({ type: 'scanned', skipped: [{ path: 'missing', reason: 'unavailable-folder' }] });
    const { root, seen } = folder();
    expect(await send({ type: 'write', out: root, restore: false, leaveOut: [f.path] })).toMatchObject({ summary: { written: 0, skipped: 2 } });
    expect(await send({ type: 'write', out: root, restore: false })).toMatchObject({ summary: { written: 1, skipped: 1 } });
    expect([...seen.written.keys()]).toEqual(['ok.txt']);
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

  it('isolates a rejected output path without dropping other files', async () => {
    await boot();
    const files = ['one.txt', 'blocked.txt', 'three.txt'].map((path) => file(path, 'info'));
    await send({ type: 'scan', files, options: {} });
    const { root, seen } = folder();
    const open = root.getFileHandle.bind(root);
    root.getFileHandle = (n, opts) => n === 'blocked.txt' ? Promise.reject(new TypeError('Invalid name')) : open(n, opts);
    const r = await send({ type: 'write', out: root, restore: false });
    expect(r).toMatchObject({ type: 'written', summary: { written: 2, skipped: 1, reasons: { 'output-name': 1 } } });
    expect([...seen.written.keys()]).toEqual(['one.txt', 'three.txt']);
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

  it('the key file alone puts the names back; any other file is not a key', async () => {
    await boot();
    // without the model only fixed shapes and own words are masked: Okonkwo is an own word
    await send({ type: 'scan', files: [file('docs/one.txt', 'Herr Okonkwo schreibt an Frau Weiß.')], options: { customWords: ['Okonkwo'] } });
    const w = await send({ type: 'write', out: folder().root, restore: true });
    if (w.type !== 'written') throw new Error(w.type);
    const key = { bytes: w.restore!.slice(0) };
    expect(await send({ type: 'key', key })).toMatchObject({ state: 'ok' });
    const data = JSON.parse(new TextDecoder().decode(key.bytes)) as { entries: { original: string; substitute: string }[] };
    const okonkwo = data.entries.find((e) => e.original === 'Okonkwo')!;
    expect(await send({ type: 'unmask', text: `Gruß an Herrn ${okonkwo.substitute}`, key })).toMatchObject({ edits: [{ text: 'Okonkwo' }] });
    expect(await send({ type: 'key', key: { bytes: new TextEncoder().encode('{"hello":1}').buffer } })).toMatchObject({ state: 'invalid' });
  });

  it('two scans at the start load the word lists once', async () => {
    await boot();
    await Promise.all([send({ type: 'scan', files: [file('one.txt', 'x')], options: {} }), send({ type: 'scan', files: [file('two.txt', 'y')], options: {} })]);
    expect(fetched.filter((u) => u === '/data/surnames.json')).toHaveLength(1);
  });
});
