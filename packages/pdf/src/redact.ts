// Write mode for page text: true redaction of the edited characters, then the substitute drawn in
// Helvetica at the original baseline. MuPDF removes every glyph whose box touches a redaction area,
// and glyph boxes of neighbouring lines overlap, so each character first gets a thin band through the
// middle of its own line rather than its full quad.

import type * as Mupdf from 'mupdf';
import type { Edit } from '@antasar/mask-core';
import { encode1252 } from '@antasar/mask-core';
import type { MuPDF } from './mupdf.ts';
import { charsInRange, isSpace, pageText, type PdfBlock, type PdfChar, type PdfLine, type PdfText } from './text.ts';
import { normalizePage } from './content.ts';

/** A substitute wider than the removed text is shrunk to at least this fraction of the original size, then condensed. */
const MIN_SCALE = 0.7;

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
  /** Text drawn per substitute, as it will read back from the page (unencodable characters become '?'). */
  drawn: string[];
  /** Characters removed beyond the edited ones (glyph boxes overlapping a redaction area). */
  collateral: number;
  /** Kept characters the content filter moved along their line. */
  shifted: number;
  invisible: number;
  /** Substitute characters Helvetica cannot draw (drawn as '?'). */
  undrawable: number;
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
  const [ux, uy] = [dy, -dx]; // "up" in MuPDF's y-down page space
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

function area(t: Target, pass: (typeof PASSES)[number]): Mupdf.Quad {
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
  return [...P(x0, v1), ...P(x1, v1), ...P(x0, v0), ...P(x1, v0)] as Mupdf.Quad;
}

function quadRect(quads: Mupdf.Quad[]): Mupdf.Rect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const q of quads) {
    for (let i = 0; i < 8; i += 2) {
      x0 = Math.min(x0, q[i]!);
      x1 = Math.max(x1, q[i]!);
      y0 = Math.min(y0, q[i + 1]!);
      y1 = Math.max(y1, q[i + 1]!);
    }
  }
  return [x0, y0, x1, y1];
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

function checkEdits(text: string, edits: readonly Edit[]): void {
  let at = 0;
  for (const e of edits) {
    if (e.start < at || e.end < e.start || e.end > text.length) throw new RangeError(`bad edit ${e.start}-${e.end}`);
    at = e.end;
  }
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
  return { text, x: start.x + dx * shift, y: start.y + dy * shift, dir: line.dir, size: start.size, color: start.color, width, invisible: false };
}

/** Origins of glyphs drawn with text render mode 3 (invisible), e.g. an OCR layer over a scan. */
function invisibleGlyphs(mu: MuPDF, page: Mupdf.PDFPage): Set<string> {
  const keys = new Set<string>();
  const dev = new mu.Device({
    ignoreText(text, ctm) {
      text.walk({
        showGlyph(font, trm) {
          font.destroy();
          const x = trm[4] * ctm[0] + trm[5] * ctm[2] + ctm[4];
          const y = trm[4] * ctm[1] + trm[5] * ctm[3] + ctm[5];
          keys.add(`${Math.round(x)},${Math.round(y)}`);
        },
      });
    },
  });
  try {
    page.runPageContents(dev, mu.Matrix.identity);
    dev.close();
  } finally {
    dev.destroy();
  }
  return keys;
}

function near(keys: Set<string>, x: number, y: number): boolean {
  const rx = Math.round(x);
  const ry = Math.round(y);
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) if (keys.has(`${rx + i},${ry + j}`)) return true;
  return false;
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

function redact(page: Mupdf.PDFPage, quads: Mupdf.Quad[], mu: MuPDF): void {
  const annot = page.createAnnotation('Redact');
  annot.setQuadPoints(quads);
  annot.setRect(quadRect(quads));
  page.applyRedactions(false, mu.PDFPage.REDACT_IMAGE_NONE, mu.PDFPage.REDACT_LINE_ART_NONE, mu.PDFPage.REDACT_TEXT_REMOVE);
}

/**
 * Latin Extended-A letters of the standard Helvetica (Adobe's base-14 glyph set) that WinAnsiEncoding
 * lacks, by glyph name. They are drawn with a second Helvetica resource whose encoding lists them.
 */
