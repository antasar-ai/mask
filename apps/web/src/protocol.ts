// Messages between the page and the worker that does all reading, detecting and writing.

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

/** A restore file and its password, from an earlier run or for putting names back. */
export interface RestoreInput {
  bytes: ArrayBuffer;
  password?: string;
}

export type ToWorker =
  | { type: 'probe' }
  | { type: 'model' }
  | { type: 'scan'; files: InputFile[]; options: Partial<JobOptions>; previous?: RestoreInput }
  | { type: 'decide'; key: string; decision: 'mask' | 'keep' }
  | { type: 'add'; text: string }
  | { type: 'entries' }
  | { type: 'preview'; path: string }
  /** writers: how many write workers to use, overriding the automatic choice (0: write on this worker alone). */
  | { type: 'write'; out?: FileSystemDirectoryHandle; restorePassword?: string; restore: boolean; writers?: number }
  | { type: 'paste'; text: string; options: Partial<JobOptions> }
  | { type: 'unmask'; text: string; restore?: RestoreInput }
  | { type: 'unmask-file'; file: File; restore?: RestoreInput };

export type Phase = 'data' | 'model' | 'prepare' | 'read' | 'detect' | 'write';

export type FromWorker =
  | { type: 'probe'; gpu: boolean; cached: boolean; modelBytes: number }
  | { type: 'progress'; phase: Phase; done: number; total: number; detail?: string }
  /** device 'none': no graphics card, the job runs on word lists and patterns. */
  | { type: 'model'; device: string }
  | { type: 'scanned'; summary: Summary; questions: Question[]; skipped: FileResult[]; overview: Overview; usedModel: boolean }
  | { type: 'entries'; entries: Entry[]; overview: Overview }
  | { type: 'preview'; path: string; outPath: string; segments: PreviewSegment[]; more: boolean }
  /** zipFile: name of the ZIP in the origin's private storage (OPFS); zip: the bytes, where OPFS is missing. */
  /** writers: write workers started, files they wrote, files written here after a writer failed. */
  | { type: 'written'; summary: Summary; files: FileResult[]; zipFile?: string; zip?: ArrayBuffer; restore?: ArrayBuffer; writers: WriterStats }
  | { type: 'pasted'; text: string; edits: Edit[]; summary: Summary }
  | { type: 'unmasked'; text: string; edits: Edit[] }
  | { type: 'unmasked-file'; name: string; bytes: ArrayBuffer; count: number }
  | { type: 'error'; message: string };

export interface WriterStats {
  started: number;
  wrote: number;
  retried: number;
}

/** Between the job worker and a write worker: the word lists and the job's decisions once, then one file at a time. */
export type ToWriter = { type: 'init'; lexicon: LexiconFiles; snapshot: WriteSnapshot } | { type: 'file'; id: number; path: string; file: File };

/** failed: the writer cannot go on (it could not start, or a file threw); its files are written by the job worker. */
export type FromWriter = { type: 'done'; id: number; outcome: FileOutcome } | { type: 'failed'; message: string };
