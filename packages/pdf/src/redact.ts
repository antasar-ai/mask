// Write mode for page text: true redaction of the edited characters (PDFium takes the glyphs out of the
// content streams); draw.ts then draws the substitute in Helvetica at the original baseline. Glyph boxes of
// neighbouring lines overlap, so each character first gets a thin band through the middle of its own line
// rather than its full quad; the page text read again afterwards decides whether a wider pass is needed.

import type { Edit } from '@antasar/mask-core';
import { checkEdits } from '@antasar/mask-core';
import { type Pdfium, withMem } from './pdfium.ts';
import { charsInRange, isSpace, pageText, type PdfBlock, type PdfChar, type PdfLine, type PdfText, type Quad } from './text.ts';

export interface Draw {
  text: string;
  x: number;
  y: number;
  dir: [number, number];
  size: number;
  color: number[];
  /** Width of the removed text along the writing direction, plus slack (a following space, the line end). */
  width: number;
  invisible: boolean;
}

export interface PageEditResult {
  /** Substitutes to draw where the removed text was (draw.ts). */
  draws: Draw[];
  /** Characters removed beyond the edited ones (glyph boxes overlapping a redaction area). */
  collateral: number;
  /** Kept characters the content filter moved along their line. */
  shifted: number;
  invisible: number;
}

interface Target {
  ch: PdfChar;
  dir: [number, number];
}

interface Plan {
  targets: Target[];
  draws: Draw[];
  /** The replaced pieces of text, whitespace removed, for the final count check. */
  originals: string[];
}

/**
 * Redaction areas per pass, relative to a character's baseline frame, in units of the font size or of the
 * character box. Pass 1 is a band through the middle of the line, starting just before the glyph origin:
 * glyph boxes of neighbouring lines overlap, and some fonts report zero-width glyph boxes at the origin.
 * Later passes only run for characters that survived and grow the area, accepting collateral removal.
 */
const PASSES = [
  { left: 0.02, right: -0.08, low: 0.35, high: 0.65, pad: 0 },
  { left: 0.1, right: 0.1, low: 0, high: 1, pad: 0.05 },
  { left: 0.5, right: 0.5, low: 0, high: 1, pad: 0.3 },
] as const;

/** Advance width, ascent and descent of a character along its line's direction. */
function frame(ch: PdfChar, dir: [number, number]): { w: number; asc: number; desc: number } {
  const [dx, dy] = dir;
  const [ux, uy] = [dy, -dx]; // "up" in the y-down page space
  const q = ch.quad;
  const s = ch.size > 0 ? ch.size : 10;
  let w = (q[2] - q[0]) * dx + (q[3] - q[1]) * dy;
  if (!(w > 0.01 * s)) w = 0.5 * s;
  let asc = (q[0] - ch.x) * ux + (q[1] - ch.y) * uy;
  let desc = -((q[4] - ch.x) * ux + (q[5] - ch.y) * uy);
  if (!(asc + desc > 0.3 * s)) {
    asc = 0.8 * s;
    desc = 0.2 * s;
  }
  return { w, asc, desc };
}

function area(t: Target, pass: (typeof PASSES)[number]): Quad {
  const { ch, dir } = t;
  const [dx, dy] = dir;
  const [ux, uy] = [dy, -dx];
  const s = ch.size > 0 ? ch.size : 10;
  const { w, asc, desc } = frame(ch, dir);
  const x0 = -pass.left * s;
  const x1 = pass.right < 0 ? w * (1 + pass.right) : w + pass.right * s;
  const h = asc + desc;
  const v0 = -desc + pass.low * h - pass.pad * s;
  const v1 = -desc + pass.high * h + pass.pad * s;
  const P = (x: number, v: number) => [ch.x + dx * x + ux * v, ch.y + dy * x + uy * v];
  return [...P(x0, v1), ...P(x1, v1), ...P(x0, v0), ...P(x1, v0)] as Quad;
}

/**
 * One area per run of letters that touch on a line, not one per letter: PDFium compares every area with every glyph,
 * so its time grows with their number. A gap, a space or another height starts a new area, so nothing that is kept
 * lies in one.
 */
