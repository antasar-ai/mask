// PDF handler on MuPDF.js. Page text is truly redacted and the substitute drawn in Helvetica; document
// info, bookmarks, annotations, form fields, alternate text and embedded files are rewritten in place;
// XMP, application private data and thumbnails are dropped. The file is saved in full with garbage
// collection, so objects from older revisions of an incrementally updated file do not survive.

import type * as Mupdf from 'mupdf';
import type { Edit, FormatHandler, HandlerContext, VerifyResult } from '@antasar/mask-core';
import { SkipFileError } from '@antasar/mask-core';
import { loadMupdf, resetMupdf, type MuPDF } from './mupdf.ts';
import { pageText, rethrowTrap, type PdfBlock } from './text.ts';
import { editPage, type FontCache } from './redact.ts';
import { annotations, embeddedFiles, formFields, info, outlines, refreshWidgets, sweep, xmp, type Walk } from './objects.ts';

// Not garbage=compact: after all objects are loaded (see preload), MuPDF 1.28's renumbering can write
// image streams as bare dictionaries. Plain garbage collection drops unused objects the same way.
export const SAVE_OPTIONS = 'garbage=yes,compress';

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

/**
 * Loads every object once. MuPDF repairs a damaged cross-reference table lazily, when it first meets a
 * broken object; a repair that starts while the file is being saved can write the old page contents.
 */
function preload(doc: Mupdf.PDFDocument): void {
  for (let pass = 0; pass < 2; pass++) {
    const repaired = doc.wasRepaired();
    const n = doc.countObjects();
    for (let i = 1; i < n; i++) {
      try {
        doc.newIndirect(i).resolve();
      } catch (e) {
        rethrowTrap(e);
        // a broken object stays broken; using it later fails the file
      }
    }
    if (doc.wasRepaired() === repaired) return;
  }
}

function open(mu: MuPDF, bytes: Uint8Array): Mupdf.PDFDocument {
  let doc: Mupdf.PDFDocument;
  try {
    doc = new mu.PDFDocument(bytes);
    preload(doc);
  } catch (e) {
    rethrowTrap(e);
    throw new SkipFileError('corrupt', `The PDF cannot be opened: ${(e as Error).message}`);
  }
  const enc = doc.getMetaData('encryption');
  if (doc.needsPassword() || (enc && enc !== 'None')) {
    doc.destroy();
    throw new SkipFileError('encrypted', 'The PDF is encrypted');
  }
  return doc;
}

function loadPage(doc: Mupdf.PDFDocument, i: number): Mupdf.PDFPage {
  try {
    return doc.loadPage(i);
  } catch (e) {
    rethrowTrap(e);
    throw new SkipFileError('corrupt', `Page ${i + 1} cannot be read: ${(e as Error).message}`);
  }
}

/**
 * Form XObjects, patterns or Type3 fonts whose resources lead back to themselves. MuPDF's renderer
 * breaks such loops, but its redaction filter runs out of memory on them and leaves the engine unusable.
 */
function resourceLoop(res: Mupdf.PDFObject, path: Set<number>, done: Set<number>): boolean {
  if (!res.isDictionary()) return false;
  for (const cat of ['XObject', 'Pattern', 'Font']) {
    const dict = res.get(cat);
    if (!dict.isDictionary()) continue;
    let found = false;
    dict.forEach((v) => {
      if (found || !v.isIndirect()) return;
      const n = v.asIndirect();
      if (path.has(n)) {
        found = true;
        return;
      }
      if (done.has(n)) return;
      path.add(n);
      found = resourceLoop(v.get('Resources'), path, done);
      path.delete(n);
      done.add(n);
    });
    if (found) return true;
  }
  return false;
}

// glyph names a reader can turn into letters: standard names, uniXXXX, uXXXX[XX], afiiNNNNN
const READABLE_GLYPH = /^(?:[A-Za-z]+(?:_[A-Za-z]+)*|uni(?:[0-9A-F]{4})+|u[0-9A-F]{4,6}|afii\d+|\.notdef)(?:\.\w+)?$/;

/**
 * A simple or Type3 font without ToUnicode whose Differences use made-up glyph names (g77, cid12): its text reads
 * as other letters, so no name in it can be found. Fonts in form objects count too.
 */
function unreadableFont(res: Mupdf.PDFObject, done: Set<number>): string | undefined {
  if (!res.isDictionary()) return undefined;
  let found: string | undefined;
  const fonts = res.get('Font');
  if (fonts.isDictionary()) {
    fonts.forEach((f, key) => {
      if (found || !f.isDictionary() || f.get('Subtype').asName() === 'Type0' || f.get('ToUnicode').isStream()) return;
      const diff = f.get('Encoding').isDictionary() ? f.get('Encoding').get('Differences') : undefined;
      if (!diff?.isArray()) return;
      for (let k = 0; k < diff.length; k++) {
        const g = diff.get(k);
        if (g.isName() && !READABLE_GLYPH.test(g.asName())) {
          found = String(key);
          return;
        }
      }
    });
  }
  const xobjects = res.get('XObject');
  if (!found && xobjects.isDictionary()) {
    xobjects.forEach((x) => {
      if (found || !x.isIndirect() || done.has(x.asIndirect())) return;
      done.add(x.asIndirect());
      found = unreadableFont(x.get('Resources'), done);
    });
  }
  return found;
}

