// PDF handler on PDFium (EmbedPDF's build, Apache-2.0) and pdf-lib (MIT). Page text is truly redacted and the
// substitute drawn in Helvetica; document info, bookmarks, annotations, form fields, alternate text and embedded
// files are rewritten in place; XMP, application private data and thumbnails are dropped.
//
// A file goes through four steps: PDFium opens it (repairing a damaged one) and saves it in full; pdf-lib
// rewrites the objects outside the page content; PDFium redacts and draws the page text, draws changed form
// fields and FreeText notes anew and removes annotations whose appearance still shows replaced text; a last
// open and full save in PDFium leaves only the objects the file still reaches, in one revision.

import { PDFDocument } from 'pdf-lib';
import type { Edit, FormatHandler, HandlerContext, VerifyResult } from '@antasar/mask-core';
import { encode1252, SkipFileError } from '@antasar/mask-core';
import { FPDF_ERR_PASSWORD, FPDF_ERR_SECURITY, loadPdfium, PdfDoc, type Pdfium, resetPdfium, withDoc, withMem, withPage, f32 } from './pdfium.ts';
import { isSpace, pageText, textOf, type PdfBlock, type PdfChar } from './text.ts';
import { editPage, type Draw } from './redact.ts';
import { drawPage, type Fonts } from './draw.ts';
import { annotations, embeddedFiles, formFields, info, outlines, sweep, unreadableFonts, xmp, type Walk } from './objects.ts';

const MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** What verify() expects of an output written by process(): same page count, substitutes on their pages. */
interface Expectation {
  pages: number;
  drawn: Map<number, string[]>;
}
const expectations = new WeakMap<Uint8Array, Expectation>();

const DROP_MESSAGES: Record<string, string> = {
  'pdf-xmp-removed': 'XMP metadata removed',
  'pdf-pieceinfo-removed': 'Private application data (PieceInfo) removed',
  'pdf-thumbnail-removed': 'Page thumbnails removed',
  'pdf-xfa-removed': 'XFA form data removed; the regular form fields remain',
  'pdf-signature-removed': 'Digital signatures removed: they name the signer',
  'pdf-annotation-removed': 'Annotations removed because their appearance showed replaced text',
  'pdf-embedded-removed': 'Embedded files removed because they could not be checked',
};

function findMagic(head: Uint8Array): boolean {
  // The header may follow up to 1 KB of junk.
  const n = Math.min(head.length - MAGIC.length, 1024);
  outer: for (let i = 0; i <= n; i++) {
    for (let j = 0; j < MAGIC.length; j++) if (head[i + j] !== MAGIC[j]) continue outer;
    return true;
  }
  return false;
}

/** Opens a file PDFium can read; encrypted and unreadable files are skipped with the reason. */
function open(p: Pdfium, bytes: Uint8Array): PdfDoc {
  let doc: PdfDoc;
  try {
    doc = PdfDoc.open(p, bytes);
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === FPDF_ERR_PASSWORD || code === FPDF_ERR_SECURITY) throw new SkipFileError('encrypted', 'The PDF is encrypted');
    throw new SkipFileError('corrupt', 'The PDF cannot be opened');
  }
  if (doc.securityRevision !== -1) {
    doc.close();
    throw new SkipFileError('encrypted', 'The PDF is encrypted');
  }
  if (doc.pageCount <= 0) {
    doc.close();
    throw new SkipFileError('corrupt', 'The PDF has no pages');
  }
  return doc;
}

/** Saves in full, so a repaired or incrementally updated file comes out as one clean revision. */
function saveFull(p: Pdfium, bytes: Uint8Array): Uint8Array {
  const doc = open(p, bytes);
  try {
    return doc.save();
  } finally {
    doc.close();
  }
}

function blockEdits(ctx: HandlerContext, blocks: PdfBlock[], pageNo: number, loc = (b: number) => `p${pageNo}#b${b}`): { block: PdfBlock; edits: Edit[] }[] {
  const out: { block: PdfBlock; edits: Edit[] }[] = [];
  blocks.forEach((block, b) => {
    if (!block.text.trim()) return;
    const edits = ctx.rewrite({ text: block.text, loc: loc(b), ctx: { kind: 'pdf-text' } });
    if (ctx.mode === 'write' && edits && edits.length > 0) out.push({ block, edits });
  });
  return out;
}

