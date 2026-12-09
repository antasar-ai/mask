// Messages between the page and the worker that does all reading, detecting and writing.

import type { FileResult, JobOptions, Question } from '@antasar/mask-core';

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
  firstNames: number;
  surnames: number;
  companies: number;
  literals: Record<string, number>;
};

export type ToWorker =
  | { type: 'scan'; files: InputFile[]; options: Partial<JobOptions>; useModel: boolean; device?: Device; threads?: number }
  | { type: 'answer'; key: string; decision: 'mask' | 'keep' }
  | { type: 'write'; out?: FileSystemDirectoryHandle }
  | { type: 'restore-file'; password?: string }
  | { type: 'paste'; text: string; options: Partial<JobOptions>; useModel: boolean; device?: Device; threads?: number }
  | { type: 'unmask'; restore: ArrayBuffer; password?: string; text: string };

export type Phase = 'data' | 'model' | 'prepare' | 'read' | 'detect' | 'write';

/** Where the name model runs; 'auto' tries the graphics card first. */
export type Device = 'auto' | 'webgpu' | 'wasm';

export type FromWorker =
  | { type: 'progress'; phase: Phase; done: number; total: number; detail?: string }
  | { type: 'model'; device: string; dtype: string }
  | { type: 'scanned'; summary: Summary; questions: Question[]; skipped: FileResult[]; examples: { before: string; after: string }[] }
  /** zipFile: name of the ZIP in the origin's private storage (OPFS); zip: the bytes, where OPFS is missing. */
  | { type: 'written'; summary: Summary; files: FileResult[]; zipFile?: string; zip?: ArrayBuffer }
  | { type: 'restore'; bytes: ArrayBuffer }
  | { type: 'pasted'; text: string; summary: Summary }
  | { type: 'unmasked'; text: string; count: number }
  | { type: 'error'; message: string };
