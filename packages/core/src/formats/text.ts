// Plain text and Markdown, plus the shared helpers of the text family:
// decoding with a faithful way back, splicing changed spans, and spreading edits over several pieces.

import { applyEdits, distributeEdits, SkipFileError } from '../types.ts';
import type { Edit, FormatHandler, HandlerContext, Rewrite, SegmentContext, VerifyResult } from '../types.ts';
import { decodeBytes, encode1252, encodeString, extOf, startsWithBytes } from './encoding.ts';
import type { DecodedText, TextEncodingName } from './encoding.ts';

// ---------------------------------------------------------------------------------------------
// Shared helpers

/** A replacement of src[start, end) in a decoded file. */
export interface Splice {
  start: number;
  end: number;
  text: string;
}

export function applySplices(src: string, splices: Splice[]): string {
  if (splices.length === 0) return src;
  const sorted = [...splices].sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const s of sorted) {
    if (s.start < at) throw new RangeError(`overlapping splice at ${s.start}`);
    out += src.slice(at, s.start) + s.text;
    at = s.end;
  }
  return out + src.slice(at);
}

/** Returns the input itself when nothing changed, so a file without edits stays byte-identical. */
export function finishText(input: Uint8Array, ctx: HandlerContext, dec: DecodedText, splices: Splice[]): Uint8Array {
  if (ctx.mode === 'scan' || splices.length === 0) return input;
  const text = applySplices(dec.text, splices);
  if (text === dec.text) return input;
  return encodeString(text, dec.encoding, dec.bom);
}

/**
 * Normalises CR LF and CR to '\n' for the segment.
 * eol is the line break the text uses most, for line breaks inside replacements.
 */
export function normalizeEol(raw: string): { text: string; eol: string } {
  if (raw.indexOf('\r') < 0) return { text: raw, eol: '\n' };
  let crlf = 0;
  let cr = 0;
  let lf = 0;
  for (let i = raw.indexOf('\r'); i >= 0 && i < raw.length; i = raw.indexOf('\r', i + 1)) {
    if (raw.charCodeAt(i + 1) === 10) {
      crlf++;
      i++;
    } else cr++;
  }
  for (let i = raw.indexOf('\n'); i >= 0; i = raw.indexOf('\n', i + 1)) lf++;
  lf -= crlf;
  const eol = crlf >= lf && crlf >= cr ? '\r\n' : cr > lf ? '\r' : '\n';
  return { text: raw.replace(/\r\n?/g, '\n'), eol };
}

/** rawOffsets(raw)[i] is the raw offset of offset i in normalizeEol(raw).text (built only when there are edits). */
function rawOffsets(raw: string): Int32Array {
  const map = new Int32Array(raw.length + 1);
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    map[n++] = i;
    if (raw.charCodeAt(i) === 13 && raw.charCodeAt(i + 1) === 10) i++;
  }
  map[n] = raw.length;
  return map;
}

/**
 * Calls rewrite with the raw text normalised to '\n' line breaks and returns the new raw text,
 * or undefined when the segment stays as it is. `encode` turns inserted text into raw text (escaping).
 */
export function rewriteRaw(
  rewrite: Rewrite,
  raw: string,
  loc: string,
  ctx: SegmentContext,
  encode: (s: string) => string = (s) => s,
  eol?: string,
): string | undefined {
  if (!/\S/.test(raw)) return undefined;
  const n = normalizeEol(raw);
  const edits = rewrite({ text: n.text, loc, ctx });
  if (!edits || edits.length === 0) return undefined;
  const lb = eol ?? n.eol;
  const map = n.text === raw ? undefined : rawOffsets(raw);
  const rawEdits: Edit[] = edits.map((e) => ({
    start: map ? map[e.start]! : e.start,
    end: map ? map[e.end]! : e.end,
    text: encode(lb === '\n' ? e.text : e.text.replace(/\r\n|\r|\n/g, lb)),
  }));
  const out = applyEdits(raw, rawEdits);
  return out === raw ? undefined : out;
}

/** For decoded values (no raw form): calls rewrite and returns the new value, or undefined. */
export function rewriteText(rewrite: Rewrite, text: string, loc: string, ctx: SegmentContext): string | undefined {
  return rewriteRaw(rewrite, text, loc, ctx, (s) => s, '\n');
}

/** Adds limits.charset 'cp1252' to every segment of a windows-1252 file. */
export function withLimits(rewrite: Rewrite, dec: DecodedText): Rewrite {
  if (dec.encoding !== 'windows-1252') return rewrite;
  return (seg) => rewrite({ ...seg, ctx: { ...seg.ctx, limits: { ...seg.ctx.limits, charset: 'cp1252' } } });
}

