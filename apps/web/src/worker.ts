// All the work happens here, off the page: reading files, the model, masking and writing.
// Nothing leaves the browser; the only requests go to this site for the model and word lists.

import {
  HandlerRegistry,
  LEXICON_FILES,
  Lexicon,
  MaskJob,
  parseLexiconFiles,
  readRestoreFile,
  Restorer,
  writeRestoreFile,
  type FileOutcome,
  type JobFile,
  type JobOptions,
  type LexiconFiles,
  type NerModel,
} from '@antasar/mask-core';
import { Zip, ZipPassThrough } from 'fflate';
import { loadHandlers } from './handlers.ts';
import type { FromWorker, FromWriter, InputFile, RestoreInput, ToWorker, ToWriter, WriterStats } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;
const post = (m: FromWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);

const BASE = import.meta.env.BASE_URL;
const MODEL_DIR = `${BASE}models/openai/privacy-filter/`;
const MODEL_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_q4f16.onnx', 'onnx/model_q4f16.onnx_data'];

let lexicon: Lexicon | undefined;
/** The word lists as fetched, for the write workers. */
let lexiconFiles: LexiconFiles | undefined;
let registry: HandlerRegistry | undefined;
let model: Promise<NerModel | undefined> | undefined;
let job: MaskJob | undefined;
let inputs = new Map<string, InputFile>();

