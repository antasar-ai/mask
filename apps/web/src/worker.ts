// All the work happens here, off the page: reading files, the model, masking and writing.
// Nothing leaves the browser; the only requests go to this site for the model and word lists.

import {
  HandlerRegistry,
  LEXICON_FILES,
  Lexicon,
  MaskJob,
  ZipOutput,
  parseLexiconFiles,
  readRestoreFile,
  restoreFiles,
  Restorer,
  toWrite,
  writeRestoreFile,
  type FileOutcome,
  type FileResult,
  type JobFile,
  type JobOptions,
  type NerModel,
  type LexiconFiles,
  type RestoreData,
  type RestoreFile,
} from '@antasar/mask-core';
import { loadHandlers } from './handlers.ts';
import { modelFiles, type ModelDtype } from '@antasar/mask-model/files';
import type { PiiModel } from '@antasar/mask-model';
import { NO_AI, type Added, type Device, type FromWorker, type FromWriter, type InputFile, type KeyInput, type ModelFiles, type ModelUse, type Probe, type ToWorker, type ToWriter, type WriterStats } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;
const post = (m: FromWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);

const BASE = import.meta.env.BASE_URL;
const MODEL_DIR = `${BASE}models/bardsai/eu-pii-anonimization-multilang-v3/`;

