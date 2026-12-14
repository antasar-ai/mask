// Page text from PDFium, as segments: one per text block. PDFium gives characters in reading order with
// generated line breaks and spaces; lines are split at those breaks and at wide gaps (table cells, columns),
// and neighbouring lines of one paragraph form a block. A line that wraps onto the next is joined to it with a
// space, so an IBAN, phone number or name broken by the line wrap reads as one; other lines are joined with
// '\n'. Every character keeps its quad, baseline origin, size and colour, so an edit can be mapped back to the
// glyphs it covers.
//
// Coordinates are page space with y pointing down: PDF user space with y negated. Quads are [ul, ur, ll, lr]
// in the glyph's own upright frame, so "up" for a line of direction (dx, dy) is (dy, -dx).

import { f32, type Pdfium, u32, withMem } from './pdfium.ts';

export type Quad = [number, number, number, number, number, number, number, number];

export interface PdfChar {
  /** One UTF-16 code unit per character, so block offsets map 1:1 to characters. */
  c: string;
  quad: Quad;
  /** Baseline origin in page space. */
  x: number;
  y: number;
  size: number;
  color: number[];
  /** Drawn with text render mode 3 (invisible), e.g. an OCR layer over a scanned page. */
  invisible: boolean;
}

export interface PdfLine {
  /** Writing direction as a unit vector in page space. */
  dir: [number, number];
  chars: PdfChar[];
}

export interface PdfBlock {
  lines: PdfLine[];
  /** Lines joined by one separator character each: ' ' where a line wraps onto the next, else '\n'. */
  text: string;
}

export interface PdfText {
  blocks: PdfBlock[];
  /** Non-whitespace characters. */
  chars: number;
  images: number;
}

const SPACE = /\s/;
const GEOMETRY_BYTES = 132; // EPDF_PAGE_CHAR_GEOMETRY
const TEXT_RENDER_INVISIBLE = 3;
const FPDF_PAGEOBJ_IMAGE = 3;
const FPDF_PAGEOBJ_FORM = 5;

export function isSpace(c: string): boolean {
  return SPACE.test(c);
}

/** Image objects drawn by the page, inside form objects too: they tell a scanned page from an empty one. */
export function countImages(p: Pdfium, page: number): number {
  const visit = (count: number, get: (i: number) => number, depth: number): number => {
    let n = 0;
    for (let i = 0; i < count; i++) {
      const obj = get(i);
      const type = p.call('FPDFPageObj_GetType', obj);
      if (type === FPDF_PAGEOBJ_IMAGE) n++;
      else if (type === FPDF_PAGEOBJ_FORM && depth < 16) n += visit(p.call('FPDFFormObj_CountObjects', obj), (k) => p.call('FPDFFormObj_GetObject', obj, k), depth + 1);
    }
    return n;
  };
  return visit(p.call('FPDFPage_CountObjects', page), (i) => p.call('FPDFPage_GetObject', page, i), 0);
}

/** The characters of a text page, in PDFium's order; null marks a line break. */
function rawChars(p: Pdfium, tp: number): (PdfChar | null)[] {
  const n = p.call('FPDFText_CountChars', tp);
  if (n <= 0) return [];
  const out: (PdfChar | null)[] = [];
  withMem(p, n * GEOMETRY_BYTES + 48, (buf) => {
    const got = p.call('EPDFText_GetPageGeometry', tp, 0, n, buf);
    const scratch = buf + n * GEOMETRY_BYTES;
    let prev: PdfChar | undefined;
    for (let i = 0; i < got; i++) {
      const code = p.call('FPDFText_GetUnicode', tp, i);
      const c = String.fromCharCode(code);
      const generated = p.call('FPDFText_IsGenerated', tp, i) === 1;
      if (c === '\r' || c === '\n') {
        out.push(null);
        prev = undefined;
        continue;
      }
      if (generated) {
        // a space PDFium inserted for a gap: no glyph, placed at the end of the previous character
        if (prev && !isSpace(prev.c)) {
          const q = prev.quad;
          out.push({ c: ' ', quad: [q[2], q[3], q[2], q[3], q[6], q[7], q[6], q[7]], x: q[6], y: prev.y, size: prev.size, color: prev.color, invisible: prev.invisible });
        }
        continue;
      }
      const g = buf + i * GEOMETRY_BYTES;
      const flags = u32(p, g, 30);
      // loose quad (slots 8-15) when valid, else the loose box (slots 0-3: left, top, right, bottom)
      const q: number[] =
        flags & 2
          ? [8, 9, 10, 11, 12, 13, 14, 15].map((k) => f32(p, g, k))
          : [f32(p, g, 0), f32(p, g, 1), f32(p, g, 2), f32(p, g, 1), f32(p, g, 0), f32(p, g, 3), f32(p, g, 2), f32(p, g, 3)];
      const quad = q.map((v, k) => (k % 2 ? -v : v)) as Quad;
      const [a, b, cc, d] = [24, 25, 26, 27].map((k) => f32(p, g, k)) as [number, number, number, number];
      const size = f32(p, g, 32) * Math.sqrt(Math.abs(a * d - b * cc));
      p.call('FPDFText_GetCharOrigin', tp, i, scratch, scratch + 8);
      const view = new DataView(p.m.HEAPU8.buffer, scratch, 16);
      const x = view.getFloat64(0, true);
      const y = -view.getFloat64(8, true);
      p.call('FPDFText_GetFillColor', tp, i, scratch, scratch + 4, scratch + 8, scratch + 12);
      const color = [0, 1, 2].map((k) => u32(p, scratch, k) / 255);
      const obj = p.call('FPDFText_GetTextObject', tp, i);
      const invisible = obj !== 0 && p.call('FPDFTextObj_GetTextRenderMode', obj) === TEXT_RENDER_INVISIBLE;
      const ch: PdfChar = { c, quad, x, y, size: size > 0 ? size : Math.hypot(quad[0] - quad[4], quad[1] - quad[5]), color, invisible };
      out.push(ch);
      prev = ch;
    }
  });
  return out;
}