function areas(targets: Target[], pass: (typeof PASSES)[number]): Quad[] {
  const out: Quad[] = [];
  let prev: Target | undefined;
  for (const t of targets) {
    const q = area(t, pass);
    const run = out.at(-1);
    if (prev && run && touch(prev, t) && sameBand(run, q, t)) [run[2], run[3], run[6], run[7]] = [q[2], q[3], q[6], q[7]];
    else out.push(q);
    prev = t;
  }
  return out;
}

/** Whether b's glyph starts where a's ends, on the same line. */
function touch(a: Target, b: Target): boolean {
  if (a.dir !== b.dir) return false;
  const [dx, dy] = a.dir;
  const s = a.ch.size > 0 ? a.ch.size : 10;
  const step = (b.ch.x - a.ch.x) * dx + (b.ch.y - a.ch.y) * dy;
  return step > 0 && Math.abs(step - frame(a.ch, a.dir).w) < 0.12 * s;
}

/** Whether both areas have the same upper and lower edge, measured across the line. */
function sameBand(a: Quad, b: Quad, { dir: [dx, dy] }: Target): boolean {
  const across = (q: Quad, k: number) => q[k]! * dy - q[k + 1]! * dx;
  return Math.abs(across(a, 0) - across(b, 0)) < 0.01 && Math.abs(across(a, 4) - across(b, 4)) < 0.01;
}

/**
 * Splits a substitute over the lines an edit spans: at spaces, in proportion to the characters removed
 * per line. Without enough spaces the whole substitute goes on the first line.
 */
export function distribute(text: string, weights: number[]): string[] {
  const k = weights.length;
  if (k <= 1) return [text];
  const spaces: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === ' ') spaces.push(i);
  const out = new Array<string>(k).fill('');
  if (spaces.length < k - 1) {
    out[0] = text;
    return out;
  }
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const cuts: number[] = [];
  let acc = 0;
  let next = 0;
  for (let i = 0; i < k - 1; i++) {
    acc += weights[i]!;
    const target = (acc / total) * text.length;
    // nearest remaining space, leaving enough spaces for the cuts still to come
    let best = next;
    for (let j = next; j <= spaces.length - (k - 1 - i); j++) {
      if (Math.abs(spaces[j]! - target) < Math.abs(spaces[best]! - target)) best = j;
    }
    cuts.push(spaces[best]!);
    next = best + 1;
  }
  let from = 0;
  cuts.forEach((c, i) => {
    out[i] = text.slice(from, c);
    from = c + 1;
  });
  out[k - 1] = text.slice(from);
  return out;
}

function plan(blocks: { block: PdfBlock; edits: Edit[] }[]): Plan {
  const targets: Target[] = [];
  const draws: Draw[] = [];
  const originals: string[] = [];
  for (const { block, edits } of blocks) {
    checkEdits(block.text, edits);
    for (const e of edits) {
      if (block.text.slice(e.start, e.end) === e.text) continue;
      const parts = charsInRange(block, e.start, e.end)
        .map((p) => ({ line: p.line, chars: p.chars, ink: p.chars.filter((c) => !isSpace(c.c)) }))
        .filter((p) => p.ink.length > 0);
      if (parts.length === 0) continue;
      originals.push(block.text.slice(e.start, e.end).replace(/\s+/g, ''));
      const pieces = distribute(e.text, parts.map((p) => p.ink.length));
      parts.forEach((p, i) => {
        for (const ch of p.ink) targets.push({ ch, dir: p.line.dir });
        const piece = pieces[i]!;
        if (piece.trim()) draws.push(drawFor(p.line, p.ink, piece));
      });
    }
  }
  return { targets, draws, originals };
}

/**
 * Where a substitute goes: on the baseline, from the leftmost removed glyph edge to the rightmost one
 * along the writing direction (right-to-left text stores its characters right to left).
 */