const FPDF_ANNOT_LINK = 2;
const FPDF_ANNOT_POPUP = 16;
const FPDF_ANNOT_WIDGET = 20;
const FPDF_ANNOT_REDACT = 28;
const FPDF_ANNOT_FREETEXT = 3;
const NO_APPEARANCE_TEXT = new Set([FPDF_ANNOT_LINK, FPDF_ANNOT_POPUP, FPDF_ANNOT_WIDGET, FPDF_ANNOT_REDACT]);

interface AnnotInfo {
  index: number;
  type: number;
  num: number;
  rect: [number, number, number, number];
}

function annotsOf(p: Pdfium, page: number): AnnotInfo[] {
  const out: AnnotInfo[] = [];
  const n = p.call('FPDFPage_GetAnnotCount', page);
  withMem(p, 16, (r) => {
    for (let i = 0; i < n; i++) {
      const a = p.call('FPDFPage_GetAnnot', page, i);
      if (!a) continue;
      try {
        const type = p.call('FPDFAnnot_GetSubtype', a);
        const num = p.call('EPDFAnnot_GetObjectNumber', a);
        p.call('FPDFAnnot_GetRect', a, r);
        // FS_RECTF left, top, right, bottom in PDF space -> page space (y down)
        const [l, t, rr, b] = [0, 1, 2, 3].map((k) => f32(p, r, k)) as [number, number, number, number];
        out.push({ index: i, type, num, rect: [Math.min(l, rr), -Math.max(t, b), Math.max(l, rr), -Math.min(t, b)] });
      } finally {
        p.call('FPDFPage_CloseAnnot', a);
      }
    }
  });
  return out;
}

/** Draws FreeText notes whose contents changed and form fields whose value changed anew; returns whether any was. */
function redrawAppearances(p: Pdfium, doc: PdfDoc, w: Walk): boolean {
  if (w.redraw.size === 0 && w.widgets.size === 0) return false;
  let any = false;
  for (let i = 0; i < doc.pageCount; i++)
    withPage(doc, i, (page) => {
      let touched = false;
      const n = p.call('FPDFPage_GetAnnotCount', page);
      for (let k = 0; k < n; k++) {
        const a = p.call('FPDFPage_GetAnnot', page, k);
        if (!a) continue;
        try {
          const num = p.call('EPDFAnnot_GetObjectNumber', a);
          const type = p.call('FPDFAnnot_GetSubtype', a);
          if (type === FPDF_ANNOT_FREETEXT && w.redraw.has(num)) touched = p.call('EPDFAnnot_GenerateAppearance', a) !== 0 || touched;
          else if (type === FPDF_ANNOT_WIDGET && w.widgets.has(num)) touched = p.call('EPDFAnnot_GenerateFormFieldAP', a) !== 0 || touched;
        } finally {
          p.call('FPDFPage_CloseAnnot', a);
        }
      }
      if (touched) {
        p.call('FPDFPage_GenerateContent', page);
        any = true;
      }
    });
  return any;
}

const key = (ch: PdfChar) => `${ch.c}|${Math.round(ch.x)}|${Math.round(ch.y)}`;

/**
 * The text each annotation's appearance shows, by annotation index: the page is flattened in a copy of the
 * file, and the characters that appear on it beyond the page's own text are assigned to the annotation whose
 * rectangle holds them.
 */
