// Text outside the page content, read and written with pdf-lib (MIT): document info, XMP, bookmarks,
// annotation strings, form fields, embedded files, structure-tree alternate text. Each string is one segment;
// write mode puts the rewritten string back. Appearance streams are not read here: PDFium draws them in
// handler.ts, after this pass.

import { decodePDFRawStream, PDFArray, PDFDict, type PDFDocument, PDFHexString, PDFName, type PDFObject, PDFRawStream, PDFRef, PDFStream, PDFString } from 'pdf-lib';
import { applyEdits, decodeEntities, parseAttrs, sameBytes, tokenizeXml } from '@antasar/mask-core';
import type { HandlerContext, SegmentKind } from '@antasar/mask-core';

export interface Walk {
  lib: PDFDocument;
  ctx: HandlerContext;
  write: boolean;
  /** Counts for the report: what was dropped or removed, by issue code. */
  dropped: Map<string, number>;
  /** Annotations a page lists, by object number; the sweep takes the rest (one no page lists any more). */
  annots: Set<number>;
  /** Annotations (by object number) whose appearance PDFium must draw anew: a FreeText whose contents changed. */
  redraw: Set<number>;
  /** Widgets (by object number) of form fields whose value changed: PDFium draws their appearance anew. */
  widgets: Set<number>;
}

export function count(w: Walk, code: string, n = 1): void {
  w.dropped.set(code, (w.dropped.get(code) ?? 0) + n);
}

const N = (k: string) => PDFName.of(k);

function resolve(w: Walk, o: PDFObject | undefined): PDFObject | undefined {
  return o instanceof PDFRef ? w.lib.context.lookup(o) : o;
}

function dict(w: Walk, o: PDFObject | undefined): PDFDict | undefined {
  const r = resolve(w, o);
  return r instanceof PDFDict ? r : undefined;
}

function array(w: Walk, o: PDFObject | undefined): PDFArray | undefined {
  const r = resolve(w, o);
  return r instanceof PDFArray ? r : undefined;
}

function textOf(w: Walk, o: PDFObject | undefined): string | undefined {
  const r = resolve(w, o);
  return r instanceof PDFString || r instanceof PDFHexString ? r.decodeText() : undefined;
}

function nameOf(w: Walk, o: PDFObject | undefined): string | undefined {
  const r = resolve(w, o);
  return r instanceof PDFName ? r.decodeText() : undefined;
}

