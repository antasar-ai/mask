// A write worker: the job worker starts several for a large folder. Each loads the word lists and the
// format handlers once, rebuilds the job from its write snapshot, then masks the files it is sent, one
// after the other, and returns the bytes. Output paths, the ZIP and the folder stay with the job worker.

import { HandlerRegistry, Lexicon, MaskJob, parseLexiconFiles, type FileOutcome } from '@antasar/mask-core';
import { loadHandlers } from './handlers.ts';
import type { FromWriter, ToWriter } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;
const post = (m: FromWriter, transfer: Transferable[] = []) => self.postMessage(m, transfer);

let job: Promise<MaskJob> | undefined;
/** Files are masked one at a time; the next one is read while the current one is masked. */
let queue: Promise<void> = Promise.resolve();

async function start(m: Extract<ToWriter, { type: 'init' }>): Promise<MaskJob> {
  const j = MaskJob.fromSnapshot(new Lexicon(parseLexiconFiles(m.lexicon)), new HandlerRegistry(await loadHandlers()), m.snapshot);
  j.getMasker();
  return j;
}

/** The bytes as a buffer of their own, so they move to the job worker without a copy. */
function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const whole = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  return whole ? (bytes as Uint8Array<ArrayBuffer>) : bytes.slice();
}

function fail(e: unknown) {
  post({ type: 'failed', message: e instanceof Error ? e.message : String(e) });
}

self.addEventListener('unhandledrejection', (e) => fail((e as PromiseRejectionEvent).reason));

self.onmessage = (e: MessageEvent<ToWriter>) => {
  const m = e.data;
  if (m.type === 'init') {
    job = start(m);
    job.catch(fail);
    return;
  }
  const read = m.file.arrayBuffer();
  read.catch(() => undefined); // reported when its turn comes
  queue = queue.then(async () => {
    try {
      const j = await job!;
      const outcome: FileOutcome = await j.rewriteFile({ path: m.path, size: m.file.size, read: async () => new Uint8Array(await read) });
      const bytes = outcome.bytes && own(outcome.bytes);
      post({ type: 'done', id: m.id, outcome: { ...outcome, bytes } }, bytes ? [bytes.buffer] : []);
    } catch (err) {
      fail(err);
    }
  });
};