const along = (dir: [number, number], x: number, y: number) => x * dir[0] + y * dir[1];
const leftEdge = (dir: [number, number], q: Quad) => Math.min(along(dir, q[0], q[1]), along(dir, q[4], q[5]));
const rightEdge = (dir: [number, number], q: Quad) => Math.max(along(dir, q[2], q[3]), along(dir, q[6], q[7]));

function dirOf(ch: PdfChar): [number, number] {
  const dx = ch.quad[2] - ch.quad[0];
  const dy = ch.quad[3] - ch.quad[1];
  const len = Math.hypot(dx, dy);
  return len > 1e-6 ? [dx / len, dy / len] : [1, 0];
}

/**
 * Lines: PDFium's line breaks, plus a break wherever the next character turns, drops to another baseline, or
 * starts more than three font sizes after the previous one (the next table cell or column).
 */
function splitLines(chars: (PdfChar | null)[]): PdfLine[] {
  const lines: PdfLine[] = [];
  let cur: PdfLine | undefined;
  let last: PdfChar | undefined;
  const end = () => {
    // a line ends with no generated space of its own
    while (cur && cur.chars.length && isSpace(cur.chars[cur.chars.length - 1]!.c) && cur.chars[cur.chars.length - 1]!.quad[0] === cur.chars[cur.chars.length - 1]!.quad[2]) cur.chars.pop();
    if (cur && cur.chars.some((c) => !isSpace(c.c))) lines.push(cur);
    cur = undefined;
    last = undefined;
  };
  for (const ch of chars) {
    if (!ch) {
      end();
      continue;
    }
    if (cur && last && !isSpace(ch.c)) {
      const dir = cur.dir;
      const size = Math.max(last.size, ch.size) || 1;
      const gap = leftEdge(dir, ch.quad) - rightEdge(dir, last.quad);
      const drop = Math.abs((ch.y - last.y) * dir[0] - (ch.x - last.x) * dir[1]);
      const d = dirOf(ch);
      if (gap > 3 * size || gap < -2 * size || drop > 0.6 * size || d[0] * dir[0] + d[1] * dir[1] < 0.99) end();
    }
    if (!cur) {
      if (isSpace(ch.c)) continue;
      cur = { dir: dirOf(ch), chars: [] };
    }
    cur.chars.push(ch);
    if (!isSpace(ch.c)) last = ch;
  }
  end();
  return lines;
}

function lineBox(l: PdfLine): { left: number; right: number; base: number; size: number } {
  const ink = l.chars.filter((c) => !isSpace(c.c));
  const first = ink[0]!;
  const lastC = ink[ink.length - 1]!;
  const size = Math.max(...ink.map((c) => c.size)) || 1;
  return { left: leftEdge(l.dir, first.quad), right: rightEdge(l.dir, lastC.quad), base: along([l.dir[1], -l.dir[0]], first.x, first.y), size };
}