const EXTRA_GLYPHS = Object.entries({
  Ā: 'Amacron', ā: 'amacron', Ă: 'Abreve', ă: 'abreve', Ą: 'Aogonek', ą: 'aogonek', Ć: 'Cacute', ć: 'cacute',
  Č: 'Ccaron', č: 'ccaron', Ď: 'Dcaron', ď: 'dcaron', Đ: 'Dcroat', đ: 'dcroat', Ē: 'Emacron', ē: 'emacron',
  Ė: 'Edotaccent', ė: 'edotaccent', Ę: 'Eogonek', ę: 'eogonek', Ě: 'Ecaron', ě: 'ecaron', Ğ: 'Gbreve', ğ: 'gbreve',
  Ģ: 'Gcommaaccent', ģ: 'gcommaaccent', Ī: 'Imacron', ī: 'imacron', Į: 'Iogonek', į: 'iogonek', İ: 'Idotaccent',
  ı: 'dotlessi', Ķ: 'Kcommaaccent', ķ: 'kcommaaccent', Ĺ: 'Lacute', ĺ: 'lacute', Ļ: 'Lcommaaccent', ļ: 'lcommaaccent',
  Ľ: 'Lcaron', ľ: 'lcaron', Ł: 'Lslash', ł: 'lslash', Ń: 'Nacute', ń: 'nacute', Ņ: 'Ncommaaccent', ņ: 'ncommaaccent',
  Ň: 'Ncaron', ň: 'ncaron', Ō: 'Omacron', ō: 'omacron', Ő: 'Ohungarumlaut', ő: 'ohungarumlaut', Ŕ: 'Racute',
  ŕ: 'racute', Ŗ: 'Rcommaaccent', ŗ: 'rcommaaccent', Ř: 'Rcaron', ř: 'rcaron', Ś: 'Sacute', ś: 'sacute',
  Ş: 'Scedilla', ş: 'scedilla', Ţ: 'Tcommaaccent', ţ: 'tcommaaccent', Ť: 'Tcaron', ť: 'tcaron', Ū: 'Umacron',
  ū: 'umacron', Ů: 'Uring', ů: 'uring', Ű: 'Uhungarumlaut', ű: 'uhungarumlaut', Ų: 'Uogonek', ų: 'uogonek',
  Ź: 'Zacute', ź: 'zacute', Ż: 'Zdotaccent', ż: 'zdotaccent', Ș: 'Scommaaccent', ș: 'scommaaccent',
});
/** Code in the second font: 1 + index. */
const EXTRA_CODE = new Map(EXTRA_GLYPHS.map(([ch], i) => [ch, i + 1]));

const in1252 = (ch: string) => ch.length === 1 && (encode1252(ch)[0] !== 0x3f || ch === '?');

/** Characters the substitute fonts can draw; others become '?'. */
export function drawable(text: string): string {
  let out = '';
  for (const ch of text) out += in1252(ch) || EXTRA_CODE.has(ch) ? ch : '?';
  return out;
}

function pdfString(bytes: Uint8Array): string {
  let s = '(';
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += '\\' + String.fromCharCode(b);
    else if (b < 0x20 || b > 0x7e) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s + ')';
}

const num = (n: number) => {
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) ? '0' : String(r);
};

export interface FontCache {
  ref?: Mupdf.PDFObject;
  extra?: Mupdf.PDFObject;
  font?: Mupdf.Font;
}

/** Helvetica with an encoding of EXTRA_GLYPHS, with widths and a ToUnicode map. */
function extraFont(doc: Mupdf.PDFDocument, font: Mupdf.Font): Mupdf.PDFObject {
  const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, '0');
  const cmap = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /AM-Extra-UCS def /CMapType 2 def',
    '1 begincodespacerange <01> <FF> endcodespacerange',
    `${EXTRA_GLYPHS.length} beginbfchar`,
    ...EXTRA_GLYPHS.map(([ch], i) => `<${hex(i + 1, 2)}> <${hex(ch.charCodeAt(0), 4)}>`),
    'endbfchar endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n');
  const dict = doc.addObject({
    Type: 'Font',
    Subtype: 'Type1',
    BaseFont: 'Helvetica',
    FirstChar: 1,
    LastChar: EXTRA_GLYPHS.length,
    Widths: EXTRA_GLYPHS.map(([ch]) => Math.round(font.advanceGlyph(font.encodeCharacter(ch.charCodeAt(0))) * 1000)),
    Encoding: { Type: 'Encoding', Differences: [1, ...EXTRA_GLYPHS.map(([, name]) => doc.newName(name))] },
  });
  dict.put('ToUnicode', doc.addStream(cmap, {}));
  return dict;
}

/** Puts the font under a free name AMHelv[n] into the page's own Resources and returns the name. */
function fontResource(doc: Mupdf.PDFDocument, pageObj: Mupdf.PDFObject, ref: Mupdf.PDFObject, base: string): string {
  let res = pageObj.get('Resources');
  if (!res.isDictionary()) {
    const inherited = pageObj.getInheritable('Resources');
    const copy = doc.newDictionary();
    if (inherited.isDictionary()) inherited.forEach((v, k) => copy.put(k, v));
    pageObj.put('Resources', copy);
    res = pageObj.get('Resources');
  }
  let fonts = res.get('Font');
  if (!fonts.isDictionary()) {
    res.put('Font', doc.newDictionary());
    fonts = res.get('Font');
  }
  const refNum = ref.asIndirect();
  let name = base;
  for (let i = 1; ; i++) {
    const cur = fonts.get(name);
    if (cur.isNull() || (cur.isIndirect() && cur.asIndirect() === refNum)) break;
    name = `${base}${i}`;
  }
  fonts.put(name, ref);
  return name;
}

