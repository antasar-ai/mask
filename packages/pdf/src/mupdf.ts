// Lazy loader for MuPDF.js. The module instantiates a ~10 MB WebAssembly binary with a top-level
// await, so it is imported on first use only: importing this package stays cheap.

import type * as Mupdf from 'mupdf';

export type MuPDF = typeof Mupdf;

let loading: Promise<MuPDF> | undefined;

export function loadMupdf(): Promise<MuPDF> {
  loading ??= import('mupdf').then((m) => {
    // MuPDF reports recoverable problems in damaged files as warnings on the console. They are noise
    // for users; real failures still throw.
    m.setLog({ warning() {}, error() {} });
    return m;
  });
  return loading;
}
