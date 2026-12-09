// Parsing a string that is known to hold a person (a cell under "Assignee", a mail display name, a document author).

import type { Lexicon } from '../lexicon.ts';
import { isCapitalized } from '../text/normalize.ts';

export interface ParsedName {
  first?: string;
  last?: string;
  title?: string;
}

const TITLES = /^(?:dr|prof|herr|herrn|frau|hr|fr|mr|mrs|ms|miss|dipl|ing|mag|mba|msc|bsc|ma|ba|rer|nat|med|phil|jur|oec|dr-ing|dipl-ing|dipl-kfm|sir|madame|monsieur|mme|m)$/i;
/** Surname particles: von, van der, de la, bin. Written once; every rule that skips or keeps them uses this set. */
export const PARTICLES = new Set(['von', 'van', 'de', 'der', 'den', 'zu', 'zum', 'zur', 'vom', 'di', 'da', 'del', 'della', 'dei', 'degli', 'dal', 'dalla', 'dello', 'lo', 'la', 'le', 'ten', 'ter', 'dos', 'das', 'du', 'mc', 'al', 'el', 'bin', 'ibn']);
/** The particles as a regex alternation (lowercase, as written inside a name). */
export const PARTICLE_ALT = [...PARTICLES].join('|');

export function isParticle(word: string): boolean {
  return PARTICLES.has(word.toLowerCase());
}

/**
 * File names glue words together: ProtokollMueller → "Protokoll Mueller". Words that are never
 * masked as written (DevOps, SharePoint, iPhone) are not split.
 */
export function splitCamel(text: string, lex: Lexicon): string {
  return text.replace(/[\p{L}\p{M}\p{N}]+/gu, (w) => {
    if (!/\p{Ll}\p{Lu}/u.test(w) || lex.isNeverMask(w)) return w;
    // gaps inside a never-mask word stay closed: AzureDevOps → "Azure DevOps", not "Azure Dev Ops"
    const lower = w.toLowerCase();
    const closed = new Set<number>();
    for (const c of lex.camelWords) {
      for (let at = lower.indexOf(c); at >= 0; at = lower.indexOf(c, at + 1)) for (let k = at + 1; k < at + c.length; k++) closed.add(k);
    }
    let out = '';
    for (let i = 0; i < w.length; i++) {
      if (i > 0 && !closed.has(i) && /\p{Ll}/u.test(w[i - 1]!) && /\p{Lu}/u.test(w[i]!)) out += ' ';
      out += w[i];
    }
    return out;
  });
}
const GENERIC = new Set([
  'admin', 'administrator', 'user', 'benutzer', 'windows user', 'microsoft office user', 'microsoft office-anwender', 'office user',
  'unknown', 'unbekannt', 'n/a', 'na', 'none', 'unassigned', 'nicht zugewiesen', 'system', 'automation for jira', 'jira',
  'author', 'autor', 'owner', 'team', 'apache poi', 'python-docx', 'openpyxl', 'exceljs', 'docx', 'pptxgenjs', 'sheetjs', 'service account',
]);

