// Independent check of a written file: decompress every part and search the raw text, and the names
// of the files inside a ZIP, for strong variants of what was masked. It does not use the format
// handlers, so a part a handler never walked still gets searched. A part it cannot search is
// reported too, never passed over.

import * as CFB from 'cfb';
import { decodeBytes, extOf, utf8 } from './formats/encoding.ts';
import { decodeBase64 } from './formats/msg/charset.ts';
import { decompressRtf } from './formats/msg/lzfu.ts';
import { BINARY_EXT, VECTOR_EXT } from './formats/media.ts';
import { decodeEntities } from './formats/xml.ts';
import { entryBytes, readZip } from './formats/zipio.ts';
import type { Register } from './register.ts';
import { Matcher } from './text/matcher.ts';
import { nameKey, spellings } from './text/normalize.ts';
import type { MaskGroup } from './types.ts';

export interface SweepLeak {
  /** The part of a container (/word/document.xml), or "line N" in a file that is one text. */
  part: string;
  /** The real value found; empty when the part could not be searched. */
  text: string;
  /** Why the part could not be searched. */
  unchecked?: string;
}

/** What the sweep searches for, and the phrases it never reports ("Live" in "Go-Live"). */
export interface SweepMatchers {
  leaks: Matcher<string>;
  protector: Matcher<string>;
}

/**
 * Strong variants of what is masked: surnames that are no ordinary word, pairs with a masked part,
 * distinctive company words, the literals the masker replaces (phones, IDs, IBANs, secrets, dates),
 * and what only the masker knows it replaces (extra: the user's words, street spellings, mail addresses).
 * It depends on decisions and groups, so the masker builds it once, next to its own matcher.
 */
export function leakMatcher(reg: Register, groups: Record<MaskGroup, boolean>, extra: string[] = []): Matcher<string> {
  const pats: { text: string; caseSensitive: boolean; value: string }[] = [];
  const lex = reg.lex;
  if (groups.person) {
    for (const t of reg.activeTokens('last')) {
      // a word too, or a name only the model's marks show (KIM): a raw search cannot tell it from the word
      if (t.ambiguous || t.local || t.text.length < 4) continue;
      for (const s of spellings(t.text)) pats.push({ text: s, caseSensitive: false, value: t.text });
    }
    const masked = (m: Map<string, { decision: string }>, k: string) => {
      const t = m.get(nameKey(k));
      return !!t && t.decision !== 'keep';
    };
    for (const p of reg.pairs.values()) {
      if (p.decision === 'keep' || (!masked(reg.first, p.first) && !masked(reg.last, p.last))) continue;
      for (const f of spellings(p.first)) for (const l of spellings(p.last)) pats.push({ text: `${f} ${l}`, caseSensitive: false, value: `${p.first} ${p.last}` });
    }
  }
  if (groups.org) {
    const local = reg.localOrgWords();
    for (const o of reg.activeOrgs()) for (const d of o.distinctive) {
      if (d.length < 4 || local.has(o.key) || lex.isPlainOrgWord(d)) continue;
      pats.push({ text: d, caseSensitive: false, value: d });
    }
  }
  for (const l of reg.maskedLiterals(groups)) pats.push({ text: l.text, caseSensitive: false, value: l.text });
  for (const t of extra) if (t.trim()) pats.push({ text: t, caseSensitive: false, value: t });
  return new Matcher(pats);
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];
const PDF = [0x25, 0x50, 0x44, 0x46];
const startsWith = (data: Uint8Array, magic: number[]) => magic.every((b, i) => data[i] === b);

/** Handlers nest embedded files four deep; every container level adds one here, a CFB stream one more. */
const MAX_DEPTH = 6;
/** Text is searched in pieces of this size, so a huge file never becomes one huge string. */
const PIECE = 64 * 1024 * 1024;

