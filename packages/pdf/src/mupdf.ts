// Lazy loader for MuPDF.js. The module instantiates a ~10 MB WebAssembly binary with a top-level
// await, so it is imported on first use only: importing this package stays cheap.

import type * as Mupdf from 'mupdf';

export type MuPDF = typeof Mupdf;

let loading: Promise<MuPDF> | undefined;
let instances = 0;

export function loadMupdf(): Promise<MuPDF> {
  loading ??= instantiate(instances++);
  return loading;
}

/**
 * Drops the engine after a WebAssembly trap, which leaves its memory in an unknown state. The next
 * loadMupdf() evaluates the module again under another URL, which gives it a fresh WebAssembly
 * instance. Where a second copy cannot be imported (a bundle without the module's URL), that load
 * fails and the caller reports it.
 */
export function resetMupdf(): void {
  loading = undefined;
}

async function instantiate(n: number): Promise<MuPDF> {
  const m = (n === 0 ? await import('mupdf') : await import(/* @vite-ignore */ `${import.meta.resolve('mupdf')}?instance=${n}`)) as MuPDF;
  // MuPDF reports recoverable problems in damaged files as warnings on the console. They are noise
  // for users; real failures still throw.
  m.setLog({ warning() {}, error() {} });
  return m;
}