function appearanceText(p: Pdfium, bytes: Uint8Array, pageIndex: number, own: PdfChar[], annots: AnnotInfo[]): Map<number, PdfBlock[]> {
  const out = new Map<number, PdfBlock[]>();
  const wanted = annots.filter((a) => !NO_APPEARANCE_TEXT.has(a.type));
  if (wanted.length === 0) return out;
  withDoc(p, bytes, (copy) => {
    withPage(copy, pageIndex, (page) => p.call('FPDFPage_Flatten', page, 0));
    const flat = withPage(copy, pageIndex, (page) => pageText(p, page));
    const seen = new Map<string, number>();
    for (const ch of own) if (!isSpace(ch.c)) seen.set(key(ch), (seen.get(key(ch)) ?? 0) + 1);
    const per = new Map<number, (PdfChar | null)[]>();
    for (const b of flat.blocks)
      for (const l of b.lines) {
        for (const ch of l.chars) {
          if (isSpace(ch.c)) {
            for (const list of per.values()) if (list.length && list[list.length - 1]) list.push(ch);
            continue;
          }
          const k = key(ch);
          const left = seen.get(k) ?? 0;
          if (left > 0) {
            seen.set(k, left - 1);
            continue;
          }
          const a = wanted.find((x) => ch.x >= x.rect[0] - 1 && ch.x <= x.rect[2] + 1 && ch.y >= x.rect[1] - 1 && ch.y <= x.rect[3] + 1);
          if (!a) continue;
          let list = per.get(a.index);
          if (!list) per.set(a.index, (list = []));
          list.push(ch);
        }
        for (const list of per.values()) if (list.length && list[list.length - 1] !== null) list.push(null);
      }
    for (const [index, chars] of per) out.set(index, textOf(chars, 0).blocks);
  });
  return out;
}

