// Independent check of a written file: decompress every part and search the raw text for strong
// variants of what was masked. It does not use the format handlers, so a part a handler never
// walked still gets searched.

import * as CFB from 'cfb';
import { unzipSync } from 'fflate';
import { decodeBytes, extOf } from './formats/encoding.ts';
import { BINARY_EXT } from './formats/media.ts';
import { decodeEntities } from './formats/xml.ts';
import { ZIP_LIMITS } from './formats/zipio.ts';
import type { Register } from './register.ts';
import { Matcher } from './text/matcher.ts';
import { nameKey, spellings } from './text/normalize.ts';
import type { MaskGroup } from './types.ts';

export interface SweepLeak {
  part: string;
  text: string;
}

/** What the sweep searches for, and the phrases it never reports ("Live" in "Go-Live"). */
export interface SweepMatchers {
  leaks: Matcher<string>;
  protector: Matcher<string>;
}

/**
 * Strong variants of what is masked: surnames that are no ordinary word, pairs with a masked part,
 * distinctive company words, and the literals the masker replaces (phones, IDs, IBANs, secrets, dates).
 * It depends on decisions and groups, so the masker builds it once, next to its own matcher.
 */
export function leakMatcher(reg: Register, groups: Record<MaskGroup, boolean>): Matcher<string> {
  const pats: { text: string; caseSensitive: boolean; value: string }[] = [];
  const lex = reg.lex;
  if (groups.person) {
    for (const t of reg.activeTokens('last')) {
      if (t.ambiguous || t.text.length < 4 || t.decision === 'ask') continue;
      for (const s of spellings(t.text)) pats.push({ text: s, caseSensitive: false, value: t.text });
    }
    const masked = (m: Map<string, { decision: string }>, k: string) => {
      const t = m.get(nameKey(k));
      return !!t && t.decision !== 'keep';
    };
    for (const p of reg.pairs.values()) {
      if (!masked(reg.first, p.first) && !masked(reg.last, p.last)) continue;
      for (const f of spellings(p.first)) for (const l of spellings(p.last)) pats.push({ text: `${f} ${l}`, caseSensitive: false, value: `${p.first} ${p.last}` });
    }
  }
  if (groups.org) {
    for (const o of reg.activeOrgs()) for (const d of o.distinctive) {
      if (d.length < 4 || lex.isOrdinary(d)) continue;
      pats.push({ text: d, caseSensitive: false, value: d });
    }
  }
  for (const l of reg.maskedLiterals(groups)) pats.push({ text: l.text, caseSensitive: false, value: l.text });
  return new Matcher(pats);
}

export function protectorFor(reg: Register): Matcher<string> {
  return new Matcher(reg.lex.neverPhrases.map((t) => ({ text: t, caseSensitive: false, value: t })));
}

export function rawSweep(bytes: Uint8Array, { leaks: m, protector }: SweepMatchers): SweepLeak[] {
  if (!m.size) return [];
  const leaks: SweepLeak[] = [];
  const scan = (part: string, data: Uint8Array, depth: number) => {
    if (depth > 3 || BINARY_EXT.has(extOf(part))) return;
    if (data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04) {
      let entries: Record<string, Uint8Array>;
      try {
        // media and fonts are never inflated
        entries = unzipSync(data, { filter: (f) => !BINARY_EXT.has(extOf(f.name)) && f.originalSize <= ZIP_LIMITS.maxTotal });
      } catch {
        return;
      }
      for (const [name, d] of Object.entries(entries)) scan(`${part}/${name}`, d, depth + 1);
      return;
    }
    if (data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0) {
      try {
        const doc = CFB.read(data, { type: 'buffer' });
        doc.FileIndex.forEach((f, i) => {
          if (f.type !== 2 || !f.content || f.content.length === 0) return;
          const content = f.content instanceof Uint8Array ? f.content : Uint8Array.from(f.content as ArrayLike<number>);
          const path = doc.FullPaths[i] ?? f.name;
          if (path.includes('__substg1.0_1009')) return; // compressed RTF: checked by the handler's own re-scan
          const name = `${part}/${path}`;
          check(name, withoutFonts(utf16(content)));
          check(name, withoutFonts(latin1(content)));
          if (content[0] === 0x50 && content[1] === 0x4b) scan(name, content, depth + 1);
        });
      } catch {
        /* not a CFB file after all */
      }
      return;
    }
    if (data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46) return; // PDF: text is compressed; the handler re-scan covers it
    const t = markupText(decodeBytes(data.length > 64 * 1024 * 1024 ? data.subarray(0, 64 * 1024 * 1024) : data).text);
    check(part, t.includes('&') ? decodeEntities(t) : t);
  };
  const digit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
  const check = (part: string, text: string) => {
    const kept = protector.size ? protector.find(text) : [];
    for (const h of m.find(text)) {
      if (kept.some((k) => k.start <= h.start && h.end <= k.end)) continue; // "Live" in "Go-Live"
      // a number inside a longer number is another number: 471100 in 14711009
      if ((digit(text[h.start]) && digit(text[h.start - 1])) || (digit(text[h.end - 1]) && digit(text[h.end]))) continue;
      leaks.push({ part, text: h.pattern.value });
      if (leaks.length > 20) return;
    }
  };
  scan('', bytes, 0);
  return leaks;
}

// Font names are not content: every Office theme lists Euphemia, Shruti, Latha and Kartika as typefaces.
const FONT_ATTR = /\s(?:typeface|panose|w:ascii|w:hAnsi|w:eastAsia|w:cs)\s*=\s*(?:"[^"]*"|'[^']*')/g;
const FONT_ELEMENT = /(<(?:w:font|w:altName|(?:\w+:)?name|(?:\w+:)?rFont)\s+(?:w:name|w:val|val)\s*=\s*)(?:"[^"]*"|'[^']*')/g;
const FONT_CSS = /font-family\s*:(?:&quot;|&#39;|&apos;|[^;}<>\n])*/gi;

function withoutFonts(t: string): string {
  return t.replace(FONT_ATTR, ' ').replace(FONT_ELEMENT, '$1""').replace(FONT_CSS, 'font-family:');
}

/** The text of an XML or HTML part without font names and without element and attribute names
 * (a person called "Override" must not fail every Office file); before entities are decoded, so
 * "&lt;Müller&gt;" in a text stays text. */
export function markupText(t: string): string {
  if (!/^\uFEFF?\s*</.test(t)) return withoutFonts(t);
  return withoutFonts(t)
    .replace(STRUCTURE_ATTR, ' ')
    .replace(INTERNAL_TARGET, ' ')
    .replace(/<\/?[\w:.-]+|\s[\w:.-]+(?=\s*=\s*["'])/g, ' ');
}

// Package structure, not content: part names, content types and namespaces ("/word/footer1.xml" must not match a person "Footer").
const STRUCTURE_ATTR = /\s(?:ContentType|PartName|Extension|Type|xmlns(?::[\w.-]+)?|mc:Ignorable|Requires)\s*=\s*(?:"[^"]*"|'[^']*')/g;
// Relationship targets inside the package (no scheme, no @); mailto: and web links stay
const INTERNAL_TARGET = /\sTarget\s*=\s*"(?![^"]*[:@])[^"]*"/g;

function utf16(b: Uint8Array): string {
  return new TextDecoder('utf-16le').decode(b.length % 2 ? b.subarray(0, b.length - 1) : b);
}

function latin1(b: Uint8Array): string {
  return new TextDecoder('windows-1252').decode(b);
}
