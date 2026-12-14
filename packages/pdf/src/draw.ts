// Substitutes drawn onto the pages after redaction, with pdf-lib: Helvetica (no font file, every reader has
// it) at the removed text's baseline, shrunk and then condensed to fit the removed width. Letters of
// Latin Extended-A that WinAnsiEncoding lacks are drawn with a second Helvetica resource whose encoding
// lists them; anything else becomes '?'.

import { Encodings, Font, FontNames } from '@pdf-lib/standard-fonts';
import { PDFArray, PDFDict, type PDFDocument, PDFName, type PDFPage, type PDFRef } from 'pdf-lib';
import { encode1252 } from '@antasar/mask-core';
import type { Draw } from './redact.ts';

/** A substitute wider than the removed text is shrunk to at least this fraction of the original size, then condensed. */
const MIN_SCALE = 0.7;

const HELVETICA = Font.load(FontNames.Helvetica);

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

function glyphWidth(ch: string): number {
  const extra = EXTRA_GLYPHS.find(([c]) => c === ch)?.[1];
  let name = extra ?? 'question';
  if (!extra)
    try {
      name = Encodings.WinAnsi.encodeUnicodeCodePoint(ch.codePointAt(0)!).name;
    } catch {
      /* not in WinAnsi: drawn as '?' */
    }
  return (HELVETICA.getWidthOfGlyph(name) || 556) / 1000;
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

export interface Fonts {
  main?: PDFRef;
  extra?: PDFRef;
}

/** Helvetica with an encoding of EXTRA_GLYPHS, with widths and a ToUnicode map. */
function extraFont(lib: PDFDocument): PDFRef {
  const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, '0');
  const cmap = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /AM-Extra-UCS def /CMapType 2 def',
    '1 begincodespacerange <01> <FF> endcodespacerange',
    `${EXTRA_GLYPHS.length} beginbfchar`,
    ...EXTRA_GLYPHS.map(([ch], i) => `<${hex(i + 1, 2)}> <${hex(ch.charCodeAt(0), 4)}>`),
    'endbfchar endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n');
  const ctx = lib.context;
  return ctx.register(
    ctx.obj({
      Type: 'Font',
      Subtype: 'Type1',
      BaseFont: 'Helvetica',
      FirstChar: 1,
      LastChar: EXTRA_GLYPHS.length,
      Widths: EXTRA_GLYPHS.map(([ch]) => Math.round(glyphWidth(ch) * 1000)),
      Encoding: { Type: 'Encoding', Differences: [1, ...EXTRA_GLYPHS.map(([, name]) => PDFName.of(name))] },
      ToUnicode: ctx.register(ctx.flateStream(cmap)),
    }),
  );
}

/** Puts the font under a free name AMHelv[n] into the page's own Resources and returns the name. */
function fontResource(lib: PDFDocument, page: PDFPage, ref: PDFRef, base: string): string {
  const node = page.node;
  let res = node.lookupMaybe(PDFName.of('Resources'), PDFDict);
  if (!node.get(PDFName.of('Resources')) || !(node.get(PDFName.of('Resources')) instanceof PDFDict)) {
    // inherited or shared: the page gets its own copy, so other pages keep theirs
    const own = res ? res.clone(lib.context) : lib.context.obj({});
    node.set(PDFName.of('Resources'), own);
    res = own;
  }
  let fonts = res!.lookupMaybe(PDFName.of('Font'), PDFDict);
  if (!fonts) {
    fonts = lib.context.obj({});
    res!.set(PDFName.of('Font'), fonts);
  } else if (!(res!.get(PDFName.of('Font')) instanceof PDFDict)) {
    fonts = fonts.clone(lib.context);
    res!.set(PDFName.of('Font'), fonts);
  }
  let name = base;
  for (let i = 1; ; i++) {
    const cur = fonts.get(PDFName.of(name));
    if (cur === undefined || cur === ref) break;
    name = `${base}${i}`;
  }
  fonts.set(PDFName.of(name), ref);
  return name;
}

/** Appends ops after the page's content, which is wrapped in q/Q so a graphics state it leaves behind cannot move them. */
function appendContent(lib: PDFDocument, page: PDFPage, ops: string): void {
  const node = page.node;
  const ctx = lib.context;
  const arr = ctx.obj([]) as PDFArray;
  arr.push(ctx.register(ctx.stream('q\n')));
  const contents = node.get(PDFName.of('Contents'));
  const resolved = contents ? ctx.lookup(contents) : undefined;
  if (resolved instanceof PDFArray) for (let i = 0; i < resolved.size(); i++) arr.push(resolved.get(i));
  else if (contents) arr.push(contents);
  arr.push(ctx.register(ctx.flateStream('\nQ\n' + ops)));
  node.set(PDFName.of('Contents'), arr);
}

/** Draws the substitutes of one page. Returns the text drawn per substitute and the characters drawn as '?'. */
export function drawPage(lib: PDFDocument, page: PDFPage, draws: Draw[], fonts: Fonts): { drawn: string[]; undrawable: number } {
  const ctx = lib.context;
  const main = fontResource(lib, page, (fonts.main ??= ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }))), 'AMHelv');
  let extra: string | undefined;
  const extraName = () => (extra ??= fontResource(lib, page, (fonts.extra ??= extraFont(lib)), 'AMHelvX'));
  let ops = '';
  const drawn: string[] = [];
  let undrawable = 0;
  for (const d of draws) {
    const text = drawable(d.text);
    for (const ch of d.text) if (!in1252(ch) && !EXTRA_CODE.has(ch)) undrawable++;
    let adv = 0;
    for (const ch of text) adv += glyphWidth(ch);
    let size = d.size > 0 ? d.size : 10;
    let condense = 1;
    if (adv > 0 && d.width > 0 && adv * size > d.width) {
      size = Math.max(size * MIN_SCALE, d.width / adv);
      if (adv * size > d.width) condense = d.width / (adv * size);
    }
    const [dx, dy] = d.dir;
    // glyph space -> page space (y down: glyph "up" is (dy, -dx)) -> PDF user space (y negated)
    const m = [size * condense * dx, -(size * condense * dy), size * dy, size * dx, d.x, -d.y];
    const rgb = (d.color.length === 3 ? d.color : [0, 0, 0]).map(num).join(' ');
    const shows = runs(text).map((r) => `/${r.extra ? extraName() : main} 1 Tf ${pdfString(Uint8Array.from(r.bytes))} Tj`);
    ops += `BT ${d.invisible ? '3 Tr ' : ''}${rgb} rg ${m.map(num).join(' ')} Tm ${shows.join(' ')} ET\n`;
    drawn.push(text);
  }
  appendContent(lib, page, ops);
  return { drawn, undrawable };
}