/** Makes every optional-content layer visible so hidden text is found too; returns the restore step. */
function showAllLayers(doc: Mupdf.PDFDocument): () => void {
  const n = doc.countLayers();
  const hidden: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!doc.isLayerVisible(i)) {
      hidden.push(i);
      doc.setLayerVisible(i, true);
    }
  }
  return () => {
    for (const i of hidden) doc.setLayerVisible(i, false);
  };
}

function blockEdits(ctx: HandlerContext, blocks: PdfBlock[], pageNo: number): { block: PdfBlock; edits: Edit[] }[] {
  const out: { block: PdfBlock; edits: Edit[] }[] = [];
  blocks.forEach((block, b) => {
    if (!block.text.trim()) return;
    const edits = ctx.rewrite({ text: block.text, loc: `p${pageNo}#b${b}`, ctx: { kind: 'pdf-text' } });
    if (ctx.mode === 'write' && edits && edits.length > 0) out.push({ block, edits });
  });
  return out;
}

async function run(mu: MuPDF, doc: Mupdf.PDFDocument, ctx: HandlerContext): Promise<Expectation | undefined> {
  const write = ctx.mode === 'write';
  const w: Walk = { mu, doc, ctx, write, dropped: new Map(), annots: new Set() };
  if (doc.wasRepaired()) ctx.issue({ level: 'info', code: 'pdf-repaired', message: 'The PDF was damaged and has been repaired' });
  const restoreLayers = showAllLayers(doc);
  const pages = doc.countPages();
  if (pages === 0) throw new SkipFileError('corrupt', 'The PDF has no pages');
  const fonts: FontCache = {};
  const drawn = new Map<number, string[]>();
  const noText: number[] = [];
  let chars = 0;
  let images = 0;
  let collateral = 0;
  let shifted = 0;
  let undrawable = 0;
  let invisible = 0;

  for (let i = 0; i < pages; i++) {
    const pageNo = i + 1;
    const page = loadPage(doc, i);
    try {
      if (resourceLoop(page.getObject().getInheritable('Resources'), new Set(), new Set())) {
        throw new SkipFileError('corrupt', `Page ${pageNo} has form objects that contain themselves`);
      }
      const font = unreadableFont(page.getObject().getInheritable('Resources'), new Set());
      if (font) throw new SkipFileError('scanned', `Page ${pageNo} uses font ${font}, whose letters cannot be read`);
      const text = pageText(mu, page);
      chars += text.chars;
      images += text.images;
      if (text.chars === 0 && text.images > 0) noText.push(pageNo);
      const edits = blockEdits(ctx, text.blocks, pageNo);
      if (edits.length > 0) {
        let r: ReturnType<typeof editPage>;
        try {
          r = editPage(mu, doc, page, text, edits, fonts);
        } catch (e) {
          // text that redaction cannot take out in place (ActualText, odd operators) is a reason, not a crash;
          // engine failures (WebAssembly errors, mupdf's own) still drop the engine
          if (!(e instanceof Error) || e.constructor !== Error) throw e;
          throw new SkipFileError('unsupported', `Page ${pageNo}: ${(e as Error).message}`);
        }
        if (r.drawn.length) drawn.set(pageNo, r.drawn);
        collateral += r.collateral;
        shifted += r.shifted;
        undrawable += r.undrawable;
        invisible += r.invisible;
      }
      await annotations(w, page, pageNo);
    } finally {
      page.destroy();
    }
  }
  if (chars === 0 && images > 0) throw new SkipFileError('scanned', 'The PDF has no text layer (scanned document)');
  if (chars === 0 && pages > 0) {
    ctx.issue({ level: 'warn', code: 'pdf-no-text', message: 'The pages contain no text; drawings and outlined text are not checked' });
  }

  const changedWidgets = new Set(formFields(w));
  outlines(w);
  info(w);
  xmp(w);
  sweep(w);
  await embeddedFiles(w);

  // a scanned page (a signed contract page, a scanned annex) can show any name; nothing here can read it
  if (noText.length > 0) {
    throw new SkipFileError('scanned', `Page${noText.length > 1 ? 's' : ''} ${noText.slice(0, 20).join(', ')}${noText.length > 20 ? ', …' : ''} ${noText.length > 1 ? 'are' : 'is a'} scanned image${noText.length > 1 ? 's' : ''} without text`);
  }
  if (!write) return undefined;

  if (changedWidgets.size > 0) {
    for (let i = 0; i < pages; i++) {
      const page = loadPage(doc, i);
      try {
        if (refreshWidgets(page, changedWidgets)) page.update();
      } finally {
        page.destroy();
      }
    }
  }
  restoreLayers();
  // the text layer was masked, but the scanned image under it still shows the names
  if (invisible > 0) throw new SkipFileError('scanned', `Scanned pages with a text layer: the page image still shows ${invisible} replaced name(s)`);
  if (collateral > 0) {
    ctx.issue({ level: 'info', code: 'pdf-collateral', message: `${collateral} neighbouring character(s) were removed with replaced text` });
  }
  if (undrawable > 0) {
    ctx.issue({
      level: 'warn',
      code: 'pdf-substitute-glyphs',
      message: `${undrawable} character(s) of replacements cannot be drawn in Helvetica and show as '?'; the original text is removed`,
    });
  }
  if (shifted > 0) {
    ctx.issue({ level: 'info', code: 'pdf-text-shifted', message: `${shifted} kept character(s) moved along their line next to replaced text` });
  }
  for (const [code, n] of w.dropped) ctx.issue({ level: 'info', code, message: `${DROP_MESSAGES[code] ?? code} (${n})` });
  return { pages, drawn };
}