function drawFor(line: PdfLine, ink: PdfChar[], text: string): Draw {
  const [dx, dy] = line.dir;
  const along = (x: number, y: number) => x * dx + y * dy;
  let start = ink[0]!;
  let left = Infinity;
  let right = -Infinity;
  let last = ink[ink.length - 1]!;
  for (const ch of ink) {
    const l = along(ch.quad[0], ch.quad[1]);
    const r = along(ch.quad[2], ch.quad[3]);
    if (l < left) {
      left = l;
      start = ch;
    }
    if (r > right) {
      right = r;
      last = ch;
    }
  }
  let width = right - left;
  // A substitute may run into a following space, or a little past the end of the line.
  const next = line.chars[line.chars.indexOf(last) + 1];
  if (!next) width *= 1.3;
  else if (isSpace(next.c)) width += Math.min(2 * start.size, 0.8 * Math.max(0, along(next.quad[2] - next.quad[0], next.quad[3] - next.quad[1])));
  // move the start glyph's origin back to its left edge
  const shift = left - along(start.x, start.y);
  return { text, x: start.x + dx * shift, y: start.y + dy * shift, dir: line.dir, size: start.size, color: start.color, width, invisible: start.invisible };
}

/** Non-space characters of a page, indexed by character and rounded position. */
class CharIndex {
  private cells = new Map<string, PdfChar[]>();
  constructor(text: PdfText, keep: (ch: PdfChar) => boolean = () => true) {
    for (const b of text.blocks)
      for (const l of b.lines)
        for (const ch of l.chars) {
          if (isSpace(ch.c) || !keep(ch)) continue;
          const k = `${ch.c}|${Math.round(ch.x)}|${Math.round(ch.y)}`;
          let list = this.cells.get(k);
          if (!list) this.cells.set(k, (list = []));
          list.push(ch);
        }
  }
  /** Whether a character equal to ch lies within tol of its origin. */
  has(ch: PdfChar, tol: number): boolean {
    const rx = Math.round(ch.x);
    const ry = Math.round(ch.y);
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        if (this.cells.get(`${ch.c}|${rx + i}|${ry + j}`)?.some((o) => Math.abs(o.x - ch.x) < tol && Math.abs(o.y - ch.y) < tol)) return true;
    return false;
  }
  /** Removes and returns a character equal to ch within tol of its origin. */
  take(ch: PdfChar, tol: number): PdfChar | undefined {
    const rx = Math.round(ch.x);
    const ry = Math.round(ch.y);
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++) {
        const list = this.cells.get(`${ch.c}|${rx + i}|${ry + j}`);
        const at = list?.findIndex((o) => Math.abs(o.x - ch.x) < tol && Math.abs(o.y - ch.y) < tol) ?? -1;
        if (at >= 0) return list!.splice(at, 1)[0];
      }
    return undefined;
  }
  rest(): PdfChar[] {
    return [...this.cells.values()].flat();
  }
}

const tolerance = (ch: PdfChar) => Math.max(0.5, ch.size * 0.2);

interface Diff {
  /** Edited characters still at their place. */
  left: Target[];
  /** Characters at a new place that no kept character of the same line accounts for. */
  moved: number;
  /** Kept characters that moved along their line (the content filter misplaced them). */
  shifted: number;
  /** Kept characters that disappeared. */
  collateral: number;
}

