// Word and name lists. Core does no I/O: the app or a test loads the data files and passes them in.

import { foldUmlauts, nameKey, stripDiacritics } from './text/normalize.ts';

export type Gender = 'm' | 'f' | 'u';

export interface SubstitutePools {
  firstNames: { m: string[]; f: string[] };
  surnames: string[];
  orgWords: string[];
  streets: string[];
  codenames: string[];
}

export interface LexiconData {
  firstNames: { n: string; g: Gender }[];
  /** Common surnames; w marks names that are also ordinary words (Koch, Fischer). */
  surnames: { n: string; w?: boolean }[];
  /** Common German and English words, lowercase. */
  dictionary: string[];
  cities: string[];
  neverMask: string[];
  legalForms: string[];
  industryWords: string[];
  freemail: string[];
  roleMailboxes: string[];
  substitutes: SubstitutePools;
}

export class Lexicon {
  readonly data: LexiconData;
  private first = new Map<string, Gender>();
  private last = new Set<string>();
  private words = new Set<string>();
  private cities = new Set<string>();
  private never = new Set<string>();
  private industry = new Set<string>();
  private freemail = new Set<string>();
  private roles = new Set<string>();
  readonly legalForms: string[];
  readonly legalFormRe: RegExp;

  constructor(data: LexiconData) {
    this.data = data;
    for (const f of data.firstNames) if (!this.first.has(nameKey(f.n))) this.first.set(nameKey(f.n), f.g);
    for (const s of data.surnames) this.last.add(nameKey(s.n));
    for (const w of data.dictionary) {
      const l = w.trim().toLowerCase();
      if (l) this.words.add(l);
    }
    for (const c of data.cities) this.cities.add(nameKey(c));
    for (const n of data.neverMask) this.never.add(n.trim().toLowerCase());
    for (const w of data.industryWords) this.industry.add(w.toLowerCase());
    for (const d of data.freemail) this.freemail.add(d.toLowerCase());
    for (const r of data.roleMailboxes) this.roles.add(r.toLowerCase());
    this.legalForms = [...data.legalForms].sort((a, b) => b.length - a.length);
    const alt = this.legalForms.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
    // A legal form ends at a non-letter; "AG" must not match inside "AGB".
    this.legalFormRe = new RegExp(`(?<![\\p{L}])(?:${alt})(?![\\p{L}])`, 'gu');
  }

  firstGender(token: string): Gender | undefined {
    return this.first.get(nameKey(token));
  }

  isSurname(token: string): boolean {
    return this.last.has(nameKey(token));
  }

  /** A known name from either list. Lexicon names are never kept just because they are also words. */
  isLexiconName(token: string): boolean {
    return this.first.has(nameKey(token)) || this.last.has(nameKey(token));
  }

  isWord(token: string): boolean {
    const l = token.toLowerCase();
    if (this.words.has(l)) return true;
    const f = foldUmlauts(l);
    return f !== l && this.words.has(f);
  }

  /** German compounds: Freigabeprozess = Freigabe + Prozess, Lenkungskreissitzung = Lenkungs-kreis-sitzung. */
  isCompound(token: string, depth = 0): boolean {
    const w = token.toLowerCase();
    if (w.length < 7 || depth > 2) return false;
    for (let i = w.length - 3; i >= 3; i--) {
      const right = w.slice(i);
      if (!(this.words.has(right) || this.isCompound(right, depth + 1))) continue;
      const left = w.slice(0, i);
      if (this.words.has(left)) return true;
      for (const link of ['s', 'es', 'n', 'en', 'e', 'er']) {
        if (left.endsWith(link) && left.length - link.length >= 3 && this.words.has(left.slice(0, -link.length))) return true;
      }
      if (depth < 2 && this.isCompound(left, depth + 1)) return true;
    }
    return false;
  }

  /** An ordinary word or compound: not a name candidate unless a name list says otherwise. */
  isOrdinary(token: string): boolean {
    return this.isWord(token) || this.isCompound(token);
  }

  isCity(token: string): boolean {
    return this.cities.has(nameKey(token));
  }

  isNeverMask(token: string): boolean {
    const l = token.trim().toLowerCase();
    return this.never.has(l) || this.never.has(stripDiacritics(l));
  }

  isIndustryWord(token: string): boolean {
    return this.industry.has(token.toLowerCase());
  }

  isFreemail(domain: string): boolean {
    const d = domain.toLowerCase();
    if (this.freemail.has(d)) return true;
    // hotmail.de, yahoo.co.uk and the like
    const base = d.split('.')[0] ?? '';
    return ['hotmail', 'yahoo', 'live', 'outlook', 'gmx', 'aol'].includes(base);
  }

  isRoleMailbox(local: string): boolean {
    return this.roles.has(local.toLowerCase());
  }
}