export const pdfHandler: FormatHandler = {
  id: 'pdf',

  accepts(_name, head) {
    return findMagic(head);
  },

  async process(input, ctx) {
    const mu = await engine();
    return guard(async () => {
      const doc = open(mu, input);
      try {
        const expect = await run(mu, doc, ctx);
        if (!expect) return input;
        const buf = doc.saveToBuffer(SAVE_OPTIONS);
        const out = buf.asUint8Array().slice();
        buf.destroy();
        expectations.set(out, expect);
        return out;
      } finally {
        doc.destroy();
      }
    });
  },

  async verify(output, _ctx): Promise<VerifyResult> {
    const mu = await engine();
    return guard(async () => check(mu, output));
  },
};

/** Objects that carry stream keys (Length) but are not streams: their data was not written. */
function lostStreams(doc: Mupdf.PDFDocument): number {
  let lost = 0;
  const n = doc.countObjects();
  for (let i = 1; i < n; i++) {
    const ref = doc.newIndirect(i);
    const obj = ref.resolve();
    if (obj.isDictionary() && !obj.get('Length').isNull() && !ref.isStream()) lost++;
  }
  return lost;
}

/** Opens without repair, one revision, no redaction marks left, page count and substitutes as written. */
function check(mu: MuPDF, output: Uint8Array): VerifyResult {
  const problems: string[] = [];
  let doc: Mupdf.PDFDocument;
  try {
    doc = new mu.PDFDocument(output);
    preload(doc);
  } catch (e) {
    rethrowTrap(e);
    return { ok: false, problems: [`does not open: ${(e as Error).message}`] };
  }
  try {
    if (doc.needsPassword()) problems.push('is encrypted');
    if (doc.wasRepaired()) problems.push('needed repair to open');
    if (doc.countVersions() > 1) problems.push(`keeps ${doc.countVersions()} revisions`);
    const lost = lostStreams(doc);
    if (lost > 0) problems.push(`${lost} streams lost their data`);
    const pages = doc.countPages();
    const expect = expectations.get(output);
    if (expect && expect.pages !== pages) problems.push(`has ${pages} pages, expected ${expect.pages}`);
    for (let i = 0; i < pages; i++) {
      const page = doc.loadPage(i);
      try {
        if (page.getAnnotations().some((a) => a.getType() === 'Redact')) problems.push(`page ${i + 1} keeps redaction marks`);
        const want = expect?.drawn.get(i + 1);
        if (!want) continue;
        const have = pageText(mu, page).blocks.map((b) => b.text).join('').replace(/\s+/g, '');
        const missing = want.filter((t) => !have.includes(t.replace(/\s+/g, '')));
        if (missing.length) problems.push(`page ${i + 1} is missing ${missing.length} of ${want.length} replacements`);
      } finally {
        page.destroy();
      }
    }
  } catch (e) {
    rethrowTrap(e);
    problems.push(`cannot be read: ${(e as Error).message}`);
  } finally {
    doc.destroy();
  }
  return { ok: problems.length === 0, problems };
}

/**
 * A WebAssembly trap (out-of-bounds access, abort) leaves MuPDF's memory in an unknown state. The file
 * that caused it fails with PdfEngineError; the engine is dropped and the next file gets a fresh one.
 * PdfEngineError also reports an engine that cannot be loaded; the app can then restart its worker.
 */
export class PdfEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfEngineError';
  }
}

async function engine(): Promise<MuPDF> {
  try {
    return await loadMupdf();
  } catch (e) {
    throw new PdfEngineError(`The PDF engine could not be loaded: ${(e as Error).message}`);
  }
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) {
      resetMupdf();
      throw new PdfEngineError(`The PDF engine crashed on this file: ${e.message}`);
    }
    throw e;
  }
}
