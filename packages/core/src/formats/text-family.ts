// The plain-text family and ZIP, in priority order, led by the formats we recognise but refuse (mislabelled RTF,
// Office 97-2003, empty documents). The text fallback is exported separately: the registry puts it
// after every other handler.

import type { FormatHandler } from '../types.ts';
import { csvHandler } from './csv.ts';
import { htmlHandler } from './html.ts';
import { jsonHandler } from './json.ts';
import { rtfHandler } from './rtf.ts';
import { legacyHandler } from './legacy.ts';
import { textFallbackHandler, textHandler } from './text.ts';
import { vtextHandler } from './vtext.ts';
import { bpmnHandler, xmlFileHandler } from './xmlfile.ts';
import { zipHandler } from './zip.ts';

export const textFamilyHandlers: FormatHandler[] = [rtfHandler, legacyHandler, zipHandler, csvHandler, jsonHandler, htmlHandler, vtextHandler, bpmnHandler, xmlFileHandler, textHandler];

export { textFallbackHandler };
export { rtfHandler, csvHandler, htmlHandler, jsonHandler, legacyHandler, textHandler, vtextHandler, bpmnHandler, xmlFileHandler, zipHandler };
