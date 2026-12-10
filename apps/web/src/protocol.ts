// Messages between the page and the worker that does all reading, detecting and writing. A request may
// carry an id; the answer to it carries the same id (see call() in App.tsx). Progress has no id.

import type { Edit, Entry, FileOutcome, FileResult, JobOptions, LexiconFiles, PreviewSegment, Question, WriteSnapshot } from '@antasar/mask-core';

export interface InputFile {
  path: string;
  file: File;
}

export type Summary = {
  files: number;
  written: number;
  skipped: number;
  reasons: Record<string, number>;
  replacements: number;
  people: number;
  companies: number;
  literals: Record<string, number>;
};

export type Overview = { kind: string; count: number; before?: string; after?: string }[];

/** A key file (the restore file) and its password: from an earlier run, or for putting names back. */
export interface KeyInput {
  bytes: ArrayBuffer;
  password?: string;
}

/** What a key file is: ok (with the day it was made), locked without its password, the wrong password, or not a key file. */
export type KeyState = { state: 'ok'; created: string } | { state: 'locked' | 'wrong' | 'invalid' };

/** The model as the setup shows it: in the browser's cache, to download (bytes), or not on this site. */
export type Probe = { cached: boolean; modelBytes: number; missing: boolean };

/** Whether a scan used the model; when it could not load or run, why. */
export type ModelUse = { usedModel: boolean; modelError?: string };

export type ToWorker = { id?: number } & (
  | { type: 'probe' }
  | { type: 'scan'; files: InputFile[]; options: Partial<JobOptions>; previous?: KeyInput }
  | { type: 'decide'; key: string; decision: 'mask' | 'keep' }
  | { type: 'add'; texts: string[] }
  | { type: 'entries' }
  | { type: 'preview'; path: string }
  /** writers: how many write workers to use, overriding the automatic choice (0: write on this worker alone). */
  | { type: 'write'; out?: FileSystemDirectoryHandle; restorePassword?: string; restore: boolean; writers?: number }
  /** Stops a write between two files; the scan stays. */
  | { type: 'stop' }
  /** Deletes the masked ZIP from the browser's private storage once it is downloaded. */
  | { type: 'forget'; name: string }
  | { type: 'paste'; text: string; options: Partial<JobOptions>; add: string[] }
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
  | { type: 'progress'; phase: Phase; done: number; total: number; detail?: string }
  /** pictures: files with pictures inside, whose content nobody checked. */
  | ({ type: 'scanned'; summary: Summary; questions: Question[]; skipped: FileResult[]; pictures: string[]; overview: Overview } & ModelUse)
  | { type: 'entries'; entries: Entry[]; overview: Overview }
  | { type: 'added'; added: Added[]; entries: Entry[]; overview: Overview }
  | { type: 'preview'; path: string; outPath: string; segments: PreviewSegment[]; more: boolean }
  /** zipFile: name of the ZIP in the origin's private storage (OPFS); zip: the bytes, where OPFS is missing. */
  /** writers: write workers started, files they wrote, files written here after a writer failed. */
  | { type: 'written'; summary: Summary; files: FileResult[]; zipFile?: string; zip?: ArrayBuffer; restore?: ArrayBuffer; writers: WriterStats }
  | ({ type: 'pasted'; text: string; edits: Edit[]; overview: Overview; added: Added[] } & ModelUse)
  | ({ type: 'key' } & KeyState)
  | { type: 'unmasked'; text: string; edits: Edit[] }
  | { type: 'unmasked-file'; name: string; bytes: ArrayBuffer; count: number }
  | { type: 'done' }
  | { type: 'error'; message: string }
);

/** The answer to each request, for call(): a scan answers 'scanned', a paste 'pasted'. Any request can fail with 'error'. */
export type Reply = {
  probe: 'probe';
  scan: 'scanned';
  decide: 'entries';
  add: 'added';
  entries: 'entries';
  preview: 'preview';
  write: 'written';
  stop: 'done';
  forget: 'done';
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
export type FromWriter = { type: 'done'; id: number; outcome: FileOutcome } | { type: 'failed'; message: string };