let lexicon: Lexicon | undefined;
/** The word lists as fetched, for the write workers. */
let lexiconFiles: LexiconFiles | undefined;
let registry: HandlerRegistry | undefined;
let job: MaskJob | undefined;
let inputs = new Map<string, InputFile>();
let scanned = new Map<string, FileResult>();
/** The write in progress. 'stop' marks it: it ends after the file it is on, and a later write waits for it. */
let writing: { run?: Run; stopped: boolean; done: Promise<unknown> } = { stopped: false, done: Promise.resolve() };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let setupOnce: Promise<void> | undefined;
/** Loads the word lists and the handlers once; a set up that failed on the way is tried again from the start. */
function setup(): Promise<void> {
  if (setupOnce) return setupOnce;
  setupOnce = (async () => {
    post({ type: 'progress', phase: 'data', done: 0, total: 1 });
    const texts = await Promise.all(LEXICON_FILES.map((f) => fetch(`${BASE}data/${f}`).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${f}: ${r.status}`))))));
    const files = Object.fromEntries(LEXICON_FILES.map((f, i) => [f, texts[i]!])) as LexiconFiles;
    const handlers = await loadHandlers();
    lexiconFiles = files;
    lexicon = new Lexicon(parseLexiconFiles(files));
    registry = new HandlerRegistry(handlers);
  })();
  setupOnce.catch(() => (setupOnce = undefined));
  return setupOnce;
}

/** The system check: both ways to run the model, the graphics card, and the space left. Nothing is downloaded. */
async function probe(): Promise<FromWorker> {
  await dropOldFiles();
  const [cpu, gpu, graphics, free] = await Promise.all([filesOf('q8'), filesOf('fp16'), checkGraphics(), freeSpace()]);
  return { type: 'probe', cpu, gpu, graphics, free };
}

/** Deletes model files an earlier version of the app cached and this one no longer loads, such as an older
 * graphics-card build (616 MB): the space is the user's, and the check below counts it as free. */
async function dropOldFiles(): Promise<void> {
  try {
    const cache = await caches.open('transformers-cache');
    const dir = new URL(`${MODEL_DIR}onnx/`, self.location.href).href;
    const used = new Set([...modelFiles('q8'), ...modelFiles('fp16')].map((f) => new URL(MODEL_DIR + f, self.location.href).href));
    for (const r of await cache.keys()) if (r.url.startsWith(dir) && !used.has(r.url)) await cache.delete(r);
  } catch {
    /* no Cache API: nothing was kept */
  }
}

/** Whether the browser has all files of one way already, how large they are, and whether this site has them. */
async function filesOf(dtype: ModelDtype): Promise<ModelFiles> {
  const list = modelFiles(dtype);
  let stored: (Response | undefined)[] = [];
  try {
    const cache = await caches.open('transformers-cache');
    stored = await Promise.all(list.map((f) => cache.match(MODEL_DIR + f)));
  } catch {
    /* no Cache API: the model downloads each time */
  }
  const cached = stored.length === list.length && stored.every(Boolean);
  // a stored file is sized from its own copy, which works with the network off. Asked of the site: -1 when the site
  // answers it has no such file, 0 (size unknown) when there is no answer, so being offline never reads as missing
  const head = (f: string) => fetch(MODEL_DIR + f, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? Number(r.headers.get('content-length')) || 0 : -1), () => 0);
  const sizes = await Promise.all(list.map((f, i) => Number(stored[i]?.headers.get('content-length')) || head(f)));
  return { cached, bytes: sizes.reduce((a, b) => a + Math.max(b, 0), 0), missing: !cached && sizes.includes(-1) };
}

/** The largest buffer the graphics card must hold: the model's word table, 256,000 words of 768 numbers in 8 bit. */
const LARGEST_BUFFER = 256_000 * 768;
const MAKERS: Record<string, string> = { apple: 'Apple', nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel', qualcomm: 'Qualcomm', arm: 'Arm' };

interface GpuAdapter {
  features: Set<string>;
  limits: { maxBufferSize: number; maxStorageBufferBindingSize: number };
  info?: { vendor?: string; description?: string; isFallbackAdapter?: boolean };
  isFallbackAdapter?: boolean;
  requestDevice(d?: { requiredFeatures?: string[]; requiredLimits?: Record<string, number> }): Promise<{ destroy(): void }>;
}

/** The promise's answer, or a failure after ms: some graphics drivers never answer. */
const within = <T>(ms: number, p: Promise<T>, why: string) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(why)), ms))]);

/** Whether the model can run on the graphics card: WebGPU, 16-bit numbers, buffers large enough, and a device that starts. */
async function checkGraphics(): Promise<Probe['graphics']> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(o?: object): Promise<GpuAdapter | null> } }).gpu;
  if (!gpu) return { ok: false, why: 'This browser does not let web pages use the graphics card. Chrome and Edge do.' };
  const late = 'The graphics card did not answer in time.';
  try {
    const a = await within(5_000, gpu.requestAdapter({ powerPreference: 'high-performance' }), late);
    if (!a) return { ok: false, why: 'The browser found no graphics card it can use.' };
    // a software stand-in computes on the processor, slower than the processor's own way
    if (a.info?.isFallbackAdapter || a.isFallbackAdapter) return { ok: false, why: 'The browser offers only a software stand-in for the graphics card.' };
    const vendor = a.info?.vendor ?? '';
    const name = a.info?.description || MAKERS[vendor] || (vendor ? vendor[0]!.toUpperCase() + vendor.slice(1) : undefined);
    if (!a.features.has('shader-f16')) return { ok: false, name, why: 'The graphics card cannot compute with 16-bit numbers.' };
    if (a.limits.maxBufferSize < LARGEST_BUFFER || a.limits.maxStorageBufferBindingSize < LARGEST_BUFFER) return { ok: false, name, why: 'The graphics card cannot hold the model in one piece.' };
    const asked = a.requestDevice({ requiredFeatures: ['shader-f16'], requiredLimits: { maxBufferSize: LARGEST_BUFFER, maxStorageBufferBindingSize: LARGEST_BUFFER } });
    // a device that arrives after the check gave up is closed all the same
    asked.then((d) => d.destroy(), () => undefined);
    await within(5_000, asked, late);
    return { ok: true, name };
  } catch (e) {
    return { ok: false, why: message(e) };
  }
}

async function freeSpace(): Promise<number | undefined> {
  try {
    const e = await navigator.storage.estimate();
    return e.quota !== undefined && e.usage !== undefined ? e.quota - e.usage : undefined;
  } catch {
    return undefined;
  }
}

/** A model that has gone this long without a sign of progress will not start: the scan stops. */
const STALL_MS = 90_000;

/** One runtime for both ways: the WebAssembly build with WebGPU, as fast on the processor as the plain one
 * (measured: 950 to 1,020 characters a second for both). Its 27 MB are over Cloudflare's 25 MiB a file, so
 * the app ships it gzipped (6.6 MB) and unpacks it here. */
const RUNTIME = `${BASE}ort/ort-wasm-simd-threaded.asyncify`;
let runtimeBytes: Promise<ArrayBuffer> | undefined;
function runtime(): Promise<ArrayBuffer> {
  runtimeBytes ??= fetch(`${RUNTIME}.wasm.gz`).then(async (r) => {
    if (!r.ok) throw new Error(`The AI runtime did not load (${r.status}).`);
    const bytes = await r.arrayBuffer();
    const head = new Uint8Array(bytes, 0, 2);
    // a server that unpacked it on the way (Content-Encoding) hands over the runtime itself
    if (head[0] !== 0x1f || head[1] !== 0x8b) return bytes;
    return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  });
  runtimeBytes.catch(() => (runtimeBytes = undefined));
  return runtimeBytes;
}

/** A sentence with two names: a graphics card that computes wrongly in 16 bit finds neither. */
const SELF_TEST = 'Hallo Frau Okonkwo, bitte mit Jürgen Weiß die Freigabe abstimmen.';

// A driver can return plausible arrays of empty predictions after a reset.
// Include a separate known sentence with every inference call. It never enters
// the user's register, report or recovery key.
async function checkedDetection(ner: PiiModel, texts: string[], progress?: (done: number, total: number) => void, checkpoint?: Checkpoint) {
  const result = await ner.detect([...texts, SELF_TEST], progress, checkpoint);
  if (result.length !== texts.length + 1) throw new Error('The model did not return a result for every document.');
  const at = SELF_TEST.indexOf('Jürgen');
  if (!result[texts.length]?.some((s) => s.label === 'person' && !s.soft && Number.isFinite(s.score) && s.start <= at && s.end > at)) {
    throw new Error('The AI model failed its test sentence. No files were saved.');
  }
  return result.slice(0, -1);
}

/** Starts the model on one device: fp16 on the graphics card, int8 on four threads of the processor. */
function start(device: Device): Promise<PiiModel> {
  return new Promise<PiiModel>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // once given up on, a model that still arrives is closed: it would hold its memory unused
    let settled = false;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ((settled = true), reject(new Error(`It did not start within ${STALL_MS / 1000} seconds.`))), STALL_MS);
    };
    const files = new Map<string, { loaded: number; total: number }>();
    let shown = 0;
    const onLoad = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (settled || p.status !== 'progress' || !p.file) return;
      alive();
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) (loaded += f.loaded), (total += f.total);
      // the download reports every few kilobytes: the page needs a few a second, and the end
      if (loaded < total && Date.now() - shown < 100) return;
      shown = Date.now();
      post({ type: 'progress', phase: 'model', done: loaded, total });
    };
    const wasmPaths = { mjs: `${RUNTIME}.mjs`, wasm: `${RUNTIME}.wasm` };
    // on the processor, threads need a cross-origin isolated page and runtime files (the app's headers make them so);
    // four is the measured best on a 10-core laptop, eight are slower. The graphics card does the work itself: one
    // thread reads as fast (11,650 against 11,520 characters a second in Chrome) and starts no thread workers, which
    // in some browsers never start inside this worker
    const numThreads = device === 'gpu' || !self.crossOriginIsolated ? 1 : Math.max(1, Math.min(4, navigator.hardwareConcurrency - 1));
    alive();
    Promise.all([runtime(), import('@antasar/mask-model')])
      .then(([wasmBinary, { PiiModel }]) =>
        PiiModel.load({ localModelPath: `${BASE}models/`, wasmPaths, wasmBinary, onLoad, numThreads, device: device === 'gpu' ? 'webgpu' : 'wasm', dtype: device === 'gpu' ? 'fp16' : 'q8' }),
      )
      .then(async (m) => {
        if (device !== 'gpu') return m;
        try {
          await checkedDetection(m, []);
          return m;
        } catch (e) {
          await m.dispose().catch(() => undefined);
          throw e;
        }
      })
      .then(
        (m) => {
          if (settled) return void m.dispose().catch(() => undefined);
          settled = true;
          resolve(m);
        },
        (e) => ((settled = true), reject(e)),
      )
      .finally(() => clearTimeout(timer));
  });
}

/** Keep one precision for the entire job, including retries. */
type Loaded = { ner: PiiModel; device: Device };
let model: { want: Device; ready: Promise<Loaded> } | undefined;

function loadModel(want: Device, restart = false): Promise<Loaded> {
  if (!restart && model?.want === want) return model.ready;
  const before = model?.ready;
  const ready = (async (): Promise<Loaded> => {
    await before?.then((m) => m.ner.dispose(), () => undefined).catch(() => undefined);
    return { ner: await start(want), device: want };
  })();
  model = { want, ready };
  ready.catch(() => model?.ready === ready && (model = undefined));
  return ready;
}

// Retry a transient sync error against the same File snapshot. Opening a new
// handle could silently switch to a different version between scan and write.
async function readFile(file: File) {
  for (let i = 0; ; i++) {
    try {
      return new Uint8Array(await file.arrayBuffer());
    } catch (e) {
      if (i >= 2 || (e as DOMException).name !== 'NotReadableError') throw e;
      await new Promise((resolve) => setTimeout(resolve, 150 * (i + 1)));
    }
  }
}

const jobFile = (f: InputFile): JobFile => ({ path: f.path, size: f.file.size, read: () => readFile(f.file) });

/** Opens a key file. Anything that is not one throws 'Not a restore file', the words explain() knows. */
const readKey = (k: KeyInput): RestoreData => readRestoreFile(new Uint8Array(k.bytes));

/** The files the earlier key lists: they stay listed in the key of the follow-up job. */
let earlierFiles: RestoreFile[] = [];

function previousJob(k?: KeyInput) {
  earlierFiles = [];
  if (!k) return {};
  const data = readKey(k);
  earlierFiles = data.files ?? [];
  return { previous: data.entries, previousSeed: data.seed };
}

const enc = new TextEncoder();
const PDF_IMAGE = [enc.encode('/Subtype/Image'), enc.encode('/Subtype /Image')];

function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  for (let i = hay.indexOf(needle[0]!); i >= 0 && i <= hay.length - needle.length; i = hay.indexOf(needle[0]!, i + 1)) {
    let k = 1;
    while (k < needle.length && hay[i + k] === needle[k]) k++;
    if (k === needle.length) return true;
  }
  return false;
}

/**
 * Pictures inside a file, which nobody checks: mail, ZIP and Office handlers report them; a PDF names each
 * picture /Subtype/Image in plain text, as picture streams are never compressed into object streams.
 */
function hasPictures(path: string, bytes: Uint8Array, codes: string[]): boolean {
  if (codes.some((c) => c === 'image-not-checked' || c === 'not-checked')) return true;
  return /\.pdf$/i.test(path) && PDF_IMAGE.some((n) => contains(bytes, n));
}

type Scanned = ModelUse & { pictures: string[]; job: MaskJob };
// A pause belongs to a single request. A late click cannot block a retry or the automatic save.
type Checkpoint = () => Promise<void>;
class Run {
  private gate?: { wait: Promise<void>; release: () => void; announced: boolean };
  private lastYield = Date.now();
  readonly id: number;
  constructor(id: number) { this.id = id; }

  pause() {
    if (this.gate) return;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    this.gate = { wait, release, announced: false };
  }

  resume() {
    this.gate?.release();
    this.gate = undefined;
  }

  checkpoint = async () => {
    // Synchronous WASM passes can otherwise starve the worker's message queue.
    if (Date.now() - this.lastYield >= 200) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      this.lastYield = Date.now();
    }
    if (!this.gate) return;
    if (!this.gate.announced) post({ type: 'paused', run: this.id });
    this.gate.announced = true;
    await this.gate.wait;
  };
}
const runs = new Map<number, Run>();

/** A later scan waits for the one in progress, so two scans never fill the same job. */
let scanning: Promise<unknown> = Promise.resolve();

function scan(checkpoint: Checkpoint, files: InputFile[], options: Partial<JobOptions>, device: Device | undefined, previous?: KeyInput): Promise<Scanned> {
  const run = scanning.catch(() => undefined).then(() => scanOnce(checkpoint, files, options, device, previous));
  // Do not pin a completed job via the fulfilled promise during the next scan.
  scanning = run.then(() => undefined, () => undefined);
  return run;
}

async function scanOnce(checkpoint: Checkpoint, files: InputFile[], options: Partial<JobOptions>, device: Device | undefined, previous?: KeyInput): Promise<Scanned> {
  await setup();
  // the model loads while the files are read. It decides every name and company: when it cannot download, start or
  // run, the scan ends there (NO_AI), as soon as that is known
  const noAi = (e: unknown) => new Error(NO_AI + message(e));
  const starting = device && loadModel(device);
  let failed: { e: unknown } | undefined;
  // said for every scan: a model started ahead (the set up does) is running already, and the list of steps shows it
  starting?.then(() => post({ type: 'progress', phase: 'prepare', done: 1, total: 1 }), (e: unknown) => (failed = { e }));
  // A budget here is a batch size, never a cutoff. Wait between files for inference to
  // catch up, then discard the input text. Only the register and per-file marks are needed to write.
  // A rescan replaces the previous job. Release its matcher, marks and any
  // held outputs before retaining another folder's contents.
  job = undefined;
  inputs.clear();
  scanned.clear();
  const j = new MaskJob(lexicon!, registry!, { ...options, ...previousJob(previous), ...(device && { fullTextBudget: Infinity }) });
  let loaded: Loaded | undefined;
  let through = 0;
  const flush = async (end: number) => {
    if (!starting) return;
    try {
      await checkpoint();
      loaded ??= await starting;
      const ner: NerModel = {
        id: loaded.ner.id,
        async detect(texts, progress) {
          await checkpoint();
          try {
            return await checkedDetection(loaded!.ner, texts, progress, checkpoint);
          } catch {
            // A device can reset hours into a run. Retry this call once from
            // scratch on the selected build. A second failure stops the scan.
            loaded = await loadModel(loaded!.device, true);
            return checkedDetection(loaded.ner, texts, progress, checkpoint);
          }
        },
      };
      await j.classify(ner, (done, total) => {
        const fraction = total ? done / total : 1;
        post({ type: 'progress', phase: 'detect', done: through + (end - through) * fraction, total: files.length });
      });
      through = end;
      post({ type: 'progress', phase: 'detect', done: end, total: files.length });
      if (end < files.length || j.scanner.batchReady) j.scanner.releaseTexts();
    } catch (e) {
      throw noAi(e);
    }
  };
  const pictures: string[] = [];
  let last = 0;
  for (let i = 0; i < files.length; i++) {
    await checkpoint();
    const f = files[i]!;
    if (failed) throw noAi(failed.e);
    if (Date.now() - last > 100) (last = Date.now()), post({ type: 'progress', phase: 'read', done: i, total: files.length, detail: f.path });
    if (f.unreadable) {
      j.files.set(f.path, { path: f.path, status: 'skipped', reason: f.unreadable === 'folder' ? 'unavailable-folder' : 'unavailable', issues: [] });
      continue;
    }
    let bytes: Uint8Array | undefined;
    try {
      const r = await j.scanFile({ path: f.path, size: f.file.size, read: async () => (bytes = await readFile(f.file)) });
      if (bytes && r.status === 'scanned' && hasPictures(f.path, bytes, r.issues.map((x) => x.code))) pictures.push(f.path);
    } catch (e) {
      // a file that vanished or cannot be read is left out; the others go on
      j.files.set(f.path, { path: f.path, status: 'skipped', reason: 'error', detail: message(e), issues: [] });
    }
    bytes = undefined;
    if (i + 1 < files.length && j.scanner.batchReady) {
      if (starting) await flush(i + 1);
      else j.scanner.releaseTexts();
    }
  }
  post({ type: 'progress', phase: 'read', done: files.length, total: files.length });
  await flush(files.length);
  await checkpoint();
  // the check and the save work on the scan that finished last
  job = j;
  scanned = new Map(j.files);
  inputs = new Map(files.map((f) => [f.path, f]));
  return { usedModel: !!loaded, device: loaded?.device, pictures, job: j };
}

/**
 * Where the ZIP goes: a file in the origin's private storage, written piece by piece, so size is not limited by memory.
 * The page names it and holds a Web Lock of that name for as long as the ZIP may be written or downloaded.
 */
async function zipSink(name = `masked-${Date.now()}.zip`): Promise<{ push(chunk: Uint8Array): void; close(): Promise<{ zipFile?: string; zip?: Blob }>; abort(): Promise<void> }> {
  try {
    const root = await navigator.storage.getDirectory();
    await forget(root);
    const handle = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle();
    let at = 0;
    // Small chunks are joined into blocks of
    // 1 MB, as thousands of small writes take longer than masking on several workers
    const BLOCK = 1 << 20;
    let small: Uint8Array[] = [];
    let size = 0;
    const write = (b: Uint8Array) => {
      for (let i = 0; i < b.length;) {
        const n = handle.write(b.subarray(i), { at });
        if (!n) throw new Error('The browser ran out of space writing the ZIP.');
        at += n;
        i += n;
      }
    };
    const flush = () => {
      if (!size) return;
      const block = new Uint8Array(size);
      let o = 0;
      for (const c of small) block.set(c, (o += c.length) - c.length);
      write(block);
      small = [];
      size = 0;
    };
    return {
      push: (chunk) => {
        if (chunk.length >= BLOCK) return flush(), write(chunk);
        small.push(chunk);
        if ((size += chunk.length) >= BLOCK) flush();
      },
      close: async () => (flush(), handle.flush(), handle.close(), { zipFile: name }),
      abort: async () => (handle.close(), await root.removeEntry(name).catch(() => undefined)),
    };
  } catch {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    // the Blob goes to the page as it is: reading it into one buffer would copy the whole ZIP again
    return { push: (c) => {
      if ((bytes += c.length) > 512 * 1024 * 1024) throw new Error('Temporary disk storage is unavailable. Save directly into a folder in Chrome or Edge.');
      chunks.push(c);
    }, close: async () => ({ zip: new Blob(chunks as BlobPart[], { type: 'application/zip' }) }), abort: async () => undefined };
  }
}

/**
 * Deletes masked ZIPs from the private storage: the one named, or, with none named, every one whose lock no tab
 * holds: what a closed tab or a stopped worker left behind. A held one is being written or downloaded.
 */
async function forget(root?: FileSystemDirectoryHandle, name?: string) {
  try {
    const dir = (root ??= await navigator.storage.getDirectory());
    for await (const [n, h] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (!n.startsWith('masked-') || (name && n !== name)) continue;
      const remove = () => dir.removeEntry(n).catch(() => undefined);
      // a ZIP named by the page whose worker was just stopped mid-write: that worker's handle on the file
      // closes a moment later, and until then the file cannot be deleted
      if (name) await retry(() => dir.removeEntry(n), 5, 200);
      // the lock is taken while deleting: a tab cannot start on the ZIP meanwhile
      else if (navigator.locks) await navigator.locks.request(n, { ifAvailable: true }, (lock) => lock && remove());
      // without Web Locks, only one an hour old is surely left behind
      else if (Date.now() - (await (h as FileSystemFileHandle).getFile()).lastModified > 3_600_000) await remove();
    }
  } catch {
    /* no private storage */
  }
}
void forget();

/** Runs f until it succeeds, at most `times` times, waiting longer after each failure; gives up quietly. */
async function retry(f: () => Promise<unknown>, times: number, ms: number): Promise<void> {
  for (let k = 1; ; k++) {
    try {
      return void (await f());
    } catch {
      if (k >= times) return;
      await new Promise((r) => setTimeout(r, ms * k));
    }
  }
}

class Stopped extends Error {
  constructor() {
    super('Stopped');
  }
}
async function write(run: Run, out: FileSystemDirectoryHandle | undefined, zipName: string | undefined, restore: boolean, writers?: number, leaveOut = new Set<string>(), saveFlagged = false, copyRest = false): Promise<FromWorker> {
  // one write at a time: Cancel then Save again waits for the stopped write to end
  const before = writing.done;
  const me: typeof writing = { stopped: false, done: before, run };
  writing = me;
  const check = async () => {
    await run.checkpoint();
    if (me.stopped) throw new Stopped();
  };
  me.done = before.catch(() => undefined).then(() => writeOnce(out, zipName, restore, writers, leaveOut, saveFlagged, copyRest, check));
  return me.done as Promise<FromWorker>;
}

async function writeOnce(out: FileSystemDirectoryHandle | undefined, zipName: string | undefined, restore: boolean, writers: number | undefined, leaveOut: Set<string>, saveFlagged: boolean, copyRest: boolean, check: Checkpoint): Promise<FromWorker> {
  const j = job!;
  await check();
  // A cancelled or failed save must not leak earlier totals, held bytes or skipped
  // statuses into a retry with different review decisions or exclusions.
  j.resetWrite(scanned);
  j.saveFlagged = saveFlagged;
  j.copyUnchanged = copyRest;
  for (const path of leaveOut) {
    const file = scanned.get(path);
    if (file?.status === 'scanned') j.files.set(path, { ...file, status: 'skipped', reason: 'excluded-pictures' });
  }
  const sink = out ? undefined : await zipSink(zipName);
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  const zip = sink && new ZipOutput(sink.push);
  const save = async (r: { path: string; bytes: Uint8Array }, source: string) => {
    if (!out) {
      zip!.add(r.path, r.bytes, inputs.get(source)?.file.lastModified);
      return;
    }
    if (!(await saveTo(out, dirs, r.path, r.bytes))) {
      j.files.set(source, { path: source, status: 'skipped', reason: 'output-name', issues: [] });
    }
  };
  // files the scan could not read are not written, nor those the user kept out; one the scan flagged is masked
  // and checked again, so it is held for Save anyway, or saved when the user chose to save flagged files
  const list = [...inputs.values()].filter((f) => toWrite(j.files.get(f.path)) && !leaveOut.has(f.path));
  let last = 0;
  const progress = (i: number) => {
    if (Date.now() - last > 100) (last = Date.now()), post({ type: 'progress', phase: 'write', done: i, total: list.length, detail: list[i]!.path });
  };
  const entries = j.reg.first.size + j.reg.last.size + j.reg.pairs.size + j.reg.orgs.size + j.reg.literals.size;
  // Each writer builds a full copy of the matching automata. Keep one copy for large registers.
  const k = entries > 25_000 && writers === undefined ? 0 : writerCount(list, writers);
  const stats: WriterStats = { started: k, wrote: 0, retried: 0 };
  try {
    if (k > 0) await writeParallel(j, list, k, save, progress, stats, check);
    else {
      for (let i = 0; i < list.length; i++) {
        await check();
        progress(i);
        const r = await j.writeFile(jobFile(list[i]!));
        if (r) await save(r, list[i]!.path);
      }
    }
    // files the app can't mask, as they are, when the user wants the folder complete: after the masked ones
    if (copyRest) {
      for (const f of inputs.values()) {
        if (leaveOut.has(f.path)) continue;
        await check();
        const r = await j.copyFile(jobFile(f));
        if (r) await save(r, f.path);
      }
    }
    post({ type: 'progress', phase: 'write', done: list.length, total: list.length });
    let result: { zipFile?: string; zip?: Blob } = {};
    // the original dates, which a folder save cannot set: with the original paths, so they belong in the key
    const files = () => restoreFiles([...j.files.values()].flatMap((f) => {
      const input = f.status === 'written' ? inputs.get(f.path) : undefined;
      return input ? [{ path: f.outPath ?? f.path, original: f.path, modified: input.file.lastModified }] : [];
    }));
    // with the files of the earlier batches, when this job continues a key: one key lists every copy
    const allFiles = () => {
      const now = files();
      const have = new Set(now.map((f) => f.path));
      return [...now, ...earlierFiles.filter((f) => !have.has(f.path))].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    };
    const restoreBytes = restore ? writeRestoreFile({ ...j.restoreData(), files: allFiles() }).slice().buffer : undefined;
    // a stop that came while the last file was saved still means nothing is saved
    await check();
    if (zip && sink) {
      zip.end();
      result = await sink.close();
    }
    return { type: 'written', summary: j.summary(), files: [...j.files.values()], ...result, restore: restoreBytes, writers: stats };
  } catch (e) {
    await sink?.abort();
    throw e;
  }
}

/** More write workers than this gain little: each warms up its own copy of the code and word lists. */
const MAX_WRITERS = 4;
/** Results that wait for an earlier, slower file: at most this many per writer, and this many bytes in all. */
const AHEAD_PER_WRITER = 8;
const MAX_WAITING_BYTES = 256 * 1024 * 1024;
/** Input bytes handed out and not yet returned; a larger file goes alone. */
const MAX_SENT_BYTES = 256 * 1024 * 1024;

/**
 * Write workers pay off from 40 files and 10 MB to write (measured: 18 MB in 1,400 files took 6.3 s on
 * one thread, 2.8 s on four writers; 1.6 MB broke even). One writer only adds its start-up time.
 */
function writerCount(todo: InputFile[], forced?: number): number {
  if (typeof Worker === 'undefined') return 0;
  if (forced !== undefined && Number.isFinite(forced)) return Math.max(0, Math.min(Math.floor(forced), 16));
  const bytes = todo.reduce((n, f) => n + f.file.size, 0);
  if (todo.length < 40 || bytes < 10 * 1024 * 1024) return 0;
  const k = Math.min((navigator.hardwareConcurrency || 1) - 1, MAX_WRITERS);
  return k >= 2 ? k : 0;
}

interface Writer {
  worker: Worker;
  /** Files sent and not yet returned: at most two, so a writer never waits for its next file. */
  busy: Set<number>;
  lost: boolean;
}

/**
 * Masks the files on k write workers and saves them in input order, so output paths, the ZIP and the
 * folder come out exactly as on one thread. A file whose writer is lost, or that failed with an
 * unexpected error (a writer can run out of memory where this worker would not), is written here.
 */
async function writeParallel(j: MaskJob, list: InputFile[], k: number, save: (r: { path: string; bytes: Uint8Array }, source: string) => Promise<void>, progress: (i: number) => void, stats: WriterStats, check: Checkpoint) {
  // A writer only needs the marks for the file it has in hand, plus the shared path marks.
  const snapshot = j.writeSnapshot();
  const marks = snapshot.marks;
  snapshot.marks = new Map([['', marks.get('') ?? new Map()]]);
  /** Index → what a writer returned, or 'here': write it on this worker ('retry': after a writer failed on it). */
  const results = new Map<number, FileOutcome | 'here' | 'retry'>();
  let waitingBytes = 0;
  let sentBytes = 0;
  let wake = () => {};
  const changed = () => new Promise<void>((resolve) => (wake = resolve));

  const writers: Writer[] = [];
  const returned = (w: Writer, id: number) => {
    w.busy.delete(id);
    sentBytes -= list[id]!.file.size;
  };
  const lose = (w: Writer) => {
    if (w.lost) return;
    w.lost = true;
    w.worker.terminate();
    for (const id of w.busy) (returned(w, id), results.set(id, 'retry'));
    wake();
  };
  for (let i = 0; i < k; i++) {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./writer.ts', import.meta.url), { type: 'module', name: `writer ${i + 1}` });
    } catch {
      break; // no workers inside workers here: the job worker writes alone
    }
    const w: Writer = { worker, busy: new Set(), lost: false };
    worker.onmessage = (e: MessageEvent<FromWriter>) => {
      const m = e.data;
      if (m.type === 'failed') return lose(w);
      if (w.lost) return;
      returned(w, m.id);
      const r = m.outcome.result;
      if (r.status === 'skipped' && r.reason === 'error') results.set(m.id, 'retry');
      else {
        results.set(m.id, m.outcome);
        waitingBytes += m.outcome.bytes?.length ?? 0;
      }
      wake();
    };
    worker.onerror = (e) => {
      e.preventDefault();
      lose(w);
    };
    worker.onmessageerror = () => lose(w);
    worker.postMessage({ type: 'init', lexicon: lexiconFiles!, snapshot } satisfies ToWriter);
    writers.push(w);
  }

  let next = 0; // the next file to hand out
  let done = 0; // the next file to save
  const dispatch = () => {
    for (const w of writers) {
      while (!w.lost && w.busy.size < 2 && next < list.length && next < done + AHEAD_PER_WRITER * k && waitingBytes < MAX_WAITING_BYTES) {
        const f = list[next]!;
        if (sentBytes > 0 && sentBytes + f.file.size > MAX_SENT_BYTES) return;
        w.busy.add(next);
        sentBytes += f.file.size;
        w.worker.postMessage({ type: 'file', id: next, path: f.path, file: f.file, marks: marks.get(f.path) } satisfies ToWriter);
        next++;
      }
    }
    // every writer lost: the rest is written here
    if (writers.every((w) => w.lost)) while (next < list.length) results.set(next++, 'here');
  };

  try {
    while (done < list.length) {
      await check();
      dispatch();
      const r = results.get(done);
      if (r === undefined) {
        await changed();
        continue;
      }
      results.delete(done);
      progress(done);
      let w: { path: string; bytes: Uint8Array } | null;
      if (r === 'here' || r === 'retry') {
        if (r === 'retry') stats.retried++;
        w = await j.writeFile(jobFile(list[done]!));
      } else {
        waitingBytes -= r.bytes?.length ?? 0;
        w = j.record(r);
        if (w) stats.wrote++;
      }
      if (w) await save(w, list[done]!.path);
      done++;
    }
  } finally {
    for (const w of writers) w.worker.terminate();
  }
}

/** Writes one file below root. dirs keeps each folder opened so far, by its path: a folder of many files is opened once. */
async function saveTo(root: FileSystemDirectoryHandle, dirs: Map<string, Promise<FileSystemDirectoryHandle>>, path: string, bytes: Uint8Array) {
  const parts = path.split('/');
  let dir = Promise.resolve(root);
  let at = '';
  for (const p of parts.slice(0, -1)) {
    at += `${p}/`;
    const parent = dir;
    let next = dirs.get(at);
    if (!next) dirs.set(at, (next = parent.then((d) => d.getDirectoryHandle(p, { create: true }))));
    dir = next;
  }
  // Some destinations reject individual names or paths even after sanitization.
  // Access errors and actual write failures still stop the entire save.
  let file: FileSystemFileHandle;
  try {
    file = await (await dir).getFileHandle(parts[parts.length - 1]!, { create: true });
  } catch (e) {
    if (e instanceof TypeError || (e instanceof DOMException && ['TypeMismatchError', 'InvalidModificationError'].includes(e.name))) return false;
    throw e;
  }
  const w = await file.createWritable();
  try {
    await w.write(bytes as unknown as BufferSource);
    await w.close();
    return true;
  } catch (e) {
    // a write that is not closed leaves its temporary file behind: abort removes it
    await w.abort().catch(() => undefined);
    throw e;
  }
}

/** Puts real names back: from a key file, or from this tab's job. */
async function restorer(k?: KeyInput): Promise<Restorer> {
  if (k) return new Restorer(readKey(k).entries);
  if (!job) throw new Error('Choose the key file first.');
  return new Restorer(job.restoreData().entries);
}

/**
 * A name typed in the check. Ordinary words ("the", "Termin", "Aufträgen") and one or two letters are not taken:
 * they would change text everywhere. Otherwise it is masked wherever it occurs, in any case, as counted here
 * (MaskJob.addName), and the answer says how often it occurs in the text the scan kept (in a large folder that is
 * only part of it: partial). A name that is also a word (Koch) is taken: the user typed it.
 */
function add(text: string): Added {
  const t = text.trim();
  const one = !/\s/.test(t);
  if (t.length <= 2) return { text: t, count: 0, refused: 'short' };
  if (one && lexicon!.isOrdinary(t) && !lexicon!.isLexiconName(t)) return { text: t, count: 0, refused: 'word' };
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'giu');
  let count = 0;
  for (const s of job!.scanner.texts) count += (s.text.match(re)?.length ?? 0) * (s.repeats ?? 1);
  for (const p of inputs.keys()) count += p.match(re)?.length ?? 0;
  job!.addName(t);
  return { text: t, count, partial: job!.scanner.partial };
}

// Surface what would otherwise fail silently inside the worker.
self.addEventListener('securitypolicyviolation', (ev) => {
  const e = ev as SecurityPolicyViolationEvent;
  post({ type: 'error', message: `Blocked by the page's security policy: ${e.blockedURI} (${e.violatedDirective})` });
});
self.addEventListener('unhandledrejection', (e) => post({ type: 'error', message: message((e as PromiseRejectionEvent).reason) }));

async function handle(m: ToWorker): Promise<{ reply: FromWorker; transfer?: Transferable[] }> {
  const entries = (): FromWorker => ({ type: 'entries', entries: job!.entries(Infinity), overview: job!.overview() });
  switch (m.type) {
    case 'probe':
      return { reply: await probe() };
    case 'model': {
      const l = await loadModel(m.device);
      return { reply: { type: 'model', device: l.device } };
    }
    case 'scan': {
      const { job: j, ...r } = await scan(runs.get(m.id!)!.checkpoint, m.files, m.options, m.device, m.previous);
      const files = [...j.files.values()];
      return { reply: { type: 'scanned', summary: j.summary(), skipped: files.filter((f) => f.status === 'skipped'),
        blanked: files.filter((f) => f.status === 'scanned' && f.issues.some((i) => i.code === 'image-blanked')).length,
        warnings: files.filter((f) => f.status === 'scanned' && f.issues.some((i) => i.level === 'warn')), overview: j.overview(), ...r } };
    }
    case 'decide':
      job!.answer(m.key, m.decision);
      return { reply: entries() };
    case 'add':
      // added first: entries and overview then include the new names
      return { reply: { type: 'added', added: m.texts.map(add), entries: job!.entries(Infinity), overview: job!.overview() } };
    case 'entries':
      return { reply: entries() };
    case 'preview': {
      const f = inputs.get(m.path);
      if (!f || !job) throw new Error('This file is not in the scan.');
      return { reply: { type: 'preview', path: m.path, ...(await job.preview(jobFile(f))) } };
    }
    case 'write': {
      const reply = await write(runs.get(m.id!)!, m.out, m.zip, m.restore, m.writers, new Set(m.leaveOut), !!m.saveFlagged, !!m.copyRest);
      return { reply, transfer: reply.type === 'written' && reply.restore ? [reply.restore] : [] };
    }
    case 'pause':
    case 'resume':
      runs.get(m.run)?.[m.type]();
      return { reply: { type: 'done' } };
    case 'stop':
      writing.stopped = true;
      writing.run?.resume();
      return { reply: { type: 'done' } };
    case 'forget':
      await forget(undefined, m.name);
      return { reply: { type: 'done' } };
    case 'held': {
      if (m.path === undefined) {
        // every file kept: one ZIP, each at the path it would have in the copy
        if (!job?.held.size) throw new Error('These files are no longer kept. Save the copy again.');
        const chunks: Uint8Array[] = [];
        const zip = new ZipOutput((c) => void chunks.push(c));
        for (const [path, bytes] of job.held) zip.add(job.savedPath(path), bytes, inputs.get(path)?.file.lastModified);
        zip.end();
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        chunks.reduce((at, c) => (bytes.set(c, at), at + c.length), 0);
        return { reply: { type: 'held', name: `flagged-${new Date().toLocaleDateString('sv')}.zip`, bytes: bytes.buffer }, transfer: [bytes.buffer] };
      }
      const held = job?.held.get(m.path);
      if (!held) throw new Error('This file is no longer kept. Save the copy again.');
      const bytes = held.slice().buffer;
      return { reply: { type: 'held', name: job!.savedPath(m.path).split('/').pop()!, bytes }, transfer: [bytes] };
    }
    case 'key':
      try {
        return { reply: { type: 'key', state: 'ok', created: readKey(m.key).created } };
      } catch {
        return { reply: { type: 'key', state: 'invalid' } };
      }
    case 'unmask':
      return { reply: { type: 'unmasked', edits: (await restorer(m.key)).edits(m.text) } };
    case 'unmask-file': {
      await setup();
      const r = await restorer(m.key);
      let count = 0;
      const out = await registry!.process(m.file.name, new Uint8Array(await m.file.arrayBuffer()), 'write', (seg) => {
        const e = r.edits(seg.text);
        count += e.length;
        return e.length ? e : undefined;
      });
      if (!out.output) throw new Error(`${m.file.name}: the app cannot read this type of file.`);
      const bytes = out.output.slice().buffer;
      return { reply: { type: 'unmasked-file', name: m.file.name, bytes, count }, transfer: [bytes] };
    }
  }
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  const working = m.type === 'scan' || m.type === 'write';
  if (working) runs.set(m.id!, new Run(m.id!));
  try {
    const { reply, transfer } = await handle(m);
    post({ ...reply, id: m.id }, transfer);
  } catch (err) {
    post({ type: 'error', id: m.id, message: message(err) });
  } finally {
    if (working) runs.delete(m.id!);
  }
};