async function run(p: Pdfium, input: Uint8Array, ctx: HandlerContext): Promise<{ out: Uint8Array; expect: Expectation } | undefined> {
  const write = ctx.mode === 'write';
  // 1. PDFium: open (and repair), one clean revision for pdf-lib
  const clean = saveFull(p, input);

  // 2. pdf-lib: everything outside the page content
  let lib: PDFDocument;
  try {
    lib = await PDFDocument.load(clean, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch {
    throw new SkipFileError('corrupt', 'The PDF cannot be read');
  }
  const w: Walk = { lib, ctx, write, dropped: new Map(), annots: new Set(), redraw: new Set(), widgets: new Set() };
  const unreadable = unreadableFonts(w);
  await annotations(w);
  formFields(w);
  outlines(w);
  info(w);
  xmp(w);
  sweep(w);
  await embeddedFiles(w);
  let mid = write ? await lib.save({ useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false }) : clean;

  // 3. PDFium: changed fields and notes drawn anew, then page text and annotation appearances
  if (write) {
    const redrawn = withDoc(p, mid, (doc) => (redrawAppearances(p, doc, w) ? doc.save() : undefined));
    if (redrawn) mid = redrawn;
  }
  const doc = open(p, mid);
  const draws = new Map<number, Draw[]>();
  const drawn = new Map<number, string[]>();
  const noText: number[] = [];
  const pages = doc.pageCount;
  let chars = 0;
  let images = 0;
  let collateral = 0;
  let shifted = 0;
  let undrawable = 0;
  let invisible = 0;
  let changed = false;
  try {
    for (let i = 0; i < pages; i++) {
      const pageNo = i + 1;
      withPage(doc, i, (page) => {
        const font = unreadable.get(pageNo);
        if (font) throw new SkipFileError('scanned', `Page ${pageNo} uses font ${font}, whose letters cannot be read`);
        const text = pageText(p, page);
        chars += text.chars;
        images += text.images;
        if (text.chars === 0 && text.images > 0) noText.push(pageNo);
        const edits = blockEdits(ctx, text.blocks, pageNo);
        const own = text.blocks.flatMap((b) => b.lines.flatMap((l) => l.chars));
        const annots = annotsOf(p, page);
        const appearances = appearanceText(p, mid, i, own, annots);

        if (edits.length > 0) {
          let r: ReturnType<typeof editPage>;
          try {
            r = editPage(p, page, text, edits);
          } catch (e) {
            // text that redaction cannot take out in place is a reason, not a crash; engine failures still drop the engine
            if (!(e instanceof Error) || e.constructor !== Error) throw e;
            throw new SkipFileError('unsupported', `Page ${pageNo}: ${e.message}`);
          }
          if (r.draws.length) draws.set(i, r.draws);
          collateral += r.collateral;
          shifted += r.shifted;
          invisible += r.invisible;
          changed = true;
        }

        // an annotation whose appearance still shows replaced text is removed
        const remove: number[] = [];
        for (const a of annots) {
          const blocks = appearances.get(a.index);
          if (!blocks) continue;
          const loc = (b: number) => `p${pageNo}#a${a.index}/ap#b${b}`;
          if (blockEdits(ctx, blocks, pageNo, loc).length > 0) remove.push(a.index);
        }
        for (const index of remove.sort((x, y) => y - x)) {
          if (!p.call('FPDFPage_RemoveAnnot', page, index)) throw new SkipFileError('unsupported', `Page ${pageNo}: an annotation that shows replaced text cannot be removed`);
          count(w, 'pdf-annotation-removed');
          changed = true;
        }
      });
    }
    if (images > 0) ctx.issue({ level: 'info', code: 'image-not-checked', message: 'Images in the PDF were not checked' });
    if (chars === 0 && images > 0) throw new SkipFileError('scanned', 'The PDF has no text layer (scanned document)');
    if (chars === 0) ctx.issue({ level: 'warn', code: 'pdf-no-text', message: 'The pages contain no text; drawings and outlined text are not checked' });
    // a scanned page (a signed contract page, a scanned annex) can show any name; nothing here can read it
    if (noText.length > 0) {
      throw new SkipFileError('scanned', `Page${noText.length > 1 ? 's' : ''} ${noText.slice(0, 20).join(', ')}${noText.length > 20 ? ', …' : ''} ${noText.length > 1 ? 'are' : 'is a'} scanned image${noText.length > 1 ? 's' : ''} without text`);
    }
    if (!write) return undefined;
    mid = changed ? doc.save() : mid;
  } finally {
    doc.close();
  }

  // 4. pdf-lib: the substitutes, in Helvetica
  if (draws.size > 0) {
    const out = await PDFDocument.load(mid, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    const all = out.getPages();
    const fonts: Fonts = {};
    for (const [i, list] of draws) {
      const r = drawPage(out, all[i]!, list, fonts);
      drawn.set(i + 1, r.drawn);
      undrawable += r.undrawable;
    }
    mid = await out.save({ useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false });
  }

  // 5. PDFium: a last full save keeps only what the file still reaches (objects made and dropped on the way go)
  const out = await stableId(saveFull(p, mid));

  // the text layer was masked, but the scanned image under it still shows the names
  if (invisible > 0) throw new SkipFileError('scanned', `Scanned pages with a text layer: the page image still shows ${invisible} replaced name(s)`);
  if (collateral > 0) ctx.issue({ level: 'info', code: 'pdf-collateral', message: `${collateral} neighbouring character(s) were removed with replaced text` });
  if (undrawable > 0) {
    ctx.issue({ level: 'warn', code: 'pdf-substitute-glyphs', message: `${undrawable} character(s) of replacements cannot be drawn in Helvetica and show as '?'; the original text is removed` });
  }
  if (shifted > 0) ctx.issue({ level: 'info', code: 'pdf-text-shifted', message: `${shifted} kept character(s) moved along their line next to replaced text` });
  for (const [code, n] of w.dropped) ctx.issue({ level: 'info', code, message: `${DROP_MESSAGES[code] ?? code} (${n})` });
  return { out, expect: { pages, drawn } };
}

/**
 * PDFium gives every save a random file ID. It becomes a hash of the file instead, written over the old one
 * at the same length, so the same input always gives the same bytes (write workers and one thread agree).
 */
async function stableId(bytes: Uint8Array): Promise<Uint8Array> {
  const from = Math.max(0, bytes.length - 4096);
  const tail = new TextDecoder('latin1').decode(bytes.subarray(from));
  const re = /\/ID\s*\[\s*<([0-9A-Fa-f]*)>\s*<([0-9A-Fa-f]*)>\s*\]/g;
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | undefined;
  while ((m = re.exec(tail))) last = m;
  if (!last) return bytes;
  const at = from + last.index;
  const blank = bytes.slice();
  blank.fill(0x30, at, at + last[0].length);
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', blank))].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join('');
  const id = (n: number) => hash.repeat(Math.ceil(n / hash.length + 1)).slice(0, n);
  const text = last[0].replace(`<${last[1]}>`, `<${id(last[1]!.length)}>`).replace(`<${last[2]}>`, `<${id(last[2]!.length)}>`);
  const out = bytes.slice();
  for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  return out;
}

function count(w: Walk, code: string, n = 1): void {
  w.dropped.set(code, (w.dropped.get(code) ?? 0) + n);
}

export const pdfHandler: FormatHandler = {
  id: 'pdf',

  accepts(_name, head) {
    return findMagic(head);
  },

  async process(input, ctx) {
    const p = await engine();
    return guard(async () => {
      const r = await run(p, input, ctx);
      if (!r) return input;
      expectations.set(r.out, r.expect);
      return r.out;
    });
  },

  async verify(output, _ctx): Promise<VerifyResult> {
    const p = await engine();
    return guard(async () => check(p, output));
  },
};

/** Revisions of a file: one per end-of-file marker. */
function revisions(bytes: Uint8Array): number {
  let n = 0;
  for (let i = 0; i + 5 <= bytes.length; i++) if (bytes[i] === 0x25 && bytes[i + 1] === 0x25 && bytes[i + 2] === 0x45 && bytes[i + 3] === 0x4f && bytes[i + 4] === 0x46) n++;
  return n;
}

/** Opens, one revision, no redaction marks left, page count and substitutes as written. */
function check(p: Pdfium, output: Uint8Array): VerifyResult {
  const problems: string[] = [];
  let doc: PdfDoc;
  try {
    doc = PdfDoc.open(p, output);
  } catch (e) {
    return { ok: false, problems: [`does not open: ${(e as Error).message}`] };
  }
  try {
    if (doc.securityRevision !== -1) problems.push('is encrypted');
    const versions = revisions(output);
    if (versions > 1) problems.push(`keeps ${versions} revisions`);
    const pages = doc.pageCount;
    const expect = expectations.get(output);
    if (expect && expect.pages !== pages) problems.push(`has ${pages} pages, expected ${expect.pages}`);
    for (let i = 0; i < pages; i++)
      withPage(doc, i, (page) => {
        if (annotsOf(p, page).some((a) => a.type === FPDF_ANNOT_REDACT)) problems.push(`page ${i + 1} keeps redaction marks`);
        const want = expect?.drawn.get(i + 1);
        if (!want) return;
        // PDFium's own Helvetica lacks some Latin Extended-A letters (Ż, ř) that other readers show: they are left out
        const plain = (t: string) => [...t.replace(/\s+/g, '')].filter((ch) => encode1252(ch)[0] !== 0x3f || ch === '?').join('');
        const have = plain(pageText(p, page).blocks.map((b) => b.text).join(''));
        const missing = want.filter((t) => !have.includes(plain(t)));
        if (missing.length) problems.push(`page ${i + 1} is missing ${missing.length} of ${want.length} replacements`);
      });
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) throw e;
    problems.push(`cannot be read: ${(e as Error).message}`);
  } finally {
    doc.close();
  }
  return { ok: problems.length === 0, problems };
}

/**
 * A WebAssembly trap (out-of-bounds access, abort) leaves PDFium's memory in an unknown state. The file
 * that caused it fails with PdfEngineError; the engine is dropped and the next file gets a fresh one.
 * PdfEngineError also reports an engine that cannot be loaded; the app can then restart its worker.
 */
export class PdfEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfEngineError';
  }
}

async function engine(): Promise<Pdfium> {
  try {
    return await loadPdfium();
  } catch (e) {
    throw new PdfEngineError(`The PDF engine could not be loaded: ${(e as Error).message}`);
  }
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) {
      resetPdfium();
      throw new PdfEngineError(`The PDF engine crashed on this file: ${e.message}`);
    }
    throw e;
  }
}