/** Whether the encoding can hold the character; markup handlers write numeric references otherwise. */
export function representable(ch: string, encoding: TextEncodingName): boolean {
  if (encoding !== 'windows-1252') return true;
  if (ch === '?') return true;
  return ch.length === 1 && encode1252(ch)[0] !== 0x3f;
}

export interface Piece {
  text: string;
  /** False for text the segment shows but the file does not hold as text, e.g. a line break for <br>. */
  editable: boolean;
}

/**
 * Spreads edits on the concatenated text of several pieces back onto the pieces (see distributeEdits);
 * pieces that are not editable stay as they are. Returns the new text of every piece.
 */
export function editPieces(pieces: readonly Piece[], edits: readonly Edit[]): string[] {
  let pos = 0;
  const spans = pieces.map((p) => ({ start: pos, end: (pos += p.text.length), editable: p.editable }));
  const local = distributeEdits(spans, edits, (p) => p.editable);
  return pieces.map((p, i) => (p.editable ? applyEdits(p.text, local.get(i)) : p.text));
}

export interface Line {
  /** Offset of the first character. */
  start: number;
  /** Offset after the last character, before the line break. */
  end: number;
  /** Offset after the line break. */
  next: number;
  text: string;
}

export function splitLines(src: string, from = 0, to = src.length): Line[] {
  const lines: Line[] = [];
  let i = from;
  while (i < to) {
    let j = i;
    while (j < to && src[j] !== '\n' && src[j] !== '\r') j++;
    let next = j;
    if (src[j] === '\r' && src[j + 1] === '\n') next = j + 2;
    else if (j < to) next = j + 1;
    lines.push({ start: i, end: j, next, text: src.slice(i, j) });
    i = next;
  }
  return lines;
}

export const MAX_TEXT_BYTES = 50 * 1024 * 1024;

export function checkSize(input: Uint8Array): void {
  if (input.length > MAX_TEXT_BYTES) throw new SkipFileError('too-large', 'Text file larger than 50 MB');
}

/** Verify for text formats: the bytes decode. Handlers add their own structural checks. */
/** Text has no structure that masking can break (any bytes decode); leaks are found by the re-scan. */
export function verifyDecodes(_output: Uint8Array): VerifyResult {
  return { ok: true, problems: [] };
}

// ---------------------------------------------------------------------------------------------
// Plain text and Markdown

const TEXT_EXTS = new Set(['txt', 'text', 'log', 'md', 'markdown', 'mdown', 'mkd']);
const MD_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd']);

/** Blocks longer than this are split into lines, so a log file without blank lines is not one huge segment. */
const MAX_BLOCK_LINES = 60;
const MAX_BLOCK_CHARS = 8000;

const isBlank = (l: Line) => !/\S/.test(l.text);
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

interface Emitter {
  rewrite: Rewrite;
  splices: Splice[];
  src: string;
  n: number;
}

function emitParagraph(em: Emitter, lines: Line[]): void {
  if (lines.length === 0) return;
  const first = lines[0]!;
  const last = lines[lines.length - 1]!;
  if (lines.length > 1 && (lines.length > MAX_BLOCK_LINES || last.end - first.start > MAX_BLOCK_CHARS)) {
    for (const l of lines) emitParagraph(em, [l]);
    return;
  }
  const text = em.src.slice(first.start, last.end);
  const out = rewriteRaw(em.rewrite, text, `#p${++em.n}`, { kind: 'paragraph' });
  if (out !== undefined) em.splices.push({ start: first.start, end: last.end, text: out });
}

interface CellSpan {
  start: number;
  end: number;
  text: string;
}

/** Cells of a Markdown table row, trimmed, with offsets into the file. */
function tableCells(line: Line): CellSpan[] {
  const t = line.text;
  let a = 0;
  let b = t.length;
  while (a < b && /\s/.test(t[a]!)) a++;
  while (b > a && /\s/.test(t[b - 1]!)) b--;
  if (t[a] === '|') a++;
  if (b > a && t[b - 1] === '|' && t[b - 2] !== '\\') b--;
  const cells: CellSpan[] = [];
  let cs = a;
  for (let i = a; i <= b; i++) {
    if (i === b || (t[i] === '|' && t[i - 1] !== '\\')) {
      let s = cs;
      let e = i;
      while (s < e && /\s/.test(t[s]!)) s++;
      while (e > s && /\s/.test(t[e - 1]!)) e--;
      cells.push({ start: line.start + s, end: line.start + e, text: t.slice(s, e) });
      cs = i + 1;
    }
  }
  return cells;
}

