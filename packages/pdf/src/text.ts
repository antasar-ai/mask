// Structured text from MuPDF: one segment per text block. A line that wraps onto the next is joined to it
// with a space, so an IBAN, phone number or name broken by the line wrap reads as one; other lines are
// joined with '\n'. Every character keeps its quad, baseline origin, size and colour, so an edit can be
// mapped back to the glyphs it covers.

import type * as Mupdf from 'mupdf';
import type { MuPDF } from './mupdf.ts';

/**
 * clip=no: text outside the media box or under a clip path is still text in the file, so it is
 * extracted (and redacted) like visible text. preserve-images: image blocks tell scans from empty pages.
 */
export const STEXT_OPTIONS = 'preserve-images,clip=no';

export interface PdfChar {
  /** One UTF-16 code unit per character, so block offsets map 1:1 to characters. */
  c: string;
  quad: Mupdf.Quad;
  /** Baseline origin in page space (MuPDF's y-down coordinates). */
  x: number;
  y: number;
  size: number;
  color: number[];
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

/** Lets a WebAssembly trap through a catch block that handles ordinary MuPDF errors. */
export function rethrowTrap(e: unknown): void {
  if (e instanceof WebAssembly.RuntimeError) throw e;
}

export function isSpace(c: string): boolean {
  return SPACE.test(c);
}

export function walkText(st: Mupdf.StructuredText): PdfText {
  const blocks: PdfBlock[] = [];
  let lines: PdfLine[] = [];
  let line: PdfLine | undefined;
  let chars = 0;
  let images = 0;
  st.walk({
    onImageBlock() {
      images++;
    },
    beginTextBlock() {
      lines = [];
    },
    beginLine(_bbox, _wmode, dir) {
      const len = Math.hypot(dir[0], dir[1]) || 1;
      line = { dir: [dir[0] / len, dir[1] / len], chars: [] };
      lines.push(line);
    },
    onChar(c, origin, font, size, quad, color) {
      // The walker wraps each character's font in a new handle; free it now rather than at GC time.
      font.destroy();
      if (!line) return;
      line.chars.push({ c, quad, x: origin[0], y: origin[1], size, color: color as number[] });
      if (!isSpace(c)) chars++;
    },
    endLine() {
      line = undefined;
    },
    endTextBlock() {
      blocks.push({ lines, text: blockText(lines) });
    },
  });
  return { blocks, chars, images };
}

const HYPHENS = new Set(['-', '\u00ad', '\u2010', '\u2011']);

function blockText(lines: PdfLine[]): string {
  const right = lines.length > 1 ? blockRight(lines) : 0;
  let text = '';
  lines.forEach((l, i) => {
    if (i > 0) text += separator(lines[i - 1]!, l, right);
    for (const ch of l.chars) text += ch.c;
  });
  return text;
}

const along = (dir: [number, number], x: number, y: number) => x * dir[0] + y * dir[1];
const leftEdge = (dir: [number, number], q: Mupdf.Quad) => Math.min(along(dir, q[0], q[1]), along(dir, q[4], q[5]));
const rightEdge = (dir: [number, number], q: Mupdf.Quad) => Math.max(along(dir, q[2], q[3]), along(dir, q[6], q[7]));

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

/** Text of the page's content streams only. Annotations and form fields are read from their objects. */
export function pageText(mu: MuPDF, page: Mupdf.PDFPage): PdfText {
  const list = new mu.DisplayList(page.getBounds());
  try {
    const dev = new mu.DisplayListDevice(list);
    try {
      page.runPageContents(dev, mu.Matrix.identity);
      dev.close();
    } finally {
      dev.destroy();
    }
    return listText(list);
  } finally {
    list.destroy();
  }
}

export function listText(list: Mupdf.DisplayList): PdfText {
  const st = list.toStructuredText(STEXT_OPTIONS);
  try {
    return walkText(st);
  } finally {
    st.destroy();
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