/** A file or folder name as words, as the scan reads it: ProtokollLehmann_2026 is "Protokoll Lehmann 2026". */
export const nameWords = (name: string) => name.replace(/[_.]+/g, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');

/** Searches a file or folder name: as written and as words. */
export function nameLeaks(name: string, matchers: SweepMatchers): SweepLeak[] {
  return rawSweep(utf8(`${name}\n${nameWords(name)}`), matchers).map((l) => ({ ...l, part: name }));
}

export function rawSweep(bytes: Uint8Array, { leaks: m, protector }: SweepMatchers): SweepLeak[] {
  if (!m.size) return [];
  const leaks: SweepLeak[] = [];
  const unchecked = (part: string, why: string) => void leaks.push({ part: part || 'the file', text: '', unchecked: why });
  const scan = (part: string, data: Uint8Array, depth: number) => {
    // EMF and WMF keep their text as UTF-16 and ANSI records: a picture of an embedded table shows its names
    if (VECTOR_EXT.has(extOf(part))) {
      check(part, utf16(data));
      check(part, latin1(data));
      return;
    }
    if (BINARY_EXT.has(extOf(part))) return;
    if (depth > MAX_DEPTH) return unchecked(part, 'nested too deeply');
    if (startsWith(data, ZIP)) {
      try {
        // Inflate one part at a time, including duplicate names. Never retain a
        // second, fully expanded copy of the archive during verification.
        const { entries } = readZip(data, true);
        const pkg = entries.some(({ name }) => name === '[Content_Types].xml' || name === 'mimetype' || name === 'META-INF/manifest.xml');
        for (const e of entries) {
          const sub = `${part}/${e.name}`;
          if (!pkg) check(sub, `${e.name}\n${nameWords(e.name)}`);
          if (BINARY_EXT.has(extOf(e.name)) && !VECTOR_EXT.has(extOf(e.name))) continue;
          try {
            if (e.flags & 1) throw new Error('encrypted entry');
            scan(sub, entryBytes(e), depth + 1);
          } catch {
            unchecked(sub, 'could not read ZIP entry');
          }
        }
      } catch {
        return unchecked(part, 'does not open as a ZIP');
      }
      return;
    }
    if (startsWith(data, CFB_MAGIC)) {
      try {
        const doc = CFB.read(data, { type: 'buffer' });
        doc.FileIndex.forEach((f, i) => {
          if (f.type !== 2 || !f.content || f.content.length === 0) return;
          const content = f.content instanceof Uint8Array ? f.content : Uint8Array.from(f.content as ArrayLike<number>);
          const path = doc.FullPaths[i] ?? f.name;
          if (/__substg1\.0_10090102$/i.test(path)) {
            // compressed RTF: its text, every destination included (shape alt text, fields, htmltag groups)
            let rtf: string;
            try {
              rtf = latin1(decompressRtf(content).rtf);
            } catch {
              return unchecked(`${part}/${path}`, 'compressed RTF does not open');
            }
            check(`${part}/${path}`, withoutFonts(rtfPlain(rtf)));
            return;
          }
          if (isAddressType(path, content)) return; // "SMTP" or "EX", whatever a detector thought of it
          const name = `${part}/${path}`;
          check(name, withoutFonts(utf16(content)));
          check(name, withoutFonts(latin1(content)));
          // an attachment stream that is a file of its own: a ZIP (an Office file), an Outlook item or a PDF
          if (startsWith(content, ZIP) || startsWith(content, CFB_MAGIC) || startsWith(content, PDF)) scan(name, content, depth + 1);
        });
      } catch {
        return unchecked(part, 'does not open as an Outlook or Office file');
      }
      return;
    }
    if (startsWith(data, PDF)) {
      // PDF: page text is compressed and font-encoded, so the handler's re-scan checks it. What is plain here
      // is searched: document info, bookmarks, form fields and annotations written as plain strings.
      check(part, latin1(data).replace(PDF_STREAM, ' ').replace(PDF_FONT_FAMILY, ' ').replace(PDF_NAME, ' '));
      return;
    }
    if (data[0] === 123 && data[1] === 92 && data[2] === 114 && data[3] === 116 && data[4] === 102) {
      check(part, withoutFonts(rtfPlain(latin1(data))));
      return;
    }
    if (data.length > PIECE) return pieces(part, data);
    let raw = decodeBytes(data).text;
    // a mail's base64 parts as what they hold, each searched like a file of its own. Searched as written, a
    // part's base64 is noise that sometimes spells a name: "/DHBw220c/" in a PDF's base64 is the company DHBW.
    if (B64_MAIL.test(raw)) {
      let rest = '';
      let at = 0;
      for (const b of base64Bodies(raw)) {
        const name = partName(b.head) ?? `body at line ${lineAt(raw, b.start)}`;
        if (!MEDIA_TYPE.test(b.head)) scan(`${part}/${name}`, decodeBase64(raw.slice(b.start, b.end)), depth + 1);
        rest += raw.slice(at, b.start) + blank(raw.slice(b.start, b.end));
        at = b.end;
      }
      raw = rest + raw.slice(at);
    }
    // a mail's quoted-printable body as its text: "Wo=\nchen" is one word, "M=C3=BCl=\nler" a name
    const t = markupText(QP_MAIL.test(raw) ? quotedPrintableText(raw) : raw);
    // decoded entities can be markup again (Word 2003 XML keeps equations as escaped XML in an attribute)
    const u = t.includes('&') ? withoutFonts(decodeEntities(t)) : t;
    // a link names a folder or a mail subject with %XX escapes: "Anna%20M%C3%BCller"
    check(part, ESCAPED.test(u) ? percentText(u) : u);
  };
  /** A text over PIECE: decoded piece by piece, as UTF-8 and as Windows-1252 unless it says UTF-16. */
  const pieces = (part: string, data: Uint8Array) => {
    const encodings = data[0] === 0xff && data[1] === 0xfe ? ['utf-16le'] : data[0] === 0xfe && data[1] === 0xff ? ['utf-16be'] : ['utf-8', 'windows-1252'];
    for (const e of encodings) {
      const decoder = new TextDecoder(e);
      let tail = '';
      for (let at = 0; at < data.length && leaks.length <= 20; at += PIECE) {
        const t = decoder.decode(data.subarray(at, at + PIECE), { stream: at + PIECE < data.length });
        check(`${part || 'the file'} from byte ${at}`, markupText(tail + t)); // the tail: a name across the cut
        tail = t.slice(-200);
      }
    }
  };
  const digit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
  const check = (part: string, text: string) => {
    const kept = protector.size ? protector.find(text) : [];
    for (const h of m.find(text)) {
      if (kept.some((k) => k.start <= h.start && h.end <= k.end)) continue; // "Live" in "Go-Live"
      // a number inside a longer number is another number: 471100 in 14711009
      if ((digit(text[h.start]) && digit(text[h.start - 1])) || (digit(text[h.end - 1]) && digit(text[h.end]))) continue;
      leaks.push({ part: part || `line ${lineAt(text, h.start)}`, text: h.pattern.value });
      if (leaks.length > 20) return;
    }
  };
  scan('', bytes, 0);
  return leaks;
}

// Font and style names are not content: every Office theme lists Euphemia, Shruti, Latha and Kartika as
// typefaces, every Word file has a style "footer". Word 2003 XML spells w:h-ansi and w:fareast, and has wx:font.
// a theme's <a:font script="Hans" typeface="…"/>: a writing system code (ISO 15924) and a font, never a person
const FONT_ATTR = /\s(?:typeface|panose|script|w:ascii|w:hAnsi|w:h-ansi|w:eastAsia|w:fareast|w:cs|w:styleId)\s*=\s*(?:"[^"]*"|'[^']*')/g;
const FONT_ELEMENT =
  /(<(?:w:font|wx:font|w:altName|(?:\w+:)?name|(?:\w+:)?rFont|w:pStyle|w:rStyle|w:tblStyle|w:link|w:basedOn|w:next|w:lsdException)\s+(?:w:name|w:val|wx:val|val)\s*=\s*)(?:"[^"]*"|'[^']*')/g;
const FONT_CSS = /font-family\s*:(?:&quot;|&#39;|&apos;|[^;}<>\n])*/gi;

/** Blanks a match but keeps the line breaks it covers, so a hit in a flat file keeps its line number. */
const blank = (m: string) => ' ' + m.replace(/[^\n]/g, '');

/** RTF as text: escaped characters decoded, control words, the font table and binary pictures removed. */
function rtfPlain(rtf: string): string {
  return rtf
    .replace(/\{\\fonttbl(?:[^{}]|\{[^{}]*\})*\}/g, ' ')
    .replace(/\\bin(\d+) ?/g, (m, n: string) => (Number(n) > 0 ? ' ' : m))
    .replace(/\\'([0-9a-fA-F]{2})/g, (_m, h: string) => new TextDecoder('windows-1252').decode(Uint8Array.of(parseInt(h, 16))))
    .replace(/\\u(-?\d+) ?(?:\\'[0-9a-fA-F]{2}|\?)?/g, (_m, n: string) => String.fromCharCode((Number(n) + 65536) % 65536))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, ' ')
    .replace(/\\[*~_-]/g, ' ')
    .replace(/[{}]/g, ' ');
}

function withoutFonts(t: string): string {
  return t
    .replace(FONT_ATTR, blank)
    .replace(FONT_ELEMENT, (_m, head: string) => `${head}""`)
    .replace(FONT_CSS, 'font-family:');
}

/** The text of an XML or HTML part without font names and without element and attribute names
 * (a person called "Override" must not fail every Office file); before entities are decoded, so
 * "&lt;Müller&gt;" in a text stays text. */
export function markupText(t: string): string {
  if (!/^\uFEFF?\s*</.test(t)) return withoutFonts(t);
  return withoutFonts(t)
    .replace(STRUCTURE_ATTR, blank)
    .replace(INTERNAL_TARGET, blank)
    .replace(TIMESTAMP, ' ')
    .replace(/<\/?[\w:.-]+|\s[\w:.-]+(?=\s*=\s*["'])/g, blank);
}

// Package structure, not content: part names, content types and namespaces ("/word/footer1.xml" must not match a person "Footer").
const STRUCTURE_ATTR = /\s(?:ContentType|PartName|Extension|Type|xmlns(?::[\w.-]+)?|mc:Ignorable|Requires)\s*=\s*(?:"[^"]*"|'[^']*')/g;
// Relationship targets inside the package (no scheme, no @); mailto: and web links stay
const INTERNAL_TARGET = /\sTarget\s*=\s*"(?![^"]*[:@])[^"]*"/g;
// Machine timestamps (dcterms:created, w:date): a masked year 2010 is not in 2010-03-09T21:38:35Z
const TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?![\w:])/g;

// The address type of a mail address (PR_ADDRTYPE and its kin) is never part of one.
const ADDRESS_TYPE_STREAM = /__substg1\.0_(?:3002|0064|0066|0075|0077|0C1E)001[EF]$/i;
const ADDRESS_TYPES = /^(?:SMTP|EX|X400|X500|MAPIPDL|FAX|NOTES|SYSTEM)$/i;

function isAddressType(path: string, content: Uint8Array): boolean {
  if (!ADDRESS_TYPE_STREAM.test(path)) return false;
  const v = (/001F$/i.test(path) ? utf16(content) : latin1(content)).replace(/\0+$/, '').trim();
  return ADDRESS_TYPES.test(v);
}

// No content in a PDF: stream data (compressed page text, pictures, embedded fonts), names (/Type, /Helvetica)
// and font family strings
const PDF_STREAM = /\bstream\r?\n[\s\S]*?\bendstream\b/g;
const PDF_NAME = /\/[^\s/<>[\]()%{}]+/g;
const PDF_FONT_FAMILY = /\/FontFamily\s*\([^)]*\)/g;

const QP_MAIL = /^content-transfer-encoding:[ \t]*quoted-printable/im;
const B64_MAIL = /^content-transfer-encoding:[ \t]*base64[ \t]*\r?$/im;
const B64_PART = /^content-transfer-encoding:[ \t]*base64[ \t]*\r?$/gim;
// pictures, sound, video and fonts, which the sweep never searches (BINARY_EXT)
const MEDIA_TYPE = /^content-type:[ \t]*(?:image|audio|video|font)\//im;
const HEADER_LINE = /^(?:[!-9;-~]+:|[ \t])/;
const BASE64_LINE = /^[A-Za-z0-9+/]*=*[ \t]*\r?$/;

/**
 * The base64 bodies of a mail's parts, with the header of each part: the header lines around
 * "Content-Transfer-Encoding: base64", then a blank line, then lines of base64 up to the next boundary.
 */
function base64Bodies(t: string): { head: string; start: number; end: number }[] {
  const out: { head: string; start: number; end: number }[] = [];
  for (const m of t.matchAll(B64_PART)) {
    if (out.length && m.index < out[out.length - 1]!.end) continue;
    // header lines before, up to the boundary or the blank line that starts the part
    let headStart = m.index;
    while (headStart > 0) {
      const prev = t.lastIndexOf('\n', headStart - 2) + 1;
      if (!HEADER_LINE.test(t.slice(prev, headStart))) break;
      headStart = prev;
    }
    // header lines after, then the blank line
    let at = t.indexOf('\n', m.index) + 1;
    while (at > 0 && at < t.length) {
      const eol = t.indexOf('\n', at);
      const line = t.slice(at, eol < 0 ? t.length : eol);
      at = eol < 0 ? t.length : eol + 1;
      if (/^\r?$/.test(line)) break;
      if (!HEADER_LINE.test(line)) {
        at = -1;
        break;
      }
    }
    if (at <= 0 || at >= t.length) continue;
    // the body: lines of base64, up to the first line that is none (the boundary, or the end of the mail)
    const start = at;
    let end = at;
    while (end < t.length) {
      const eol = t.indexOf('\n', end);
      const line = t.slice(end, eol < 0 ? t.length : eol);
      if (!line.trim() || !BASE64_LINE.test(line)) break;
      end = eol < 0 ? t.length : eol + 1;
    }
    if (end > start) out.push({ head: t.slice(headStart, start), start, end });
  }
  return out;
}

/** The file name a part's header gives, for the place of a hit and for the media it never searches. */
function partName(head: string): string | undefined {
  const v = /\b(?:file)?name\*?(?:\*\d+\*?)?=[ \t]*(?:"([^"\r\n]*)"|([^;\s]+))/i.exec(head);
  const name = v?.[1] ?? v?.[2];
  // an encoded name (=?UTF-8?Q?…?=) would only make the place harder to read: the line says it
  if (!name || name.includes('=?')) return undefined;
  return name.replace(/^[\w-]*'[\w-]*'/, '').replace(/[/\\]/g, '_') || undefined;
}

/** Soft line breaks removed and =XX runs decoded as UTF-8 (Windows-1252 where that fails). */
function quotedPrintableText(t: string): string {
  return t
    .replace(/=\r?\n/g, '')
    .replace(/(?:=[0-9A-Fa-f]{2})+/g, (run) => {
      const bytes = Uint8Array.from(run.slice(1).split('='), (h) => parseInt(h, 16));
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return latin1(bytes);
      }
    });
}

const ESCAPED = /%[0-9A-Fa-f]{2}/;

/** %XX runs decoded as UTF-8 (Windows-1252 where that fails). */
function percentText(t: string): string {
  return t.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = Uint8Array.from(run.slice(1).split('%'), (h) => parseInt(h, 16));
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return latin1(bytes);
    }
  });
}

function lineAt(text: string, at: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

function utf16(b: Uint8Array): string {
  return new TextDecoder('utf-16le').decode(b.length % 2 ? b.subarray(0, b.length - 1) : b);
}

function latin1(b: Uint8Array): string {
  return new TextDecoder('windows-1252').decode(b);
}
