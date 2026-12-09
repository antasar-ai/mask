// The plain-text family and ZIP, in priority order. The text fallback is exported separately:
// the registry puts it after every other handler.

import type { FormatHandler } from '../types.ts';
import { csvHandler } from './csv.ts';
import { htmlHandler } from './html.ts';
import { jsonHandler } from './json.ts';
import { textFallbackHandler, textHandler } from './text.ts';
import { vtextHandler } from './vtext.ts';
import { xmlFileHandler } from './xmlfile.ts';
import { zipHandler } from './zip.ts';

export const textFamilyHandlers: FormatHandler[] = [zipHandler, csvHandler, jsonHandler, htmlHandler, vtextHandler, xmlFileHandler, textHandler];

export { textFallbackHandler };
export { csvHandler, htmlHandler, jsonHandler, textHandler, vtextHandler, xmlFileHandler, zipHandler };