/** A fixed-width text report with a header and at least two aligned rows.
 * Pass column names to the model just as in a spreadsheet. Unaligned text
 * stays together as prose. Leave the original whitespace and line breaks alone.
 */
function emitAligned(em: Emitter, lines: Line[], table: number): boolean {
  if (lines.length < 3) return false;
  const header = lines[0]!.text;
  const starts = [0, ...Array.from(header.matchAll(/ {2,}(?=\S)/g), (m) => m.index + m[0].length)];
  if (starts.length < 2 || starts.length > 100 || !/^\S/.test(header)) return false;
  const names = starts.map((s, i) => header.slice(s, starts[i + 1]).trim());
  if (!names.every((name) => /\p{L}/u.test(name))) return false;
  for (const line of lines) {
    for (const s of starts) {
      if (!line.text[s] || /\s/.test(line.text[s]!) || (s && line.text[s - 1] !== ' ')) return false;
    }
  }
  lines.forEach((line, row) => {
    const record = '#table' + table + '!r' + (row + 1);
    starts.forEach((s, col) => {
      const value = line.text.slice(s, starts[col + 1]).trimEnd();
      const ctx: SegmentContext = row ? { kind: 'cell', record, field: names[col]! } : { kind: 'header-cell' };
      const out = rewriteRaw(em.rewrite, value, record + 'c' + (col + 1), ctx);
      if (out !== undefined) em.splices.push({ start: line.start + s, end: line.start + s + value.length, text: out });
    });
  });
  return true;
}

function emitTable(em: Emitter, lines: Line[], tableNo: number): void {
  const header = tableCells(lines[0]!);
  const names = header.map((c) => c.text);
  const escapePipes = (s: string) => s.replace(/(?<!\\)\|/g, '\\|').replace(/[\r\n]+/g, ' ');
  const cell = (c: CellSpan, loc: string, ctx: SegmentContext) => {
    const out = rewriteRaw(em.rewrite, c.text, loc, ctx, escapePipes);
    if (out !== undefined) em.splices.push({ start: c.start, end: c.end, text: out });
  };
  header.forEach((c, i) => cell(c, `#table${tableNo}!r1c${i + 1}`, { kind: 'header-cell' }));
  for (let r = 2; r < lines.length; r++) {
    tableCells(lines[r]!).forEach((c, i) => {
      const field = names[i];
      const record = `#table${tableNo}!r${r}`;
      cell(c, `${record}c${i + 1}`, field ? { kind: 'cell', field, record } : { kind: 'cell', record });
    });
  }
}

