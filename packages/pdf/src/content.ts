// Workarounds for MuPDF's content filter, which redaction uses. Both rewrites draw the same page:
//
// 1. After `tx ty TD` the filter does not set the text leading, so a later `'` or `"` (move to next line
//    and show) moves by zero, lines land on top of each other and glyphs to remove there are missed.
//    Spelling the leading out as `-ty TL` after each TD keeps the filter right.
// 2. When it removes glyphs from a TJ array, the filter leaves out the advance of the first removed glyph
//    (and scales by the horizontal scaling twice), so the rest of the line moves. Its Tj path places the
//    rest of the line correctly. `[(a) -50 (b)] TJ` is drawn the same as `(a) Tj [-50] TJ (b) Tj`.

import type * as Mupdf from 'mupdf';
import { rethrowTrap } from './text.ts';

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set('()<>[]{}/%'.split('').map((c) => c.charCodeAt(0)));
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;

type Kind = 'num' | 'str' | 'name' | 'op' | '[' | ']' | 'other';
interface Tok {
  kind: Kind;
  start: number;
  end: number;
}

function skipString(s: string, i: number): number {
  let depth = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') i++;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return s.length;
}

/** Skips inline image data after the ID operator: up to whitespace, "EI", whitespace or end. */
function skipInlineImage(s: string, i: number): number {
  const re = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
  re.lastIndex = i;
  const m = re.exec(s);
  return m ? m.index + m[0].length : s.length;
}

function tokenize(s: string): Tok[] {
  const toks: Tok[] = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    const code = s.charCodeAt(i);
    if (WS.has(code)) {
      i++;
      continue;
    }
    const c = s[i];
    const start = i;
    if (c === '%') {
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      continue;
    }
    if (DELIM.has(code)) {
      let kind: Kind = 'other';
      if (c === '(') {
        i = skipString(s, i);
        kind = 'str';
      } else if (c === '<' && s[i + 1] !== '<') {
        const close = s.indexOf('>', i);
        i = close < 0 ? n : close + 1;
        kind = 'str';
      } else if (c === '/') {
        i++;
        while (i < n && !WS.has(s.charCodeAt(i)) && !DELIM.has(s.charCodeAt(i))) i++;
        kind = 'name';
      } else if (c === '[' || c === ']') {
        i++;
        kind = c;
      } else i += (c === '<' || c === '>') && s[i + 1] === c ? 2 : 1;
      toks.push({ kind, start, end: i });
      continue;
    }
    while (i < n && !WS.has(s.charCodeAt(i)) && !DELIM.has(s.charCodeAt(i))) i++;
    const word = s.slice(start, i);
    toks.push({ kind: NUMBER.test(word) ? 'num' : 'op', start, end: i });
    if (word === 'ID') {
      i = skipInlineImage(s, i);
      toks.push({ kind: 'other', start: start + 2, end: i });
    }
  }
  return toks;
}

/**
 * Returns the content with both rewrites applied, or undefined when nothing changes:
 * `-ty TL` after every `tx ty TD` when the content uses `'` or `"`, and every TJ array split into Tj
 * strings and number-only TJ arrays.
 */
export function normalizeText(s: string): string | undefined {
  const toks = tokenize(s);
  const text = (t: Tok) => s.slice(t.start, t.end);
  const quotes = toks.some((t) => t.kind === 'op' && (text(t) === "'" || text(t) === '"'));
  const edits: { start: number; end: number; text: string }[] = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.kind === 'op' && quotes && text(t) === 'TD' && toks[k - 1]?.kind === 'num' && toks[k - 2]?.kind === 'num') {
      const ty = text(toks[k - 1]!).replace(/^\+/, '');
      edits.push({ start: t.end, end: t.end, text: ` ${ty.startsWith('-') ? ty.slice(1) : `-${ty}`} TL` });
      continue;
    }
    if (t.kind !== '[') continue;
    let j = k + 1;
    while (j < toks.length && (toks[j]!.kind === 'num' || toks[j]!.kind === 'str')) j++;
    const close = toks[j];
    const op = toks[j + 1];
    if (close?.kind !== ']' || op?.kind !== 'op' || text(op) !== 'TJ') continue;
    const parts: string[] = [];
    let nums: string[] = [];
    let strings = 0;
    for (let e = k + 1; e < j; e++) {
      const el = toks[e]!;
      if (el.kind === 'num') {
        nums.push(text(el));
        continue;
      }
      if (nums.length) parts.push(`[${nums.join(' ')}] TJ`);
      nums = [];
      parts.push(`${text(el)} Tj`);
      strings++;
    }
    if (nums.length) parts.push(`[${nums.join(' ')}] TJ`);
    if (strings > 0) edits.push({ start: t.start, end: op.end, text: parts.join(' ') });
    k = j + 1;
  }
  if (edits.length === 0) return undefined;
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += s.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + s.slice(at);
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

function rewriteStream(stream: Mupdf.PDFObject): void {
  if (!stream.isStream()) return;
  let src: string;
  try {
    const buf = stream.readStream();
    src = latin1(buf.asUint8Array());
    buf.destroy();
  } catch (e) {
    rethrowTrap(e);
    return; // undecodable: left to the redaction filter as it is
  }
  const out = normalizeText(src);
  if (out !== undefined) stream.writeStream(Uint8Array.from(out, (ch) => ch.charCodeAt(0)));
}

/** Applies normalizeText to a page's content streams and the form XObjects it draws. */
export function normalizePage(page: Mupdf.PDFPage): void {
  const obj = page.getObject();
  const contents = obj.get('Contents');
  if (contents.isArray()) contents.forEach((s) => rewriteStream(s));
  else rewriteStream(contents);
  const seen = new Set<number>();
  const visit = (res: Mupdf.PDFObject) => {
    const xobjects = res.isDictionary() ? res.get('XObject') : res;
    if (!xobjects.isDictionary()) return;
    xobjects.forEach((x) => {
      if (!x.isIndirect() || seen.has(x.asIndirect())) return;
      seen.add(x.asIndirect());
      const sub = x.get('Subtype');
      if (!sub.isName() || sub.asName() !== 'Form') return;
      rewriteStream(x);
      visit(x.get('Resources'));
    });
  };
  visit(obj.getInheritable('Resources'));
}
