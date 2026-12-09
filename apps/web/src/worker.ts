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
  utf8,
  fromUtf8,
  writeRestoreFile,
  type JobFile,
  type JobOptions,
  type LexiconFiles,
  type NerModel,
} from '@antasar/mask-core';
import { Zip, ZipPassThrough } from 'fflate';
import { loadHandlers } from './handlers.ts';
import type { Device, FromWorker, InputFile, ToWorker } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;
const post = (m: FromWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);

let lexicon: Lexicon | undefined;
let registry: HandlerRegistry | undefined;
let model: NerModel | undefined;
let modelTried = false;
let job: MaskJob | undefined;
let inputs: InputFile[] = [];

let threads: number | undefined;

async function setup(useModel: boolean, device: Device = 'auto') {
  if (!lexicon) {
    post({ type: 'progress', phase: 'data', done: 0, total: LEXICON_FILES.length });
    const texts = await Promise.all(LEXICON_FILES.map((f) => fetch(`${import.meta.env.BASE_URL}data/${f}`).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${f}: ${r.status}`))))));
    lexicon = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f, i) => [f, texts[i]!])) as LexiconFiles));
    registry = new HandlerRegistry(await loadHandlers());
  }
  if (useModel && !modelTried) {
    modelTried = true;
    model = await loadModel(device);
  }
}

async function loadModel(device: Device): Promise<NerModel | undefined> {
  const { PrivacyFilter } = await import('@antasar/mask-model');
  const files = new Map<string, { loaded: number; total: number }>();
  const onLoad = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
    if (p.status !== 'progress' || !p.file) return;
    files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    post({ type: 'progress', phase: 'model', done: loaded, total });
    if (total && loaded >= total) post({ type: 'progress', phase: 'prepare', done: 0, total: 1 });
  };
  const base = `${import.meta.env.BASE_URL}`;
  const wasmPaths = { mjs: `${base}ort/ort-wasm-simd-threaded.asyncify.mjs`, wasm: `${base}ort/ort-wasm-simd-threaded.asyncify.wasm` };
  // One runtime thread: with more, a failed start hangs inside a helper thread instead of reporting.
  const common = { localModelPath: `${base}models/`, wasmPaths, onLoad, numThreads: threads ?? 1 };
  const gpu =
    device !== 'wasm' && 'gpu' in navigator && (await (navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }).gpu.requestAdapter().catch(() => null));
  // The browser's processor runtime lacks two of the model's operators (GatherBlockQuantized, QMoE),
  // so the model needs a graphics card. Without one the job runs on word lists and patterns.
  if (!gpu) {
    post({ type: 'model', device: 'none', dtype: '' });
    return undefined;
  }
  const m = await PrivacyFilter.load({ ...common, device: 'webgpu', dtype: 'q4f16' });
  post({ type: 'model', device: m.device, dtype: m.dtype });
  return m;
}

const jobFile = (f: InputFile): JobFile => ({ path: f.path, size: f.file.size, read: async () => new Uint8Array(await f.file.arrayBuffer()) });

async function scan(files: InputFile[], options: Partial<JobOptions>, useModel: boolean, device?: Device) {
  await setup(useModel, device);
  inputs = files;
  job = new MaskJob(lexicon!, registry!, options);
  for (let i = 0; i < files.length; i++) {
    post({ type: 'progress', phase: 'read', done: i, total: files.length, detail: files[i]!.path });
    await job.scanFile(jobFile(files[i]!));
  }
  post({ type: 'progress', phase: 'read', done: files.length, total: files.length });
  await job.classify(model, (done, total) => post({ type: 'progress', phase: 'detect', done, total }));
  post({ type: 'scanned', summary: job.summary(), questions: job.questions(), skipped: [...job.files.values()].filter((f) => f.status === 'skipped'), examples: examples() });
}

/** A few lines from the files with their masked version, for the review screen. */
function examples(): { before: string; after: string }[] {
  const m = job!.getMasker();
  const out: { before: string; after: string }[] = [];
  for (const t of job!.scanner.texts) {
    for (const line of t.text.split('\n')) {
      if (line.length < 20 || line.length > 160) continue;
      const after = m.maskText(line);
      if (after !== line) out.push({ before: line, after });
      if (out.length >= 4) return out;
    }
  }
  return out;
}

/** Where the ZIP goes: a file in the origin's private storage, written piece by piece, so size is not limited by memory. */
interface ZipSink {
  push(chunk: Uint8Array): void;
  close(): Promise<{ zipFile?: string; zip?: ArrayBuffer }>;
}

async function zipSink(): Promise<ZipSink> {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
      if (name.startsWith('masked-')) await root.removeEntry(name).catch(() => undefined);
    }
    const name = `masked-${Date.now()}.zip`;
    const handle = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle();
    let at = 0;
    return {
      push(chunk) {
        at += handle.write(chunk, { at });
      },
      async close() {
        handle.flush();
        handle.close();
        return { zipFile: name };
      },
    };
  } catch {
    const chunks: Uint8Array[] = [];
    return {
      push: (c) => void chunks.push(c),
      close: async () => ({ zip: await new Blob(chunks as BlobPart[]).arrayBuffer() }),
    };
  }
}

async function write(out?: FileSystemDirectoryHandle) {
  const j = job!;
  let zip: Zip | undefined;
  const sink = out ? undefined : await zipSink();
  let zipError: unknown;
  if (sink) zip = new Zip((err, data) => (err ? (zipError = err) : sink.push(data)));
  for (let i = 0; i < inputs.length; i++) {
    post({ type: 'progress', phase: 'write', done: i, total: inputs.length, detail: inputs[i]!.path });
    const r = await j.writeFile(jobFile(inputs[i]!));
    if (!r) continue;
    if (out) await saveTo(out, r.path, r.bytes);
    else {
      const entry = new ZipPassThrough(r.path);
      zip!.add(entry);
      entry.push(r.bytes, true);
    }
  }
  post({ type: 'progress', phase: 'write', done: inputs.length, total: inputs.length });
  let result: { zipFile?: string; zip?: ArrayBuffer } = {};
  if (zip && sink) {
    zip.end();
    if (zipError) throw zipError;
    result = await sink.close();
  }
  post({ type: 'written', summary: j.summary(), files: [...j.files.values()], ...result }, result.zip ? [result.zip] : []);
}

async function saveTo(root: FileSystemDirectoryHandle, path: string, bytes: Uint8Array) {
  const parts = path.split('/');
  let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  const fh = await dir.getFileHandle(parts[parts.length - 1]!, { create: true });
  const w = await fh.createWritable();
  await w.write(bytes as unknown as BufferSource);
  await w.close();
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
    if ((m.type === 'scan' || m.type === 'paste') && m.threads) threads = m.threads;
    if (m.type === 'scan') await scan(m.files, m.options, m.useModel, m.device);
    else if (m.type === 'answer') job?.answer(m.key, m.decision);
    else if (m.type === 'write') {
      job!.skipQuestions();
      await write(m.out);
    } else if (m.type === 'restore-file') {
      const bytes = await writeRestoreFile(job!.restoreData(), m.password || undefined);
      const buf = bytes.slice().buffer;
      post({ type: 'restore', bytes: buf }, [buf]);
    } else if (m.type === 'paste') {
      const file = new File([m.text], 'pasted.txt', { type: 'text/plain' });
      await scan([{ path: 'pasted.txt', file }], m.options, m.useModel, m.device);
      job!.skipQuestions();
      const r = await job!.writeFile(jobFile({ path: 'pasted.txt', file }));
      post({ type: 'pasted', text: r ? fromUtf8(r.bytes) : '', summary: job!.summary() });
    } else if (m.type === 'unmask') {
      const data = await readRestoreFile(new Uint8Array(m.restore), m.password || undefined);
      const r = new Restorer(data.entries).restore(m.text);
      post({ type: 'unmasked', text: r.text, count: r.count });
    }
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};

void utf8;
