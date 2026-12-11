// The format handlers the app ships. PDF uses MuPDF (AGPL) and is left out of the enterprise build.

import { docxHandler, emlHandler, msgHandler, pptxHandler, textFallbackHandler, textFamilyHandlers, xlsxHandler, type FormatHandler } from '@antasar/mask-core';

declare const __EDITION__: string;

export async function loadHandlers(): Promise<FormatHandler[]> {
  const list: FormatHandler[] = [];
  if (__EDITION__ !== 'enterprise') list.push((await import('@antasar/mask-pdf')).pdfHandler);
  return [...list, docxHandler, xlsxHandler, pptxHandler, emlHandler, msgHandler, ...textFamilyHandlers, textFallbackHandler];
}