/** Splits text into runs per font: WinAnsi bytes for the main font, codes for the extra one. */
function runs(text: string): { extra: boolean; bytes: number[] }[] {
  const out: { extra: boolean; bytes: number[] }[] = [];
  for (const ch of text) {
    const code = EXTRA_CODE.get(ch);
    const extra = code !== undefined;
    const last = out[out.length - 1];
    const run = last && last.extra === extra ? last : (out.push({ extra, bytes: [] }), out[out.length - 1]!);
    if (extra) run.bytes.push(code);
    else run.bytes.push(...encode1252(ch));
  }
  return out;
}

function drawOps(
  draws: Draw[],
  names: { main: string; extra: () => string },
  font: Mupdf.Font,
  toPdf: Mupdf.Matrix,
  mu: MuPDF,
): { ops: string; drawn: string[]; undrawable: number } {
  let ops = '';
  const drawn: string[] = [];
  let undrawable = 0;
  for (const d of draws) {
    const text = drawable(d.text);
    for (const ch of d.text) if (!in1252(ch) && !EXTRA_CODE.has(ch)) undrawable++;
    let adv = 0;
    for (const ch of text) adv += font.advanceGlyph(font.encodeCharacter(ch.codePointAt(0)!));
    let size = d.size > 0 ? d.size : 10;
    let condense = 1;
    if (adv > 0 && d.width > 0 && adv * size > d.width) {
      size = Math.max(size * MIN_SCALE, d.width / adv);
      if (adv * size > d.width) condense = d.width / (adv * size);
    }
    const [dx, dy] = d.dir;
    // glyph space -> page space (y down: glyph "up" is (dy, -dx)) -> PDF user space
    const m = mu.Matrix.concat([size * condense * dx, size * condense * dy, size * dy, -size * dx, d.x, d.y], toPdf);
    const rgb = (d.color.length === 3 ? d.color : [0, 0, 0]).map(num).join(' ');
    const shows = runs(text).map((r) => `/${r.extra ? names.extra() : names.main} 1 Tf ${pdfString(Uint8Array.from(r.bytes))} Tj`);
    ops += `BT ${d.invisible ? '3 Tr ' : ''}${rgb} rg ${m.map(num).join(' ')} Tm ${shows.join(' ')} ET\n`;
    drawn.push(text);
  }
  return { ops, drawn, undrawable };
}

function appendContent(doc: Mupdf.PDFDocument, pageObj: Mupdf.PDFObject, ops: string): void {
  const contents = pageObj.get('Contents');
  const arr = doc.newArray();
  // Wrap the existing content in q/Q so a graphics state it leaves behind cannot move our text.
  arr.push(doc.addStream('q\n', {}));
  if (contents.isArray()) contents.forEach((v) => arr.push(v));
  else if (!contents.isNull()) arr.push(contents);
  arr.push(doc.addStream('\nQ\n' + ops, {}));
  pageObj.put('Contents', arr);
}

/**
 * Applies the edits of one page: redacts the edited characters, checks they are gone, draws substitutes.
 * Throws when a character survives two redaction passes, so the file fails instead of leaking.
 */
export function editPage(
  mu: MuPDF,
  doc: Mupdf.PDFDocument,
  page: Mupdf.PDFPage,
  before: PdfText,
  blocks: { block: PdfBlock; edits: Edit[] }[],
  fonts: FontCache,
): PageEditResult {
  const p = plan(blocks);
  if (p.targets.length === 0 && p.draws.length === 0) return { drawn: [], collateral: 0, shifted: 0, invisible: 0, undrawable: 0 };

  const hidden = invisibleGlyphs(mu, page);
  let invisible = 0;
  if (hidden.size > 0)
    for (const d of p.draws)
      if (near(hidden, d.x, d.y)) {
        d.invisible = true;
        invisible++;
      }

  let collateral = 0;
  let shifted = 0;
  if (p.targets.length > 0) {
    normalizePage(page);
    let pending = p.targets;
    let after = before;
    let result: Diff = { left: p.targets, moved: 0, shifted: 0, collateral: 0 };
    for (const pass of PASSES) {
      redact(page, pending.map((t) => area(t, pass)), mu);
      after = pageText(mu, page);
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

  if (p.draws.length === 0) return { drawn: [], collateral, shifted, invisible, undrawable: 0 };
  const pageObj = page.getObject();
  const font = (fonts.font ??= new mu.Font('Helvetica'));
  const main = fontResource(doc, pageObj, (fonts.ref ??= doc.addSimpleFont(font, 'Latin')), 'AMHelv');
  let extra: string | undefined;
  const names = { main, extra: () => (extra ??= fontResource(doc, pageObj, (fonts.extra ??= extraFont(doc, font)), 'AMHelvX')) };
  const { ops, drawn, undrawable } = drawOps(p.draws, names, font, mu.Matrix.invert(page.getTransform()), mu);
  appendContent(doc, pageObj, ops);
  return { drawn, collateral, shifted, invisible, undrawable };
}
