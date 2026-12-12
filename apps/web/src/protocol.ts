// Messages between the page and the worker that does all reading, detecting and writing. A request may
// carry an id; the answer to it carries the same id (see call() in App.tsx). Progress has no id.

import type { Edit, Entry, FileOutcome, FileResult, JobOptions, LexiconFiles, MaskJob, PreviewSegment, Question, WriteSnapshot } from '@antasar/mask-core';

export interface InputFile {
  path: string;
  file: File;
}

export type Summary = ReturnType<MaskJob['summary']>;
export type Overview = ReturnType<MaskJob['overview']>;

/** A key file (the restore file) and its password: from an earlier run, or for putting names back. */
export interface KeyInput {
  bytes: ArrayBuffer;
  password?: string;
}

/** What a key file is: ok (with the day it was made), locked without its password, the wrong password, or not a key file. */
export type KeyState = { state: 'ok'; created: string } | { state: 'locked' | 'wrong' | 'invalid' };

/** Where the AI model runs: the graphics card (fp16, about ten times faster) or the processor (int8). */
export type Device = 'gpu' | 'cpu';

/** One way to run the model: its download, whether the browser has it already, whether this site has it. */
export type ModelFiles = { bytes: number; cached: boolean; missing: boolean };

/** The system check, before anything is downloaded: both ways to run the model, whether the graphics card can
 * (its maker's name when the browser gives it, why not otherwise), and the space left for this site, when known. */
export type Probe = { cpu: ModelFiles; gpu: ModelFiles; graphics: { ok: boolean; name?: string; why?: string }; free?: number };

/** Whether a scan used the model, and where; when it could not load or run, why; when the graphics card failed and
 * the processor took over, why the card failed. */
export type ModelUse = { usedModel: boolean; modelError?: string; device?: Device; gpuError?: string };

export type ToWorker = { id?: number } & (
  | { type: 'probe' }
  /** Downloads and starts the AI model ahead of a scan; the scan then finds it ready. */
  | { type: 'model'; device: Device }
  | { type: 'scan'; files: InputFile[]; options: Partial<JobOptions>; device: Device; previous?: KeyInput }
  | { type: 'decide'; key: string; decision: 'mask' | 'keep' }
  | { type: 'add'; texts: string[] }
  | { type: 'entries' }
  | { type: 'preview'; path: string }
  /** writers: how many write workers to use, overriding the automatic choice (0: write on this worker alone).
   * zip: without out, the name of the ZIP in the private storage; the page holds a Web Lock of that name. */
  /** leaveOut: files the user keeps out of the copy, on top of those the scan left out. */
  | { type: 'write'; out?: FileSystemDirectoryHandle; zip?: string; restorePassword?: string; restore: boolean; writers?: number; leaveOut?: string[] }
  /** Stops a write between two files; the scan stays. */
  | { type: 'stop' }
  /** Deletes the masked ZIP from the browser's private storage once it is downloaded. */
  | { type: 'forget'; name: string }
  /** The masked bytes of a file that failed a check, for Save anyway. */
  | { type: 'held'; path: string }
  | { type: 'paste'; text: string; options: Partial<JobOptions>; device: Device; add: string[] }
  | { type: 'key'; key: KeyInput }
  | { type: 'unmask'; text: string; key?: KeyInput }
  | { type: 'unmask-file'; file: File; key?: KeyInput }
);

export type Phase = 'data' | 'model' | 'prepare' | 'read' | 'detect' | 'write';

/** One name typed in the check: how often it occurs, or why it was not added. */
/** count: places in the text the scan kept; partial: that text is only part of the folder. */
export type Added = { text: string; count: number; partial?: boolean; refused?: 'word' | 'short' };

export type FromWorker = { id?: number } & (
  | ({ type: 'probe' } & Probe)
  | { type: 'model'; device: Device; gpuError?: string }
  | { type: 'progress'; phase: Phase; done: number; total: number; detail?: string }
  /** pictures: files with pictures inside, whose content nobody checked. */
  | ({ type: 'scanned'; summary: Summary; questions: Question[]; skipped: FileResult[]; pictures: string[]; overview: Overview } & ModelUse)
  | { type: 'entries'; entries: Entry[]; overview: Overview }
  | { type: 'added'; added: Added[]; entries: Entry[]; overview: Overview }
  | { type: 'preview'; path: string; outPath: string; segments: PreviewSegment[]; more: boolean }
  /** zipFile: name of the ZIP in the origin's private storage (OPFS); zip: the ZIP itself, where OPFS is missing. */
  /** writers: write workers started, files they wrote, files written here after a writer failed. */
  | { type: 'written'; summary: Summary; files: FileResult[]; zipFile?: string; zip?: Blob; restore?: ArrayBuffer; writers: WriterStats }
  | ({ type: 'pasted'; edits: Edit[]; overview: Overview; added: Added[] } & ModelUse)
  | ({ type: 'key' } & KeyState)
  | { type: 'unmasked'; edits: Edit[] }
  | { type: 'unmasked-file'; name: string; bytes: ArrayBuffer; count: number }
  | { type: 'held'; name: string; bytes: ArrayBuffer }
  | { type: 'done' }
  | { type: 'error'; message: string }
);

/** The answer to each request, for call(): a scan answers 'scanned', a paste 'pasted'. Any request can fail with 'error'. */
export type Reply = {
  probe: 'probe';
  model: 'model';
  scan: 'scanned';
  decide: 'entries';
  add: 'added';
  entries: 'entries';
  preview: 'preview';
  write: 'written';
  stop: 'done';
  forget: 'done';
  held: 'held';
  paste: 'pasted';
  key: 'key';
  unmask: 'unmasked';
  'unmask-file': 'unmasked-file';
};

export interface WriterStats {
  started: number;
  wrote: number;
  retried: number;
}

/** Between the job worker and a write worker: the word lists and the job's decisions once, then one file at a time. */
export type ToWriter = { type: 'init'; lexicon: LexiconFiles; snapshot: WriteSnapshot } | { type: 'file'; id: number; path: string; file: File };

/** failed: the writer cannot go on (it could not start, or a file threw); its files are written by the job worker. */
export type FromWriter = { type: 'done'; id: number; outcome: FileOutcome } | { type: 'failed' };