const NAME_TOKEN = /^[\p{L}][\p{L}\p{M}'’.-]*$/u;

/** Splits "Max Müller", "Müller, Max", "Dr. Claudia Brenner", "max.mueller", "Jan van der Berg". Undefined if it does not look like a name. */
export function parsePersonName(raw: string, lex: Lexicon): ParsedName | undefined {
  let s = raw
    .replace(/\(.*?\)|\[.*?\]|<.*?>/g, ' ')
    .replace(/["“”„]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 80 || /\d/.test(s) || GENERIC.has(s.toLowerCase())) return undefined;
  if (s.includes('@')) return undefined;
  // "Pfeiler Handel Ltd." is a company, not a person
  if (s.search(lex.legalFormRe) >= 0) return undefined;
  // usernames: max.mueller, max_mueller
  if (!s.includes(' ') && /^[a-zäöüß]+[._][a-zäöüß]+$/i.test(s)) return parseUsername(s, lex);

  let first: string | undefined;
  let last: string | undefined;
  const titles: string[] = [];
  let comma = s.indexOf(',');
  if (comma > 0) {
    const a = s.slice(0, comma).trim();
    const b = s.slice(comma + 1).trim();
    // "Müller, Max" vs "Max Müller, Projektleitung" vs a list: "Szczepanski, Brittany Blumenröder, …"
    const aw = a.split(' ').filter((t) => !TITLES.test(t.replace(/\./g, '')));
    const bw = b.split(' ').filter((t) => !TITLES.test(t.replace(/\./g, '')));
    const firstish = (t: string) => /^\p{Lu}\.?$/u.test(t) || t.split('-').every((p) => !!lex.firstGender(p));
    const listed = aw.length === 2 && firstish(aw[0]!);
    if (!listed && aw.length >= 1 && aw.length <= 2 && bw.length >= 1 && bw.length <= 2 && (bw.every(firstish) || (aw.length === 1 && bw.length === 1))) {
      s = `${b} ${a}`;
    } else s = a;
    comma = -1;
  }
  const tokens = s.split(' ').filter(Boolean);
  const rest: string[] = [];
  for (const t of tokens) {
    const bare = t.replace(/\.$/, '').replace(/\./g, '');
    if (rest.length === 0 && TITLES.test(bare)) {
      titles.push(t);
      continue;
    }
    if (!NAME_TOKEN.test(t)) return undefined;
    rest.push(t);
  }
  if (rest.length === 0 || rest.length > 5) return undefined;
  // all lowercase ordinary words: not a name
  if (rest.every((t) => !isCapitalized(t)) && rest.every((t) => lex.isWord(t))) return undefined;
  // a capitalised name has no lowercase word but a particle: "This is the Author" is a sentence
  if (rest.some(isCapitalized) && rest.some((t) => !isCapitalized(t) && !isParticle(t))) return undefined;
  // only dictionary words and no known name: "Slide Number", "Your User Name", "SERVER" (Koch, Rose stay names)
  if (rest.every((t) => lex.isWord(t) && !lex.isLexiconName(t))) return undefined;
  if (rest.length === 1) {
    const t = rest[0]!;
    if (t.length < 2) return undefined;
    if (lex.firstGender(t) && !lex.isSurname(t)) first = t;
    else last = t;
  } else {
    // first name(s), then particles and surname: "Jan van der Berg" → Jan / van der Berg.
    // A lowercase particle first means a surname alone: "de Bruijn", "van Loon".
    let i = rest.findIndex((t, k) => PARTICLES.has(t.toLowerCase()) && (k > 0 || t === t.toLowerCase()));
    if (i < 0) i = rest.length - 1;
    first = rest.slice(0, i).join(' ') || undefined;
    last = rest.slice(i).join(' ');
    if (first && /^\p{L}\.?$/u.test(first)) first = undefined; // "M. Müller": initial only
  }
  return { first, last, title: titles.length ? titles.join(' ') : undefined };
}

/** max.mueller, mmueller, anna_schmidt: only when the parts are known names. */
export function parseUsername(s: string, lex: Lexicon): ParsedName | undefined {
  const parts = s.split(/[._-]+/).filter(Boolean);
  if (parts.length === 2) {
    const [a, b] = parts as [string, string];
    const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase();
    if (lex.firstGender(a) && b.length > 1) return { first: cap(a), last: cap(b) };
    if (lex.firstGender(b) && a.length > 1 && lex.isSurname(a)) return { first: cap(b), last: cap(a) };
    if (a.length === 1 && b.length > 2) return { last: cap(b) };
  }
  return undefined;
}

/** Splits a field value that may hold several people: "Max Müller; Anna Schmidt", "Max Müller <max@x.de>, Anna". */
export function splitPeople(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = false;
  let cur = '';
  for (const ch of value) {
    if (ch === '"') quote = !quote;
    if (ch === '<' || ch === '(') depth++;
    if (ch === '>' || ch === ')') depth = Math.max(0, depth - 1);
    if (!quote && depth === 0 && (ch === ';' || ch === '\n' || ch === '|' || ch === '/')) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  // commas separate people only when there are angle brackets or each side has a space ("Max Müller, Anna Schmidt")
  return out.flatMap((p) => {
    const parts = p.split(/,(?![^<]*>)/);
    if (parts.length > 1 && (p.includes('<') || parts.every((x) => x.trim().includes(' ')))) return parts;
    return [p];
  }).map((p) => p.trim()).filter(Boolean);
}

/** "Blumenröder, Rajesh" inside "Brittany Blumenröder, Rajesh Pavlova-Dimova": text[a..b] across a comma with a
 * capitalised word glued on either side is two people of a list, not "Last, First". */
export function inList(text: string, a: number, b: number): boolean {
  if (!text.slice(a, b).includes(',')) return false;
  return /\p{Lu}[\p{L}\p{M}-]+[ \t]+$/u.test(text.slice(Math.max(0, a - 40), a)) || /^[ \t]+\p{Lu}[\p{L}\p{M}]/u.test(text.slice(b, b + 4));
}