async function setup() {
  if (lexicon) return;
  post({ type: 'progress', phase: 'data', done: 0, total: 1 });
  const texts = await Promise.all(LEXICON_FILES.map((f) => fetch(`${BASE}data/${f}`).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${f}: ${r.status}`))))));
  lexiconFiles = Object.fromEntries(LEXICON_FILES.map((f, i) => [f, texts[i]!])) as LexiconFiles;
  lexicon = new Lexicon(parseLexiconFiles(lexiconFiles));
  registry = new HandlerRegistry(await loadHandlers());
}

async function gpuAdapter(): Promise<boolean> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  return !!(gpu && (await gpu.requestAdapter().catch(() => null)));
}

/** Whether the model is in the browser's cache already, and how much a download would be. */
async function probe() {
  const gpu = await gpuAdapter();
  let cached = false;
  try {
    const cache = await caches.open('transformers-cache');
    cached = !!(await cache.match(`${MODEL_DIR}onnx/model_q4f16.onnx_data`));
  } catch {
    /* no Cache API: the model downloads each time */
  }
  let modelBytes = 0;
  if (gpu && !cached) {
    const sizes = await Promise.all(MODEL_FILES.map((f) => fetch(MODEL_DIR + f, { method: 'HEAD' }).then((r) => Number(r.headers.get('content-length')) || 0, () => 0)));
    modelBytes = sizes.reduce((a, b) => a + b, 0);
  }
  post({ type: 'probe', gpu, cached, modelBytes });
}

/** Loads the model once. The browser's processor runtime lacks two of its operators (GatherBlockQuantized,
 * QMoE), so it needs a graphics card; without one the job runs on word lists and patterns. */
function loadModel(): Promise<NerModel | undefined> {
  model ??= (async () => {
    if (!(await gpuAdapter())) {
      post({ type: 'model', device: 'none' });
      return undefined;
    }
    const { PrivacyFilter } = await import('@antasar/mask-model');
    const files = new Map<string, { loaded: number; total: number }>();
    const onLoad = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== 'progress' || !p.file) return;
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
      let loaded = 0;
      let total = 0;
      for (const f of files.values()) (loaded += f.loaded), (total += f.total);
      post({ type: 'progress', phase: 'model', done: loaded, total });
      if (total && loaded >= total) post({ type: 'progress', phase: 'prepare', done: 0, total: 1 });
    };
    const wasmPaths = { mjs: `${BASE}ort/ort-wasm-simd-threaded.asyncify.mjs`, wasm: `${BASE}ort/ort-wasm-simd-threaded.asyncify.wasm` };
    // One runtime thread: with more, a failed start hangs inside a helper thread instead of reporting.
    const m = await PrivacyFilter.load({ localModelPath: `${BASE}models/`, wasmPaths, onLoad, numThreads: 1, device: 'webgpu', dtype: 'q4f16' });
    post({ type: 'model', device: m.device });
    return m;
  })().catch((e) => {
    model = undefined;
    throw e;
  });
  return model;
}

const jobFile = (f: InputFile): JobFile => ({ path: f.path, size: f.file.size, read: async () => new Uint8Array(await f.file.arrayBuffer()) });

/** An earlier job's restore file: its substitutes and seed, so the same people get the same names again. */
async function previousJob(r?: RestoreInput) {
  if (!r) return {};
  const data = await readRestoreFile(new Uint8Array(r.bytes), r.password || undefined);
  return { previous: data.entries, previousSeed: data.seed };
}

async function scan(files: InputFile[], options: Partial<JobOptions>, previous?: RestoreInput) {
  await setup();
  // the model starts on the graphics card while the files are read
  const starting = options.detection === 'basic' ? Promise.resolve(undefined) : loadModel();
  starting.catch(() => undefined);
  inputs = new Map(files.map((f) => [f.path, f]));
  job = new MaskJob(lexicon!, registry!, { ...options, ...(await previousJob(previous)) });
  let last = 0;
  for (let i = 0; i < files.length; i++) {
    if (Date.now() - last > 100) (last = Date.now()), post({ type: 'progress', phase: 'read', done: i, total: files.length, detail: files[i]!.path });
    await job.scanFile(jobFile(files[i]!));
  }
  post({ type: 'progress', phase: 'read', done: files.length, total: files.length });
  const ner = await starting;
  await job.classify(ner, (done, total) => post({ type: 'progress', phase: 'detect', done, total }));
  return !!ner;
}

/** Where the ZIP goes: a file in the origin's private storage, written piece by piece, so size is not limited by memory. */
async function zipSink(): Promise<{ push(chunk: Uint8Array): void; close(): Promise<{ zipFile?: string; zip?: ArrayBuffer }> }> {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
      if (name.startsWith('masked-')) await root.removeEntry(name).catch(() => undefined);
    }
    const name = `masked-${Date.now()}.zip`;
    const handle = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle();
    let at = 0;
    // each file gives three chunks (header, data, descriptor): small ones are joined into blocks of
    // 1 MB, as thousands of small writes take longer than masking on several workers
    const BLOCK = 1 << 20;
    let small: Uint8Array[] = [];
    let size = 0;
    const write = (b: Uint8Array) => void (at += handle.write(b, { at }));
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
    };
  } catch {
    const chunks: Uint8Array[] = [];
    return { push: (c) => void chunks.push(c), close: async () => ({ zip: await new Blob(chunks as BlobPart[]).arrayBuffer() }) };
  }
}

async function write(out: FileSystemDirectoryHandle | undefined, restore: boolean, password?: string, writers?: number) {
  const j = job!;
  j.skipQuestions();
  const sink = out ? undefined : await zipSink();
  let zipError: unknown;
  const zip = sink && new Zip((err, data) => (err ? (zipError = err) : sink.push(data)));
  const save = async (r: { path: string; bytes: Uint8Array }) => {
    if (out) return saveTo(out, r.path, r.bytes);
    const entry = new ZipPassThrough(r.path);
    zip!.add(entry);
    entry.push(r.bytes, true);
  };
  const list = [...inputs.values()];
  let last = 0;
  const progress = (i: number) => {
    if (Date.now() - last > 100) (last = Date.now()), post({ type: 'progress', phase: 'write', done: i, total: list.length, detail: list[i]!.path });
  };
  const k = writerCount(j, list, writers);
  const stats: WriterStats = { started: k, wrote: 0, retried: 0 };
  if (k > 0) await writeParallel(j, list, k, save, progress, stats);
  else {
    for (let i = 0; i < list.length; i++) {
      progress(i);
      const r = await j.writeFile(jobFile(list[i]!));
      if (r) await save(r);
    }
  }
  post({ type: 'progress', phase: 'write', done: list.length, total: list.length });
  let result: { zipFile?: string; zip?: ArrayBuffer } = {};
  if (zip && sink) {
    zip.end();
    if (zipError) throw zipError;
    result = await sink.close();
  }
  const restoreBytes = restore ? (await writeRestoreFile(j.restoreData(), password || undefined)).slice().buffer : undefined;
  post({ type: 'written', summary: j.summary(), files: [...j.files.values()].map((f) => ({ ...f, outPath: f.outPath ?? j.outPath(f.path) })), ...result, restore: restoreBytes, writers: stats }, [result.zip, restoreBytes].filter((b): b is ArrayBuffer => !!b));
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
function writerCount(j: MaskJob, list: InputFile[], forced?: number): number {
  if (typeof Worker === 'undefined') return 0;
  if (forced !== undefined && Number.isFinite(forced)) return Math.max(0, Math.min(Math.floor(forced), 16));
  const todo = list.filter((f) => j.files.get(f.path)?.status !== 'skipped');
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
async function writeParallel(j: MaskJob, list: InputFile[], k: number, save: (r: { path: string; bytes: Uint8Array }) => Promise<void>, progress: (i: number) => void, stats: WriterStats) {
  const snapshot = j.writeSnapshot();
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
        if (j.files.get(f.path)?.status === 'skipped') {
          results.set(next++, 'here');
          continue;
        }
        if (sentBytes > 0 && sentBytes + f.file.size > MAX_SENT_BYTES) return;
        w.busy.add(next);
        sentBytes += f.file.size;
        w.worker.postMessage({ type: 'file', id: next, path: f.path, file: f.file } satisfies ToWriter);
        next++;
      }
    }
    // every writer lost: the rest is written here
    if (writers.every((w) => w.lost)) while (next < list.length) results.set(next++, 'here');
  };

  try {
    while (done < list.length) {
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
      if (w) await save(w);
      done++;
    }
  } finally {
    for (const w of writers) w.worker.terminate();
  }
}

async function saveTo(root: FileSystemDirectoryHandle, path: string, bytes: Uint8Array) {
  const parts = path.split('/');
  let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  const w = await (await dir.getFileHandle(parts[parts.length - 1]!, { create: true })).createWritable();
  await w.write(bytes as unknown as BufferSource);
  await w.close();
}

/** Puts real names back: from a restore file, or from this session's job. */
async function restorer(r?: RestoreInput): Promise<Restorer> {
  if (r) return new Restorer((await readRestoreFile(new Uint8Array(r.bytes), r.password || undefined)).entries);
  if (!job) throw new Error('Choose the restore file first.');
  return new Restorer(job.restoreData().entries);
}

// Surface what would otherwise fail silently inside the worker.
self.addEventListener('securitypolicyviolation', (ev) => {
  const e = ev as SecurityPolicyViolationEvent;
  post({ type: 'error', message: `Blocked by the page's security policy: ${e.blockedURI} (${e.violatedDirective})` });
});
self.addEventListener('unhandledrejection', (e) => post({ type: 'error', message: String((e as PromiseRejectionEvent).reason) }));
self.addEventListener('error', (e) => post({ type: 'error', message: (e as ErrorEvent).message }));

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    if (m.type === 'probe') await probe();
    else if (m.type === 'model') await loadModel();
    else if (m.type === 'scan') {
      const usedModel = await scan(m.files, m.options, m.previous);
      post({ type: 'scanned', summary: job!.summary(), questions: job!.questions(), skipped: [...job!.files.values()].filter((f) => f.status === 'skipped'), overview: job!.overview(), usedModel });
    }
    else if (m.type === 'decide') {
      job!.answer(m.key, m.decision);
      post({ type: 'entries', entries: job!.entries(), overview: job!.overview() });
    } else if (m.type === 'add') {
      job!.addName(m.text);
      post({ type: 'entries', entries: job!.entries(), overview: job!.overview() });
    } else if (m.type === 'entries') post({ type: 'entries', entries: job!.entries(), overview: job!.overview() });
    else if (m.type === 'preview') {
      const f = inputs.get(m.path);
      if (f) post({ type: 'preview', path: m.path, ...(await job!.preview(jobFile(f))) });
    } else if (m.type === 'write') await write(m.out, m.restore, m.restorePassword, m.writers);
    else if (m.type === 'paste') {
      const file = new File([m.text], 'pasted.txt', { type: 'text/plain' });
      await scan([{ path: 'pasted.txt', file }], m.options);
      job!.skipQuestions();
      const edits = job!.getMasker().edits(m.text);
      post({ type: 'pasted', text: m.text, edits, summary: job!.summary() });
    } else if (m.type === 'unmask') {
      post({ type: 'unmasked', text: m.text, edits: (await restorer(m.restore)).edits(m.text) });
    } else if (m.type === 'unmask-file') {
      await setup();
      const r = await restorer(m.restore);
      let count = 0;
      const out = await registry!.process(m.file.name, new Uint8Array(await m.file.arrayBuffer()), 'write', (seg) => {
        const e = r.edits(seg.text);
        count += e.length;
        return e.length ? e : undefined;
      });
      if (!out.output) throw new Error(`${m.file.name}: this format cannot be read.`);
      const buf = out.output.slice().buffer;
      post({ type: 'unmasked-file', name: m.file.name, bytes: buf, count }, [buf]);
    }
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
