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
  type JobFile,
  type JobOptions,
  type LexiconFiles,
  type NerModel,
} from '@antasar/mask-core';
import { Zip, ZipPassThrough } from 'fflate';
import { loadHandlers } from './handlers.ts';
import type { FromWorker, InputFile, RestoreInput, ToWorker } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;
const post = (m: FromWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);

const BASE = import.meta.env.BASE_URL;
const MODEL_DIR = `${BASE}models/openai/privacy-filter/`;
const MODEL_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_q4f16.onnx', 'onnx/model_q4f16.onnx_data'];

let lexicon: Lexicon | undefined;
let registry: HandlerRegistry | undefined;
let model: Promise<NerModel | undefined> | undefined;
let job: MaskJob | undefined;
let inputs = new Map<string, InputFile>();

async function setup() {
  if (lexicon) return;
  post({ type: 'progress', phase: 'data', done: 0, total: 1 });
  const texts = await Promise.all(LEXICON_FILES.map((f) => fetch(`${BASE}data/${f}`).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${f}: ${r.status}`))))));
  lexicon = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f, i) => [f, texts[i]!])) as LexiconFiles));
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
    return {
      push: (chunk) => void (at += handle.write(chunk, { at })),
      close: async () => (handle.flush(), handle.close(), { zipFile: name }),
    };
  } catch {
    const chunks: Uint8Array[] = [];
    return { push: (c) => void chunks.push(c), close: async () => ({ zip: await new Blob(chunks as BlobPart[]).arrayBuffer() }) };
  }
}

async function write(out: FileSystemDirectoryHandle | undefined, restore: boolean, password?: string) {
  const j = job!;
  j.skipQuestions();
  const sink = out ? undefined : await zipSink();
  let zipError: unknown;
  const zip = sink && new Zip((err, data) => (err ? (zipError = err) : sink.push(data)));
  const list = [...inputs.values()];
  let last = 0;
  for (let i = 0; i < list.length; i++) {
    if (Date.now() - last > 100) (last = Date.now()), post({ type: 'progress', phase: 'write', done: i, total: list.length, detail: list[i]!.path });
    const r = await j.writeFile(jobFile(list[i]!));
    if (!r) continue;
    if (out) await saveTo(out, r.path, r.bytes);
    else {
      const entry = new ZipPassThrough(r.path);
      zip!.add(entry);
      entry.push(r.bytes, true);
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
  post({ type: 'written', summary: j.summary(), files: [...j.files.values()].map((f) => ({ ...f, outPath: f.outPath ?? j.outPath(f.path) })), ...result, restore: restoreBytes }, [result.zip, restoreBytes].filter((b): b is ArrayBuffer => !!b));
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
    } else if (m.type === 'write') await write(m.out, m.restore, m.restorePassword);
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
