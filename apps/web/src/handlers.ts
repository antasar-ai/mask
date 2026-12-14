// The format handlers the app ships. PDF (PDFium and pdf-lib, both permissive) is in every edition; its engine
// loads with the first PDF.

import { docxHandler, emlHandler, msgHandler, pptxHandler, textFallbackHandler, textFamilyHandlers, xlsxHandler, type FormatHandler } from '@antasar/mask-core';

export async function loadHandlers(): Promise<FormatHandler[]> {
  const { pdfHandler } = await import('@antasar/mask-pdf');
  return [pdfHandler, docxHandler, xlsxHandler, pptxHandler, emlHandler, msgHandler, ...textFamilyHandlers, textFallbackHandler];
}