/** A text string: a literal when it is plain ASCII, as most writers do, else UTF-16. */
export function pdfText(s: string): PDFString | PDFHexString {
  return /^[\x20-\x7e\n\t]*$/.test(s) ? PDFString.of(s.replace(/[\\()]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t')) : PDFHexString.fromText(s);
}

const refNum = (o: PDFObject | undefined) => (o instanceof PDFRef ? o.objectNumber : undefined);

/** Line breaks as '\n', as the segment contract requires. */
function norm(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/** Calls rewrite on one string. Returns the new text in write mode when it changed. */
export function seg(w: Walk, text: string, loc: string, kind: SegmentKind, field?: string): string | undefined {
  const t = norm(text);
  if (!t.trim()) return undefined;
  const edits = w.ctx.rewrite({ text: t, loc, ctx: field ? { kind, field } : { kind } });
  if (!w.write || !edits || edits.length === 0) return undefined;
  const out = applyEdits(t, edits);
  return out === t ? undefined : out;
}

/** A string entry of a dictionary as a segment; written back in place. Returns true when it changed. */
export function stringEntry(w: Walk, d: PDFDict, key: string, loc: string, kind: SegmentKind, field?: string): boolean {
  const v = textOf(w, d.get(N(key)));
  if (v === undefined) return false;
  const out = seg(w, v, loc, kind, field);
  if (out === undefined) return false;
  d.set(N(key), pdfText(out));
  return true;
}

function catalog(w: Walk): PDFDict {
  return w.lib.catalog;
}

// ---------------------------------------------------------------- document info and XMP

const DATE_KEYS = new Set(['CreationDate', 'ModDate']);

export function info(w: Walk): void {
  const d = dict(w, w.lib.context.trailerInfo.Info);
  if (!d) return;
  for (const k of d.keys()) {
    const key = k.decodeText();
    if (!DATE_KEYS.has(key)) stringEntry(w, d, key, `info/${key}`, 'metadata', key);
  }
}

function streamBytes(w: Walk, o: PDFObject | undefined): Uint8Array | undefined {
  const s = resolve(w, o);
  if (!(s instanceof PDFStream)) return undefined;
  try {
    return s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents();
  } catch {
    return undefined;
  }
}

/** XMP is dropped in write mode (see sweep); in scan mode its text values are reported as metadata. */
export function xmp(w: Walk): void {
  const bytes = streamBytes(w, catalog(w).get(N('Metadata')));
  if (!bytes) return;
  let tokens;
  try {
    tokens = tokenizeXml(new TextDecoder('utf-8').decode(bytes));
  } catch {
    return;
  }
  const stack: string[] = [];
  let n = 0;
  for (const t of tokens) {
    if (t.type === 'open' || t.type === 'selfclose') {
      for (const a of parseAttrs(t.raw)) {
        if (a.name.startsWith('xmlns') || a.name.startsWith('rdf:') || a.name.startsWith('xml:') || !a.name.includes(':')) continue;
        seg(w, decodeEntities(a.value), `xmp#${n++}`, 'metadata', a.name);
      }
      if (t.type === 'open') stack.push(t.name!);
    } else if (t.type === 'close') stack.pop();
    else if (t.type === 'text' || t.type === 'cdata') {
      const text = t.type === 'cdata' ? t.raw.slice(9, -3) : decodeEntities(t.raw);
      if (!text.trim()) continue;
      // rdf:li carries the value of its property two levels up (dc:creator > rdf:Seq > rdf:li)
      const field = [...stack].reverse().find((s) => !s.startsWith('rdf:')) ?? stack[stack.length - 1];
      seg(w, text, `xmp#${n++}`, 'metadata', field);
    }
  }
}

// ---------------------------------------------------------------- actions, bookmarks

/** URI, Launch and remote GoTo targets: mailto: links and file paths carry names. */
function action(w: Walk, o: PDFObject | undefined, loc: string): void {
  const a = dict(w, o);
  if (!a) return;
  const type = nameOf(w, a.get(N('S'))) ?? '';
  if (type === 'URI') stringEntry(w, a, 'URI', `${loc}/URI`, 'attribute', 'URI');
  else if (type === 'Launch' || type === 'GoToR' || type === 'GoToE' || type === 'ImportData' || type === 'SubmitForm') {
    const f = resolve(w, a.get(N('F')));
    if (f instanceof PDFString || f instanceof PDFHexString) stringEntry(w, a, 'F', `${loc}/F`, 'attribute', 'F');
    else if (f instanceof PDFDict) fileSpecNames(w, f, `${loc}/F`);
  }
}

export function outlines(w: Walk): void {
  const root = dict(w, catalog(w).get(N('Outlines')));
  if (!root) return;
  const seen = new Set<number>();
  let n = 0;
  const visit = (first: PDFObject | undefined) => {
    let ref = first;
    let item = dict(w, ref);
    while (item) {
      const num = refNum(ref);
      if (num !== undefined) {
        if (seen.has(num)) return;
        seen.add(num);
      }
      const loc = `outline#${n++}`;
      stringEntry(w, item, 'Title', loc, 'pdf-text', 'bookmark');
      action(w, item.get(N('A')), loc);
      visit(item.get(N('First')));
      ref = item.get(N('Next'));
      item = dict(w, ref);
    }
  };
  visit(root.get(N('First')));
}

// ---------------------------------------------------------------- embedded files

function fileSpecNames(w: Walk, fs: PDFDict, loc: string): void {
  stringEntry(w, fs, 'UF', `${loc}/UF`, 'file-name');
  stringEntry(w, fs, 'F', `${loc}/F`, 'file-name');
  stringEntry(w, fs, 'Desc', `${loc}/Desc`, 'text', 'Desc');
}

function specName(w: Walk, fs: PDFDict, fallback: string): string {
  for (const k of ['UF', 'F']) {
    const v = textOf(w, fs.get(N(k)));
    if (v) return v;
  }
  return fallback;
}

/**
 * Names and contents of one embedded file. Contents go through ctx.recurse; a file no handler accepts
 * is a fail issue and, in write mode, is removed. Returns false when the caller must remove the file.
 */
export async function embeddedFile(w: Walk, fs: PDFDict, loc: string, key?: string): Promise<boolean> {
  const name = specName(w, fs, key ?? 'attachment');
  fileSpecNames(w, fs, loc);
  const ef = dict(w, fs.get(N('EF')));
  if (!ef) return true;
  const ref = ef.get(N('F')) ?? ef.get(N('UF'));
  const stream = resolve(w, ref);
  if (!(stream instanceof PDFStream)) return true;
  const bytes = streamBytes(w, ref);
  if (!bytes) {
    w.ctx.issue({ level: 'fail', code: 'pdf-embedded-unreadable', message: 'Embedded file cannot be read', part: loc });
    return !w.write;
  }
  const out = await w.ctx.recurse(name, bytes);
  if (out === null) {
    w.ctx.issue({ level: 'fail', code: 'pdf-embedded-unsupported', message: 'Embedded file of an unsupported type; it cannot be checked', part: loc });
    return !w.write;
  }
  if (w.write && !sameBytes(out, bytes)) {
    const old = stream.dict;
    const params = dict(w, old.get(N('Params')));
    const next = w.lib.context.flateStream(out, {});
    for (const [k, v] of old.entries()) if (!['Length', 'Filter', 'DecodeParms', 'DL', 'Params'].includes(k.decodeText())) next.dict.set(k, v);
    if (params) {
      const copy = params.clone(w.lib.context);
      copy.set(N('Size'), w.lib.context.obj(out.length));
      copy.delete(N('CheckSum'));
      next.dict.set(N('Params'), copy);
    }
    const nextRef = w.lib.context.register(next);
    for (const k of ['F', 'UF']) if (ef.has(N(k))) ef.set(N(k), nextRef);
  }
  return true;
}

/** The entries of a name tree, in order. */
function nameTree(w: Walk, node: PDFDict | undefined, out: [string, PDFObject][] = [], depth = 0): [string, PDFObject][] {
  if (!node || depth > 32) return out;
  const names = array(w, node.get(N('Names')));
  if (names) for (let i = 0; i + 1 < names.size(); i += 2) out.push([textOf(w, names.get(i)) ?? '', names.get(i + 1)]);
  const kids = array(w, node.get(N('Kids')));
  if (kids) for (let i = 0; i < kids.size(); i++) nameTree(w, dict(w, kids.get(i)), out, depth + 1);
  return out;
}

export async function embeddedFiles(w: Walk): Promise<void> {
  const names = dict(w, catalog(w).get(N('Names')));
  const tree = dict(w, names?.get(N('EmbeddedFiles')));
  if (!names || !tree) return;
  const entries = nameTree(w, tree).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const next: [string, PDFObject][] = [];
  const used = new Set<string>();
  let changed = false;
  for (let i = 0; i < entries.length; i++) {
    const [key, fsObj] = entries[i]!;
    const loc = `embedded#${i}`;
    let newKey = seg(w, key, `${loc}/key`, 'file-name') ?? key;
    const fs = dict(w, fsObj);
    const keep = fs ? await embeddedFile(w, fs, loc, key) : true;
    if (!keep) {
      changed = true;
      count(w, 'pdf-embedded-removed');
      continue;
    }
    if (newKey !== key) changed = true;
    while (used.has(newKey)) newKey += '_';
    used.add(newKey);
    next.push([newKey, fsObj]);
  }
  if (w.write && changed) {
    next.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const arr = w.lib.context.obj([]);
    for (const [k, v] of next) {
      arr.push(pdfText(k));
      arr.push(v);
    }
    names.set(N('EmbeddedFiles'), w.lib.context.obj({ Names: arr }));
  }
  // associated files (PDF/A-3) name embedded files a second time; they are dropped with the files they point to
  if (w.write && changed) catalog(w).delete(N('AF'));
}

// ---------------------------------------------------------------- annotations

/**
 * Author, contents, subject, link targets and attached files of every annotation a page lists. The text in an
 * appearance stream is checked by PDFium later; a FreeText whose contents changed gets its appearance drawn anew
 * there. Widgets are form fields and are handled with the form.
 */
export async function annotations(w: Walk): Promise<void> {
  const pages = w.lib.getPages();
  for (let p = 0; p < pages.length; p++) {
    const pageNo = p + 1;
    const arr = array(w, pages[p]!.node.get(N('Annots')));
    if (!arr) continue;
    const remove: number[] = [];
    for (let i = 0; i < arr.size(); i++) {
      const ref = arr.get(i);
      const obj = dict(w, ref);
      if (!obj) continue;
      const num = refNum(ref);
      const type = nameOf(w, obj.get(N('Subtype'))) ?? '';
      const loc = `p${pageNo}#a${i}`;
      if (num !== undefined) w.annots.add(num);
      action(w, obj.get(N('A')), loc);
      if (type === 'Widget') continue;
      stringEntry(w, obj, 'T', `${loc}/T`, 'author');
      const contents = stringEntry(w, obj, 'Contents', `${loc}/Contents`, 'pdf-text');
      stringEntry(w, obj, 'Subj', `${loc}/Subj`, 'text', 'Subj');
      if (type === 'FileAttachment') {
        const fs = dict(w, obj.get(N('FS')));
        if (fs && !(await embeddedFile(w, fs, `${loc}/FS`))) {
          remove.push(i);
          count(w, 'pdf-embedded-removed');
          continue;
        }
      }
      if (!w.write) continue;
      // Rich text duplicates /Contents as XHTML and would keep the old text.
      obj.delete(N('RC'));
      if (contents && type === 'FreeText' && num !== undefined) w.redraw.add(num);
    }
    for (const i of remove.reverse()) arr.remove(i);
  }
}

// ---------------------------------------------------------------- form fields

interface Field {
  obj: PDFDict;
  ref: PDFObject;
  name: string;
  type: string;
}

function fields(w: Walk): Field[] {
  const form = dict(w, catalog(w).get(N('AcroForm')));
  const out: Field[] = [];
  if (!form) return out;
  const seen = new Set<number>();
  const visit = (o: PDFObject | undefined, prefix: string, ft: string, depth: number) => {
    const arr = array(w, o);
    if (!arr || depth > 32) return;
    for (let i = 0; i < arr.size(); i++) {
      const ref = arr.get(i);
      const f = dict(w, ref);
      if (!f) continue;
      const num = refNum(ref);
      if (num !== undefined) {
        if (seen.has(num)) continue;
        seen.add(num);
      }
      const part = textOf(w, f.get(N('T'))) ?? '';
      const name = prefix && part ? `${prefix}.${part}` : prefix || part;
      const type = nameOf(w, f.get(N('FT'))) ?? ft;
      const kids = array(w, f.get(N('Kids')));
      const fieldKids = kids && Array.from({ length: kids.size() }, (_, k) => dict(w, kids.get(k))).some((k) => k && textOf(w, k.get(N('T'))) !== undefined);
      if (fieldKids) visit(kids, name, type, depth + 1);
      else out.push({ obj: f, ref, name, type });
    }
  };
  visit(form.get(N('Fields')), '', '', 0);
  return out;
}

function label(w: Walk, f: Field): string {
  return textOf(w, f.obj.get(N('TU'))) || f.name;
}

/** Widgets of a terminal field, with their object numbers: the field itself when it has no kids, otherwise its kids. */
function widgetsOf(w: Walk, f: Field): { obj: PDFDict; num?: number }[] {
  const kids = array(w, f.obj.get(N('Kids')));
  if (!kids) return [{ obj: f.obj, num: refNum(f.ref) }];
  const out: { obj: PDFDict; num?: number }[] = [];
  for (let k = 0; k < kids.size(); k++) {
    const d = dict(w, kids.get(k));
    if (d) out.push({ obj: d, num: refNum(kids.get(k)) });
  }
  return out;
}

/** Rewrites the strings of an array in place; true when one changed. */
function stringsIn(w: Walk, arr: PDFArray, loc: (k: number) => string, lab: string): boolean {
  let dirty = false;
  for (let k = 0; k < arr.size(); k++) {
    const s = textOf(w, arr.get(k));
    if (s === undefined) continue;
    const out = seg(w, s, loc(k), 'cell', lab);
    if (out !== undefined) {
      arr.set(k, pdfText(out));
      dirty = true;
    }
  }
  return dirty;
}

/**
 * Text and choice values (with their options and defaults) as 'cell' segments labelled by the field's
 * tooltip or name. Signature values are dropped: the signature dictionary names the signer and the
 * PKCS#7 blob holds the certificate. XFA form data is dropped. Widgets whose value changed lose their
 * appearance, which PDFium draws anew from the new value.
 */
export function formFields(w: Walk): void {
  const all = fields(w);
  all.forEach((f, i) => {
    const loc = `form#${i}`;
    const lab = label(w, f);
    let dirty = false;
    if (f.type === 'Tx' || f.type === 'Ch') {
      const v = resolve(w, f.obj.get(N('V')));
      const oldV = textOf(w, v);
      const oldDV = textOf(w, f.obj.get(N('DV')));
      if (oldV !== undefined) {
        const out = seg(w, oldV, `${loc}/V`, 'cell', lab);
        if (out !== undefined) {
          f.obj.set(N('V'), pdfText(out));
          if (oldDV === oldV) f.obj.set(N('DV'), pdfText(out));
          dirty = true;
        }
      } else if (v instanceof PDFArray && stringsIn(w, v, (k) => `${loc}/V${k}`, lab)) dirty = true;
      if (oldDV !== undefined && oldDV !== oldV && stringEntry(w, f.obj, 'DV', `${loc}/DV`, 'cell', lab)) dirty = true;
      const opt = array(w, f.obj.get(N('Opt')));
      if (opt) {
        for (let k = 0; k < opt.size(); k++) {
          const item = resolve(w, opt.get(k));
          if (item instanceof PDFArray) {
            if (stringsIn(w, item, (j) => `${loc}/Opt${k}.${j}`, lab)) dirty = true;
          } else {
            const s = textOf(w, item);
            const out = s === undefined ? undefined : seg(w, s, `${loc}/Opt${k}`, 'cell', lab);
            if (out !== undefined) {
              opt.set(k, pdfText(out));
              dirty = true;
            }
          }
        }
      }
    } else if (f.type === 'Sig') {
      const v = dict(w, f.obj.get(N('V')));
      if (v) {
        stringEntry(w, v, 'Name', `${loc}/V/Name`, 'author');
        for (const k of ['Reason', 'Location', 'ContactInfo']) stringEntry(w, v, k, `${loc}/V/${k}`, 'metadata', k);
        if (w.write) {
          f.obj.delete(N('V'));
          for (const wd of widgetsOf(w, f)) wd.obj.delete(N('AP'));
          count(w, 'pdf-signature-removed');
        }
      }
    }
    if (dirty)
      for (const wd of widgetsOf(w, f)) {
        wd.obj.delete(N('AP'));
        if (wd.num !== undefined) w.widgets.add(wd.num);
      }
  });
  if (!w.write) return;
  const form = dict(w, catalog(w).get(N('AcroForm')));
  if (form?.has(N('XFA'))) {
    form.delete(N('XFA'));
    count(w, 'pdf-xfa-removed');
  }
  if (all.some((f) => f.type === 'Sig')) catalog(w).delete(N('Perms'));
  // a viewer draws a field PDFium could not draw from its value
  if (form && w.widgets.size > 0) form.set(N('NeedAppearances'), w.lib.context.obj(true));
}

// ---------------------------------------------------------------- whole-file sweep

const DROP_KEYS: [string, string][] = [
  ['Metadata', 'pdf-xmp-removed'], // XMP packets on the catalog, pages, images, fonts
  ['PieceInfo', 'pdf-pieceinfo-removed'], // application private data, e.g. the full Illustrator document
  ['Thumb', 'pdf-thumbnail-removed'], // page thumbnails show the original text as pixels
];

const STRUCT_KEYS = ['Alt', 'ActualText', 'E', 'T'];

/**
 * Visits every object once: structure elements' alternate and actual text become segments; in write
 * mode XMP, private application data and thumbnails are removed wherever they occur.
 */
export function sweep(w: Walk): void {
  for (const [ref, raw] of w.lib.context.enumerateIndirectObjects()) {
    const num = ref.objectNumber;
    const obj = raw instanceof PDFDict ? raw : raw instanceof PDFStream ? raw.dict : undefined;
    if (!obj) continue;
    const type = nameOf(w, obj.get(N('Type')));
    const isStructElem = type === 'StructElem' || (type === undefined && nameOf(w, obj.get(N('S'))) !== undefined && obj.has(N('P')) && obj.has(N('K')));
    if (isStructElem) for (const k of STRUCT_KEYS) stringEntry(w, obj, k, `obj${num}/${k}`, 'text', k);
    // an annotation no page lists (deleted in Preview, still named by the structure tree) may still be reached:
    // its author and text are masked like any other, and its appearance, shown nowhere, goes
    const sub = nameOf(w, obj.get(N('Subtype')));
    const annot = raw instanceof PDFDict && !w.annots.has(num) && sub !== undefined && sub !== 'Widget' && (type === 'Annot' || obj.get(N('Rect')) instanceof PDFArray);
    if (annot) {
      stringEntry(w, obj, 'T', `obj${num}/T`, 'author');
      stringEntry(w, obj, 'Contents', `obj${num}/Contents`, 'pdf-text');
      stringEntry(w, obj, 'Subj', `obj${num}/Subj`, 'text', 'Subj');
      if (w.write) for (const k of ['RC', 'AP']) obj.delete(N(k));
    }
    if (!w.write) continue;
    for (const [key, code] of DROP_KEYS) {
      if (!obj.has(N(key))) continue;
      obj.delete(N(key));
      count(w, code);
    }
  }
}

// ---------------------------------------------------------------- fonts no reader can read

// glyph names a reader can turn into letters: standard names, uniXXXX, uXXXX[XX], afiiNNNNN
const READABLE_GLYPH = /^(?:[A-Za-z]+(?:_[A-Za-z]+)*|uni(?:[0-9A-F]{4})+|u[0-9A-F]{4,6}|afii\d+|\.notdef)(?:\.\w+)?$/;

/**
 * A simple or Type3 font without ToUnicode whose Differences use made-up glyph names (g77, cid12): its text reads
 * as other letters, so no name in it can be found. Fonts in form objects count too.
 */
function unreadableFont(w: Walk, res: PDFDict | undefined, done: Set<PDFDict>): string | undefined {
  if (!res || done.has(res)) return undefined;
  done.add(res);
  const fonts = dict(w, res.get(N('Font')));
  if (fonts)
    for (const [k, v] of fonts.entries()) {
      const f = dict(w, v);
      if (!f || nameOf(w, f.get(N('Subtype'))) === 'Type0' || resolve(w, f.get(N('ToUnicode'))) instanceof PDFStream) continue;
      const diff = array(w, dict(w, f.get(N('Encoding')))?.get(N('Differences')));
      if (!diff) continue;
      for (let i = 0; i < diff.size(); i++) {
        const g = nameOf(w, diff.get(i));
        if (g !== undefined && !READABLE_GLYPH.test(g)) return k.decodeText();
      }
    }
  const xobjects = dict(w, res.get(N('XObject')));
  if (xobjects)
    for (const [, v] of xobjects.entries()) {
      const x = resolve(w, v);
      if (!(x instanceof PDFStream)) continue;
      const found = unreadableFont(w, dict(w, x.dict.get(N('Resources'))), done);
      if (found) return found;
    }
  return undefined;
}

/** Per page (from 1), the first font whose letters cannot be read. */
export function unreadableFonts(w: Walk): Map<number, string> {
  const out = new Map<number, string>();
  w.lib.getPages().forEach((page, i) => {
    const res = page.node.Resources();
    const found = unreadableFont(w, res, new Set());
    if (found) out.set(i + 1, found);
  });
  return out;
}
