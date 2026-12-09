// Turns the files in packages/core/data into LexiconData. Core does no I/O: the caller reads the
// files (fs in Node, fetch in the browser) and passes their text.

import type { LexiconData } from './lexicon.ts';

export const LEXICON_FILES = [
  'first-names.json',
  'surnames.json',
  'dictionary-de.txt',
  'dictionary-en.txt',
  'dictionary-project.txt',
  'cities.json',
  'never-mask.json',
  'legal-forms.json',
  'industry-words.json',
  'mail-domains.json',
  'substitutes.json',
] as const;

export type LexiconFiles = Record<(typeof LEXICON_FILES)[number], string>;

export function parseLexiconFiles(f: LexiconFiles): LexiconData {
  const json = <T>(name: keyof LexiconFiles): T => JSON.parse(f[name]) as T;
  const lines = (name: keyof LexiconFiles) =>
    f[name]
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  const mail = json<{ freemail: string[]; role: string[] }>('mail-domains.json');
  const legal = json<({ form: string } | string)[]>('legal-forms.json');
  return {
    firstNames: json('first-names.json'),
    surnames: json('surnames.json'),
    dictionary: [...lines('dictionary-de.txt'), ...lines('dictionary-en.txt'), ...lines('dictionary-project.txt')],
    // both lists are ordered by frequency
    common: [...lines('dictionary-de.txt').slice(0, 20000), ...lines('dictionary-en.txt').slice(0, 20000)],
    cities: json('cities.json'),
    neverMask: json('never-mask.json'),
    legalForms: legal.map((l) => (typeof l === 'string' ? l : l.form)),
    industryWords: json('industry-words.json'),
    freemail: mail.freemail,
    roleMailboxes: mail.role,
    substitutes: json('substitutes.json'),
  };
}