/** Distance of ch's origin from the baseline through m, along m's glyph box. */
function offBaseline(m: PdfChar, ch: PdfChar): number {
  const dx = m.quad[2] - m.quad[0];
  const dy = m.quad[3] - m.quad[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return Math.abs(ch.y - m.y);
  return Math.abs(((ch.x - m.x) * dy - (ch.y - m.y) * dx) / len);
}

/** Compares the page after redaction with the page before. */
function diff(before: PdfText, after: PdfText, targets: Target[]): Diff {
  const index = new CharIndex(after);
  const isTarget = new Set(targets.map((t) => t.ch));
  const left = targets.filter((t) => index.take(t.ch, tolerance(t.ch)) !== undefined);
  const missing: PdfChar[] = [];
  for (const b of before.blocks)
    for (const l of b.lines)
      for (const ch of l.chars) if (!isSpace(ch.c) && !isTarget.has(ch) && index.take(ch, tolerance(ch)) === undefined) missing.push(ch);
  // A character at a new place is a kept one that moved if a kept character with the same code, size
  // and baseline went missing; anything else (a removed glyph turning up elsewhere) counts as moved.
  let moved = 0;
  let shifted = 0;
  for (const ch of index.rest()) {
    const at = missing.findIndex((m) => m.c === ch.c && Math.abs(m.size - ch.size) < 0.1 && offBaseline(m, ch) < tolerance(m));
    if (at < 0) moved++;
    else {
      missing.splice(at, 1);
      shifted++;
    }
  }
  return { left, moved, shifted, collateral: missing.length };
}

/**
 * Belt and braces: no replaced piece may show up in the page text with a glyph that is not a kept glyph
 * at its old place, whatever order the text now reads in. (A piece made of kept glyphs only was there
 * before, split up in reading order, and was never edited.)
 */
function reappears(before: PdfText, after: PdfText, targets: Target[], pieces: string[]): boolean {
  const isTarget = new Set(targets.map((t) => t.ch));
  const kept = new CharIndex(before, (ch) => !isTarget.has(ch));
  const chars = after.blocks.flatMap((b) => b.lines.flatMap((l) => l.chars)).filter((ch) => !isSpace(ch.c));
  const text = chars.map((ch) => ch.c).join('');
  for (const piece of new Set(pieces)) {
    if (!piece) continue;
    for (let i = text.indexOf(piece); i >= 0; i = text.indexOf(piece, i + 1))
      if (chars.slice(i, i + piece.length).some((ch) => !kept.has(ch, tolerance(ch)))) return true;
  }
  return false;
}

/** Takes the text under the areas out of the page's content streams, form objects included, and writes the page anew. */
function redact(p: Pdfium, page: number, quads: Quad[]): void {
  withMem(p, quads.length * 32, (ptr) => {
    // page space (y down) back to PDF user space
    quads.forEach((q, i) => q.forEach((v, k) => (p.m.HEAPF32[(ptr >> 2) + i * 8 + k] = k % 2 ? -v : v)));
    if (!p.call('EPDFText_RedactInQuads', page, ptr, quads.length, 1, 0)) throw new Error('The text could not be redacted');
  });
  if (!p.call('FPDFPage_GenerateContent', page)) throw new Error('The page could not be written after redaction');
}

/**
 * Applies the edits of one page: redacts the edited characters, checks they are gone, and returns the substitutes to draw.
 * Throws when a character survives every redaction pass, so the file fails instead of leaking.
 */
export function editPage(pdfium: Pdfium, page: number, before: PdfText, blocks: { block: PdfBlock; edits: Edit[] }[]): PageEditResult {
  const p = plan(blocks);
  if (p.targets.length === 0 && p.draws.length === 0) return { draws: [], collateral: 0, shifted: 0, invisible: 0 };
  const invisible = p.draws.filter((d) => d.invisible).length;

  let collateral = 0;
  let shifted = 0;
  if (p.targets.length > 0) {
    let pending = p.targets;
    let after = before;
    let result: Diff = { left: p.targets, moved: 0, shifted: 0, collateral: 0 };
    for (const pass of PASSES) {
      redact(pdfium, page, areas(pending, pass));
      after = pageText(pdfium, page);
      result = diff(before, after, p.targets);
      pending = result.left;
      if (pending.length === 0 || result.moved > 0) break;
    }
    if (result.moved > 0) throw new Error(`Redaction moved ${result.moved} characters on the page`);
    if (pending.length > 0) throw new Error(`${pending.length} characters could not be removed`, { cause: pending.map((t) => t.ch) });
    if (reappears(before, after, p.targets, p.originals)) throw new Error('Replaced text is still on the page');
    collateral = result.collateral;
    shifted = result.shifted;
  }

  return { draws: p.draws, collateral, shifted, invisible };
}