/** Consecutive lines of one paragraph: same direction, the next baseline down, overlapping along the line. */
function groupBlocks(lines: PdfLine[]): PdfLine[][] {
  const blocks: PdfLine[][] = [];
  let cur: PdfLine[] = [];
  let prev: ReturnType<typeof lineBox> | undefined;
  for (const l of lines) {
    const box = lineBox(l);
    const p = cur[cur.length - 1];
    let joins = false;
    if (p && prev) {
      const sameDir = p.dir[0] * l.dir[0] + p.dir[1] * l.dir[1] > 0.99;
      // baselines measured against "up": the next line of a paragraph lies below, at a line's distance
      const drop = prev.base - box.base;
      const size = Math.max(prev.size, box.size);
      const overlap = Math.min(prev.right, box.right) - Math.max(prev.left, box.left);
      joins = sameDir && drop > 0.6 * size && drop < 2.5 * size && overlap > -size && Math.abs(prev.size - box.size) < 0.25 * size;
    }
    if (!joins && cur.length) {
      blocks.push(cur);
      cur = [];
    }
    cur.push(l);
    prev = box;
  }
  if (cur.length) blocks.push(cur);
  return blocks;
}

const HYPHENS = new Set(['-', '­', '‐', '‑']);

function blockText(lines: PdfLine[]): string {
  const right = lines.length > 1 ? blockRight(lines) : 0;
  let text = '';
  lines.forEach((l, i) => {
    if (i > 0) text += separator(lines[i - 1]!, l, right);
    for (const ch of l.chars) text += ch.c;
  });
  return text;
}

/** Right edge of the block's text along the first line's direction. */
function blockRight(lines: PdfLine[]): number {
  const dir = lines[0]!.dir;
  let right = -Infinity;
  for (const l of lines) {
    const last = l.chars[l.chars.length - 1];
    if (last && l.dir[0] * dir[0] + l.dir[1] * dir[1] > 0.99) right = Math.max(right, rightEdge(dir, last.quad));
  }
  return right;
}

/**
 * ' ' when the next line continues this one after a line wrap: same direction, the next baseline, no space
 * or hyphen at the break, and the next line's first word would not have fitted at the end of this one.
 */
function separator(prev: PdfLine, next: PdfLine, right: number): string {
  const a = prev.chars[prev.chars.length - 1];
  const b = next.chars[0];
  if (!a || !b || isSpace(a.c) || isSpace(b.c) || HYPHENS.has(a.c)) return '\n';
  const dir = prev.dir;
  if (next.dir[0] * dir[0] + next.dir[1] * dir[1] < 0.99) return '\n';
  const size = Math.max(a.size, b.size) || 1;
  // distance to the next baseline, measured against the glyphs' up direction
  const drop = (b.y - a.y) * dir[0] - (b.x - a.x) * dir[1];
  if (drop < 0.6 * size || drop > 2.5 * size) return '\n';
  let end = 0;
  while (end + 1 < next.chars.length && !isSpace(next.chars[end + 1]!.c)) end++;
  const word = rightEdge(dir, next.chars[end]!.quad) - leftEdge(dir, b.quad);
  const gap = right - rightEdge(dir, a.quad);
  return gap < word + 0.5 * size ? ' ' : '\n';
}

/** Text of the page's content (annotations and form fields are read from their objects). */
export function pageText(p: Pdfium, page: number): PdfText {
  const tp = p.call('FPDFText_LoadPage', page);
  if (!tp) throw new Error('The page text cannot be read');
  let chars: (PdfChar | null)[];
  try {
    chars = rawChars(p, tp);
  } finally {
    p.call('FPDFText_ClosePage', tp);
  }
  return textOf(chars, countImages(p, page));
}

export function textOf(chars: (PdfChar | null)[], images: number): PdfText {
  const blocks = groupBlocks(splitLines(chars)).map((lines) => ({ lines, text: blockText(lines) }));
  let n = 0;
  for (const b of blocks) for (const l of b.lines) for (const ch of l.chars) if (!isSpace(ch.c)) n++;
  return { blocks, chars: n, images };
}

/** Whether PDFium found characters it cannot map to Unicode (a font whose letters read as other letters). */
export function unicodeErrors(p: Pdfium, page: number): number {
  const tp = p.call('FPDFText_LoadPage', page);
  if (!tp) return 0;
  try {
    const n = p.call('FPDFText_CountChars', tp);
    let errors = 0;
    for (let i = 0; i < n; i++) if (p.call('FPDFText_HasUnicodeMapError', tp, i) === 1) errors++;
    return errors;
  } finally {
    p.call('FPDFText_ClosePage', tp);
  }
}

/** The characters of block text [start, end), split per line. Offsets of line separators are skipped. */
export function charsInRange(block: PdfBlock, start: number, end: number): { line: PdfLine; chars: PdfChar[] }[] {
  const out: { line: PdfLine; chars: PdfChar[] }[] = [];
  let off = 0;
  for (const line of block.lines) {
    const len = line.chars.length;
    const a = Math.max(start, off);
    const b = Math.min(end, off + len);
    if (a < b) out.push({ line, chars: line.chars.slice(a - off, b - off) });
    off += len + 1;
    if (off > end) break;
  }
  return out;
}
