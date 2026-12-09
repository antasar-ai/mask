import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEXICON_FILES, Lexicon, parseLexiconFiles, type LexiconFiles } from '@antasar/mask-core';

const ROOT = join(import.meta.dirname, '..');

/** The real word and name lists from packages/core/data. */
export function loadLexicon(): Lexicon {
  const files = Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles;
  return new Lexicon(parseLexiconFiles(files));
}
