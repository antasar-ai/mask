/// <reference path="./embedpdf.d.ts" />
// PDFium (EmbedPDF's build, Apache-2.0; PDFium itself BSD-3) as WebAssembly, loaded on first use. A thin
// layer over its C functions: memory, UTF-16 strings, documents and saving. Coordinates stay in PDF user
// space here; text.ts turns them into the y-down page space the redaction code works in.

import createRuntime from '@embedpdf/engine-runtime-wasm32';

/** The C functions this package calls, by name, with pointers and handles as numbers. */
export interface PdfiumModule {
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  HEAPU32: Uint32Array;
  _malloc(n: number): number;
  _free(p: number): number;
  [fn: `_${string}`]: (...args: number[]) => number;
}

export interface Pdfium {
  m: PdfiumModule;
  /** Calls a C function. A missing one is a bug in this package, so it throws. */
  call(fn: string, ...args: number[]): number;
}

let loading: Promise<Pdfium> | undefined;

export function loadPdfium(): Promise<Pdfium> {
  loading ??= instantiate().catch((e) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

/** Drops the engine after a WebAssembly trap, which leaves its memory in an unknown state; the next load gets a fresh instance. */
export function resetPdfium(): void {
  loading = undefined;
}

async function instantiate(): Promise<Pdfium> {
  // PDFium prints recoverable problems in damaged files; real failures come back as return values
  const m = (await createRuntime({ print() {}, printErr() {} })) as PdfiumModule;
  const call = (fn: string, ...args: number[]): number => {
    const f = m[`_${fn}`];
    if (typeof f !== 'function') throw new Error(`PDFium has no function ${fn}`);
    return f(...args);
  };
  call('FPDF_InitLibrary');
  return { m, call };
}

// ---------------------------------------------------------------- memory

/** Runs fn with n bytes of zeroed engine memory and frees them after. */
export function withMem<T>(p: Pdfium, n: number, fn: (ptr: number) => T): T {
  const ptr = p.m._malloc(Math.max(n, 8));
  if (!ptr) throw new Error('PDFium is out of memory');
  p.m.HEAPU8.fill(0, ptr, ptr + Math.max(n, 8));
  try {
    return fn(ptr);
  } finally {
    p.m._free(ptr);
  }
}

export function f32(p: Pdfium, ptr: number, i = 0): number {
  return p.m.HEAPF32[(ptr >> 2) + i]!;
}

export function u32(p: Pdfium, ptr: number, i = 0): number {
  return p.m.HEAPU32[(ptr >> 2) + i]!;
}

/** A NUL-terminated UTF-16LE string in engine memory (FPDF_WIDESTRING). Free with _free. */
export function wide(p: Pdfium, s: string): number {
  const ptr = p.m._malloc(s.length * 2 + 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    p.m.HEAPU8[ptr + 2 * i] = c & 0xff;
    p.m.HEAPU8[ptr + 2 * i + 1] = c >> 8;
  }
  p.m.HEAPU8[ptr + 2 * s.length] = 0;
  p.m.HEAPU8[ptr + 2 * s.length + 1] = 0;
  return ptr;
}

/** A NUL-terminated byte string (FPDF_BYTESTRING). Free with _free. */
export function ascii(p: Pdfium, s: string): number {
  const ptr = p.m._malloc(s.length + 1);
  for (let i = 0; i < s.length; i++) p.m.HEAPU8[ptr + i] = s.charCodeAt(i) & 0xff;
  p.m.HEAPU8[ptr + s.length] = 0;
  return ptr;
}

/** Reads a UTF-16LE string of `bytes` bytes, without a trailing NUL. */
export function readWide(p: Pdfium, ptr: number, bytes: number): string {
  let s = '';
  for (let i = 0; i + 1 < bytes; i += 2) {
    const c = p.m.HEAPU8[ptr + i]! | (p.m.HEAPU8[ptr + i + 1]! << 8);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/** Calls a PDFium getter that fills a UTF-16 buffer and returns the bytes needed (with the NUL). */
export function getWide(p: Pdfium, get: (buf: number, len: number) => number): string {
  const need = get(0, 0);
  if (need <= 2) return '';
  return withMem(p, need, (buf) => {
    get(buf, need);
    return readWide(p, buf, need);
  });
}

// ---------------------------------------------------------------- documents

export const FPDF_ERR_PASSWORD = 4;
export const FPDF_ERR_SECURITY = 5;
const FPDF_NO_INCREMENTAL = 1 << 1;

export class PdfDoc {
  readonly p: Pdfium;
  readonly handle: number;
  /** The file's bytes stay in engine memory as long as the document is open: PDFium reads them lazily. */
  private data: number;

  private constructor(p: Pdfium, handle: number, data: number) {
    this.p = p;
    this.handle = handle;
    this.data = data;
  }

  /** Opens a PDF; throws { code } with PDFium's error (FPDF_ERR_*) when it cannot. */
  static open(p: Pdfium, bytes: Uint8Array): PdfDoc {
    const data = p.m._malloc(bytes.length);
    if (!data) throw new Error('PDFium is out of memory');
    p.m.HEAPU8.set(bytes, data);
    const handle = p.call('FPDF_LoadMemDocument64', data, bytes.length, 0);
    if (!handle) {
      const code = p.call('FPDF_GetLastError');
      p.m._free(data);
      throw Object.assign(new Error(`PDFium cannot open the file (error ${code})`), { code });
    }
    return new PdfDoc(p, handle, data);
  }

  get pageCount(): number {
    return this.p.call('FPDF_GetPageCount', this.handle);
  }

  /** -1 when the file has no security handler. */
  get securityRevision(): number {
    return this.p.call('FPDF_GetSecurityHandlerRevision', this.handle);
  }

  /** A full save: one revision, only the objects the document still reaches. */
  save(): Uint8Array {
    return withMem(this.p, 8, (size) => {
      const buf = this.p.call('EPDF_SaveDocumentToOwnedBuffer', this.handle, FPDF_NO_INCREMENTAL, size);
      if (!buf) throw new Error('PDFium could not save the file');
      try {
        return this.p.m.HEAPU8.slice(buf, buf + u32(this.p, size));
      } finally {
        this.p.call('EPDF_FreeBuffer', buf);
      }
    });
  }

  close(): void {
    if (!this.data) return;
    this.p.call('FPDF_CloseDocument', this.handle);
    this.p.m._free(this.data);
    this.data = 0;
  }
}

/** Opens, runs fn, and closes the document whatever happens. */
export function withDoc<T>(p: Pdfium, bytes: Uint8Array, fn: (doc: PdfDoc) => T): T {
  const doc = PdfDoc.open(p, bytes);
  try {
    return fn(doc);
  } finally {
    doc.close();
  }
}

/** Loads page i, runs fn, and closes the page. */
export function withPage<T>(doc: PdfDoc, i: number, fn: (page: number) => T): T {
  const page = doc.p.call('FPDF_LoadPage', doc.handle, i);
  if (!page) throw new Error(`Page ${i + 1} cannot be read`);
  try {
    return fn(page);
  } finally {
    doc.p.call('FPDF_ClosePage', page);
  }
}