/** YAML front matter: simple "key: value" lines and "- item" lists. Nested keys are joined with dots. */
function emitFrontMatter(em: Emitter, lines: Line[]): void {
  const stack: { indent: number; key: string }[] = [];
  let lastKey = '';
  lines.forEach((l, idx) => {
    if (/^\s*#/.test(l.text)) return;
    const m = /^(\s*)(- +)?(?:([^:#\s][^:#]*?)\s*:(?=\s|$))?\s*(.*?)\s*$/d.exec(l.text);
    if (!m || !m.indices) return;
    const indent = m[1]!.length;
    const key = m[3];
    let raw = m[4] ?? '';
    if (key !== undefined) {
      while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
      lastKey = [...stack.map((s) => s.key), key].join('.');
      if (!raw) {
        stack.push({ indent, key });
        return;
      }
    } else if (!m[2]) return;
    if (!raw || raw.startsWith('#') || raw === '|' || raw === '>' || raw === '[]' || raw === '{}') return;
    let s = l.start + m.indices[4]![0];
    let quote = '';
    if (raw.length >= 2 && (raw[0] === '"' || raw[0] === "'") && raw[raw.length - 1] === raw[0]) {
      quote = raw[0]!;
      raw = raw.slice(1, -1);
      s++;
    }
    const value = quote === '"' ? raw.replace(/\\(["\\])/g, '$1') : quote === "'" ? raw.replace(/''/g, "'") : raw;
    const ctx: SegmentContext = lastKey ? { kind: 'json-value', field: lastKey } : { kind: 'json-value' };
    const out = rewriteText(em.rewrite, value, `#frontmatter!${idx + 2}`, ctx);
    if (out === undefined) return;
    const enc = quote === '"' ? out.replace(/["\\]/g, '\\$&') : quote === "'" ? out.replace(/'/g, "''") : out;
    em.splices.push({ start: s, end: s + raw.length, text: enc });
  });
}

function processTextLike(src: string, markdown: boolean, rewrite: Rewrite): Splice[] {
  const em: Emitter = { rewrite, splices: [], src, n: 0 };
  let lines = splitLines(src);
  if (markdown && lines.length > 1 && /^---\s*$/.test(lines[0]!.text)) {
    const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l.text));
    if (close > 0) {
      emitFrontMatter(em, lines.slice(1, close));
      lines = lines.slice(close + 1);
    }
  }
  let tableNo = 0;
  let i = 0;
  while (i < lines.length) {
    if (isBlank(lines[i]!)) {
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !isBlank(lines[j]!)) j++;
    const block = lines.slice(i, j);
    if (!markdown) {
      if (emitAligned(em, block, tableNo + 1)) tableNo++;
      else emitParagraph(em, block);
    }
    else {
      let para: Line[] = [];
      let k = 0;
      while (k < block.length) {
        const l = block[k]!;
        const sep = block[k + 1];
        if (l.text.includes('|') && sep && TABLE_SEP.test(sep.text) && sep.text.includes('-')) {
          emitParagraph(em, para);
          para = [];
          let e = k + 2;
          while (e < block.length && block[e]!.text.includes('|')) e++;
          emitTable(em, block.slice(k, e), ++tableNo);
          k = e;
        } else {
          para.push(l);
          k++;
        }
      }
      emitParagraph(em, para);
    }
    i = j;
  }
  return em.splices;
}

async function processText(input: Uint8Array, ctx: HandlerContext, markdown: boolean): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input);
  if (ENCODED_MAIL.test(dec.text)) throw new SkipFileError('unsupported', 'A mail with an encoded body, saved under a name that is not .eml');
  if (!TEXT_EXTS.has(extOf(ctx.path))) {
    ctx.issue({ level: 'warn', code: 'plain-text-only', message: 'Unknown format read as plain text. Check any embedded or encoded content.' });
  }
  return finishText(input, ctx, dec, processTextLike(dec.text, markdown, withLimits(ctx.rewrite, dec)));
}

export const textHandler: FormatHandler = {
  id: 'text',
  accepts: (name) => TEXT_EXTS.has(extOf(name)),
  process: (input, ctx) => processText(input, ctx, MD_EXTS.has(extOf(ctx.path))),
  verify: async (output) => verifyDecodes(output),
};

// ---------------------------------------------------------------------------------------------
// Fallback for text files with an unknown extension

const BINARY_SIGNATURES: readonly (readonly number[])[] = [
  [0x25, 0x50, 0x44, 0x46], // %PDF
  [0x50, 0x4b, 0x03, 0x04], // ZIP
  [0x50, 0x4b, 0x05, 0x06], // empty ZIP
  [0xd0, 0xcf, 0x11, 0xe0], // OLE compound file
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0x1f, 0x8b], // gzip
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // MZ executables
  [0x7b, 0x5c, 0x72, 0x74, 0x66], // {\rtf: escapes hide the text from the checks (legacy.ts refuses it)
];

/** Whether the first bytes look like text: no NUL bytes, few control characters, valid UTF-8 or windows-1252. */
export function looksLikeText(head: Uint8Array): boolean {
  if (startsWithBytes(head, [0xff, 0xfe]) || startsWithBytes(head, [0xfe, 0xff])) {
    // UTF-16 with BOM: the other byte of ASCII characters is NUL, so check the text after decoding.
    const text = new TextDecoder(head[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(head.subarray(2, head.length - (head.length % 2)));
    return controlRatio(text) < 0.02;
  }
  if (BINARY_SIGNATURES.some((sig) => startsWithBytes(head, sig))) return false;
  let control = 0;
  for (const b of head) {
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) control++;
  }
  if (head.length && control / head.length > 0.02) return false;
  // windows-1252 decodes any byte string, so a byte string without NULs and control characters counts as text.
  return true;
}

function controlRatio(text: string): number {
  if (!text.length) return 0;
  let control = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0 || c < 0x09 || (c > 0x0d && c < 0x20)) control++;
  }
  return control / text.length;
}

// a mail saved under another name: its encoded body would be copied as it is
export const ENCODED_MAIL = /^content-transfer-encoding:[ \t]*(?:base64|quoted-printable)[ \t]*\r?$/im;

export const textFallbackHandler: FormatHandler = {
  id: 'text-fallback',
  accepts: (name, head) => !/\.(?:docx?|docm|dot[xm]?|xlsx?|xls[mrb]|xlt[xm]?|pptx?|pptm|pot[xm]?|pps[xm]?|pdf|oft|msg|antasar|one|onepkg|vsdx?|mpp|pbix)$/i.test(name) && looksLikeText(head),
  process: (input, ctx) => processText(input, ctx, false),
  verify: async (output) => verifyDecodes(output),
};
