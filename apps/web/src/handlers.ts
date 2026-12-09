// The format handlers the app ships. PDF uses MuPDF (AGPL) and is left out of the enterprise build.

import { docxHandler, emlHandler, msgHandler, pptxHandler, textFallbackHandler, textFamilyHandlers, xlsxHandler, type FormatHandler } from '@antasar/mask-core';

declare const __EDITION__: string;

export async function loadHandlers(): Promise<FormatHandler[]> {
  const list: FormatHandler[] = [];
  if (__EDITION__ !== 'enterprise') {
    const pdf = await import('@antasar/mask-pdf');
    for (const h of Object.values(pdf)) if (isHandler(h)) list.push(h);
  }
  return [...list, docxHandler, xlsxHandler, pptxHandler, emlHandler, msgHandler, ...textFamilyHandlers, textFallbackHandler];
}

function isHandler(x: unknown): x is FormatHandler {
  const h = x as FormatHandler;
  return !!h && typeof h === 'object' && typeof h.id === 'string' && typeof h.accepts === 'function' && typeof h.process === 'function';
}
