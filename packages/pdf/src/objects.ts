// Text outside the page content: document info, XMP, bookmarks, annotations, form fields, embedded
// files, structure-tree alternate text. Each string is one segment; write mode puts the rewritten string back.

import type * as Mupdf from 'mupdf';
import { applyEdits, decodeEntities, parseAttrs, sameBytes, tokenizeXml } from '@antasar/mask-core';
import type { HandlerContext, SegmentKind } from '@antasar/mask-core';
import type { MuPDF } from './mupdf.ts';
import { listText, rethrowTrap } from './text.ts';

export interface Walk {
  mu: MuPDF;
  doc: Mupdf.PDFDocument;
  ctx: HandlerContext;
  write: boolean;
  /** Counts for the report: what was dropped or removed, by issue code. */
  dropped: Map<string, number>;
  /** Annotations the page walk handled; the object sweep takes the rest (one no page lists any more). */
  annots: Set<number>;
}

export function count(w: Walk, code: string, n = 1): void {
  w.dropped.set(code, (w.dropped.get(code) ?? 0) + n);
}

/** Line breaks as '\n', as the segment contract requires. */
function norm(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/** Calls rewrite on one string. In write mode returns the new text when it changed, and the replaced pieces. */
function rewriteString(w: Walk, text: string, loc: string, kind: SegmentKind, field?: string): { out?: string; replaced: string[] } {
  const t = norm(text);
  if (!t.trim()) return { replaced: [] };
  const edits = w.ctx.rewrite({ text: t, loc, ctx: field ? { kind, field } : { kind } });
  if (!w.write || !edits || edits.length === 0) return { replaced: [] };
  const out = applyEdits(t, edits);
  if (out === t) return { replaced: [] };
  return { out, replaced: edits.map((e) => t.slice(e.start, e.end)).filter((r) => r.trim()) };
}

/** Calls rewrite on one string. Returns the new text in write mode when it changed. */
export function seg(w: Walk, text: string, loc: string, kind: SegmentKind, field?: string): string | undefined {
  return rewriteString(w, text, loc, kind, field).out;
}

/** A string entry of a dictionary as a segment; written back in place. Returns true when it changed. */
export function stringEntry(w: Walk, dict: Mupdf.PDFObject, key: string, loc: string, kind: SegmentKind, field?: string): boolean {
  const v = dict.get(key);
  if (!v.isString()) return false;
  const out = seg(w, v.asString(), loc, kind, field);
  if (out === undefined) return false;
  dict.put(key, w.doc.newString(out));
  return true;
}

// ---------------------------------------------------------------- document info and XMP

const DATE_KEYS = new Set(['CreationDate', 'ModDate']);

export function info(w: Walk): void {
  const dict = w.doc.getTrailer().get('Info');
  if (!dict.isDictionary()) return;
  const keys: string[] = [];
  dict.forEach((_v, k) => keys.push(String(k)));
  for (const k of keys) if (!DATE_KEYS.has(k)) stringEntry(w, dict, k, `info/${k}`, 'metadata', k);
}

/** XMP is dropped in write mode (see sweep); in scan mode its text values are reported as metadata. */
export function xmp(w: Walk): void {
  const meta = w.doc.getTrailer().get('Root', 'Metadata');
  if (!meta.isStream()) return;
  let xml: string;
  try {
    const buf = meta.readStream();
    xml = new TextDecoder('utf-8').decode(buf.asUint8Array());
    buf.destroy();
  } catch (e) {
    rethrowTrap(e);
    return;
  }
  let tokens;
  try {
    tokens = tokenizeXml(xml);
  } catch (e) {
    rethrowTrap(e);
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
function action(w: Walk, a: Mupdf.PDFObject, loc: string): void {
  if (!a.isDictionary()) return;
  const s = a.get('S');
  const type = s.isName() ? s.asName() : '';
  if (type === 'URI') stringEntry(w, a, 'URI', `${loc}/URI`, 'attribute', 'URI');
  else if (type === 'Launch' || type === 'GoToR' || type === 'GoToE' || type === 'ImportData' || type === 'SubmitForm') {
    const f = a.get('F');
    if (f.isString()) stringEntry(w, a, 'F', `${loc}/F`, 'attribute', 'F');
    else if (f.isDictionary()) fileSpecNames(w, f, `${loc}/F`);
  }
}

export function outlines(w: Walk): void {
  const root = w.doc.getTrailer().get('Root', 'Outlines');
  if (!root.isDictionary()) return;
  const seen = new Set<number>();
  let n = 0;
  const visit = (first: Mupdf.PDFObject) => {
    let item = first;
    while (item.isDictionary()) {
      if (item.isIndirect()) {
        const num = item.asIndirect();
        if (seen.has(num)) return;
        seen.add(num);
      }
      const loc = `outline#${n++}`;
      stringEntry(w, item, 'Title', loc, 'pdf-text', 'bookmark');
      action(w, item.get('A'), loc);
      visit(item.get('First'));
      item = item.get('Next');
    }
  };
  visit(root.get('First'));
}

// ---------------------------------------------------------------- embedded files

function fileSpecNames(w: Walk, fs: Mupdf.PDFObject, loc: string): void {
  stringEntry(w, fs, 'UF', `${loc}/UF`, 'file-name');
  stringEntry(w, fs, 'F', `${loc}/F`, 'file-name');
  stringEntry(w, fs, 'Desc', `${loc}/Desc`, 'text', 'Desc');
}

function specName(fs: Mupdf.PDFObject, fallback: string): string {
  for (const k of ['UF', 'F']) {
    const v = fs.get(k);
    if (v.isString() && v.asString()) return v.asString();
  }
  return fallback;
}

/**
 * Names and contents of one embedded file. Contents go through ctx.recurse; a file no handler accepts
 * is a fail issue and, in write mode, is removed. Returns false when the caller must remove the file.
 */
export async function embeddedFile(w: Walk, fs: Mupdf.PDFObject, loc: string, key?: string): Promise<boolean> {
  const name = specName(fs, key ?? 'attachment');
  fileSpecNames(w, fs, loc);
  if (!fs.isDictionary() || !w.doc.isEmbeddedFile(fs)) return true;
  let bytes: Uint8Array;
  try {
    const buf = w.doc.getEmbeddedFileContents(fs);
    if (!buf) return true;
    bytes = buf.asUint8Array().slice();
    buf.destroy();
  } catch (e) {
    rethrowTrap(e);
    w.ctx.issue({ level: 'fail', code: 'pdf-embedded-unreadable', message: `Embedded file cannot be read: ${(e as Error).message}`, part: loc });
    return !w.write;
  }
  const out = await w.ctx.recurse(name, bytes);
  if (out === null) {
    w.ctx.issue({ level: 'fail', code: 'pdf-embedded-unsupported', message: 'Embedded file of an unsupported type; it cannot be checked', part: loc });
    return !w.write;
  }
  if (w.write && !sameBytes(out, bytes)) {
    for (const k of ['F', 'UF']) {
      const stream = fs.get('EF', k);
      if (!stream.isStream()) continue;
      stream.writeStream(out);
      const params = stream.get('Params');
      if (params.isDictionary()) {
        params.put('Size', out.length);
        params.delete('CheckSum');
      }
    }
  }
  return true;
}

export async function embeddedFiles(w: Walk): Promise<void> {
  if (!w.doc.getTrailer().get('Root', 'Names', 'EmbeddedFiles').isDictionary()) return;
  const files = w.doc.getEmbeddedFiles();
  const keys = Object.keys(files).sort();
  const next: Record<string, Mupdf.PDFObject> = {};
  let changed = false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const fs = files[key]!;
    const loc = `embedded#${i}`;
    let newKey = seg(w, key, `${loc}/key`, 'file-name') ?? key;
    const keep = await embeddedFile(w, fs, loc, key);
    if (!keep) {
      changed = true;
      count(w, 'pdf-embedded-removed');
      continue;
    }
    if (newKey !== key) changed = true;
    while (next[newKey]) newKey += '_';
    next[newKey] = fs;
  }
  if (w.write && changed) w.doc._rewriteEmbeddedFiles(next);
}

// ---------------------------------------------------------------- annotations

const NO_APPEARANCE_TEXT = new Set(['Link', 'Popup', 'Widget', 'Redact']);

function annotTextBlocks(annot: Mupdf.PDFAnnotation): string[] {
  let list: Mupdf.DisplayList | undefined;
  try {
    list = annot.toDisplayList();
    return listText(list).blocks.map((b) => b.text);
  } catch (e) {
    rethrowTrap(e);
    return [];
  } finally {
    list?.destroy();
  }
}

/**
 * Author, contents, subject, link targets, attached files and the text in the appearance stream of every
 * annotation on a page, read from the page's /Annots array (MuPDF's annotation list leaves out links).
 * A FreeText appearance is regenerated from the new contents; any other annotation whose appearance still
 * shows replaced text is removed. Widgets are form fields and are handled with the form.
 */
export async function annotations(w: Walk, page: Mupdf.PDFPage, pageNo: number): Promise<void> {
  const arr = page.getObject().get('Annots');
  if (!arr.isArray() || arr.length === 0) return;
  const byNum = new Map<number, Mupdf.PDFAnnotation>();
  for (const a of page.getAnnotations()) {
    const o = a.getObject();
    if (o.isIndirect()) byNum.set(o.asIndirect(), a);
  }
  const remove: { obj: Mupdf.PDFObject; annot: Mupdf.PDFAnnotation | undefined }[] = [];
  for (let i = 0; i < arr.length; i++) {
    const obj = arr.get(i);
    if (!obj.isDictionary()) continue;
    const sub = obj.get('Subtype');
    const type = sub.isName() ? sub.asName() : '';
    const loc = `p${pageNo}#a${i}`;
    if (obj.isIndirect()) w.annots.add(obj.asIndirect());
    action(w, obj.get('A'), loc);
    if (type === 'Widget') continue;
    const annot = obj.isIndirect() ? byNum.get(obj.asIndirect()) : undefined;
    stringEntry(w, obj, 'T', `${loc}/T`, 'author');
    const contents = obj.get('Contents');
    let newContents: string | undefined;
    if (contents.isString()) newContents = seg(w, contents.asString(), `${loc}/Contents`, 'pdf-text');
    stringEntry(w, obj, 'Subj', `${loc}/Subj`, 'text', 'Subj');
    if (type === 'FileAttachment') {
      const fs = obj.get('FS');
      if (fs.isDictionary() && !(await embeddedFile(w, fs, `${loc}/FS`))) {
        remove.push({ obj, annot });
        count(w, 'pdf-embedded-removed');
        continue;
      }
    }

    let apEdits = false;
    const before = annot && !NO_APPEARANCE_TEXT.has(type) ? annotTextBlocks(annot) : [];
    const replaced: string[] = [];
    before.forEach((text, k) => {
      const r = rewriteString(w, text, `${loc}/ap#b${k}`, 'pdf-text');
      if (r.out !== undefined) {
        apEdits = true;
        replaced.push(...r.replaced);
      }
    });

    if (!w.write) continue;
    if (newContents !== undefined) {
      if (type === 'FreeText' && annot) annot.setContents(newContents);
      else obj.put('Contents', w.doc.newString(newContents));
    }
    // Rich text duplicates /Contents as XHTML and would keep the old text.
    if (!obj.get('RC').isNull()) obj.delete('RC');
    if (type === 'FreeText' && annot && newContents !== undefined) annot.update();
    if (apEdits) {
      // Keep the annotation only if its (regenerated) appearance no longer shows replaced text.
      const after = type === 'FreeText' && annot ? annotTextBlocks(annot).join('\n') : null;
      const stale = after === null || replaced.some((t) => after.includes(t));
      if (stale) {
        remove.push({ obj, annot });
        count(w, 'pdf-annotation-removed');
      }
    }
  }
  for (const r of remove) {
    if (r.annot) page.deleteAnnotation(r.annot);
    else
      for (let i = arr.length - 1; i >= 0; i--) {
        const o = arr.get(i);
        if (o.isIndirect() && r.obj.isIndirect() && o.asIndirect() === r.obj.asIndirect()) arr.delete(i);
      }
  }
}

// ---------------------------------------------------------------- form fields

interface Field {
  obj: Mupdf.PDFObject;
  name: string;
  type: string;
}

function fields(w: Walk): Field[] {
  const form = w.doc.getTrailer().get('Root', 'AcroForm');
  const out: Field[] = [];
  if (!form.isDictionary()) return out;
  const seen = new Set<number>();
  const visit = (arr: Mupdf.PDFObject, prefix: string, ft: string) => {
    if (!arr.isArray()) return;
    for (let i = 0; i < arr.length; i++) {
      const f = arr.get(i);
      if (!f.isDictionary()) continue;
      if (f.isIndirect()) {
        if (seen.has(f.asIndirect())) continue;
        seen.add(f.asIndirect());
      }
      const t = f.get('T');
      const part = t.isString() ? t.asString() : '';
      const name = prefix && part ? `${prefix}.${part}` : prefix || part;
      const ftObj = f.get('FT');
      const type = ftObj.isName() ? ftObj.asName() : ft;
      const kids = f.get('Kids');
      const fieldKids = kids.isArray() && Array.from({ length: kids.length }, (_, k) => kids.get(k, 'T')).some((t) => t.isString());
      if (fieldKids) visit(kids, name, type);
      else out.push({ obj: f, name, type });
    }
  };
  visit(form.get('Fields'), '', '');
  return out;
}

function label(f: Field): string {
  const tu = f.obj.get('TU');
  return tu.isString() && tu.asString() ? tu.asString() : f.name;
}

/** Widgets of a terminal field: the field itself when it has no kids, otherwise its kids. */
function widgetsOf(f: Field): Mupdf.PDFObject[] {
  const kids = f.obj.get('Kids');
  if (!kids.isArray()) return [f.obj];
  return Array.from({ length: kids.length }, (_, k) => kids.get(k));
}

/**
 * Text and choice values (with their options and defaults) as 'cell' segments labelled by the field's
 * tooltip or name. Signature values are dropped: the signature dictionary names the signer and the
 * PKCS#7 blob holds the certificate. XFA form data is dropped. Returns whether appearances must be rebuilt.
 */
export function formFields(w: Walk): number[] {
  const changed: number[] = [];
  const all = fields(w);
  all.forEach((f, i) => {
    const loc = `form#${i}`;
    const lab = label(f);
    let dirty = false;
    if (f.type === 'Tx' || f.type === 'Ch') {
      const v = f.obj.get('V');
      const dv = f.obj.get('DV');
      const oldV = v.isString() ? v.asString() : undefined;
      if (oldV !== undefined) {
        const out = seg(w, oldV, `${loc}/V`, 'cell', lab);
        if (out !== undefined) {
          f.obj.put('V', w.doc.newString(out));
          if (dv.isString() && dv.asString() === oldV) f.obj.put('DV', w.doc.newString(out));
          dirty = true;
        }
      } else if (v.isArray()) {
        for (let k = 0; k < v.length; k++) {
          const item = v.get(k);
          if (!item.isString()) continue;
          const out = seg(w, item.asString(), `${loc}/V${k}`, 'cell', lab);
          if (out !== undefined) {
            v.put(k, w.doc.newString(out));
            dirty = true;
          }
        }
      }
      if (dv.isString() && dv.asString() !== oldV && stringEntry(w, f.obj, 'DV', `${loc}/DV`, 'cell', lab)) dirty = true;
      const opt = f.obj.get('Opt');
      if (opt.isArray()) {
        for (let k = 0; k < opt.length; k++) {
          const item = opt.get(k);
          if (item.isString()) {
            const out = seg(w, item.asString(), `${loc}/Opt${k}`, 'cell', lab);
            if (out !== undefined) {
              opt.put(k, w.doc.newString(out));
              dirty = true;
            }
          } else if (item.isArray()) {
            for (let j = 0; j < item.length && j < 2; j++) {
              const s = item.get(j);
              if (!s.isString()) continue;
              const out = seg(w, s.asString(), `${loc}/Opt${k}.${j}`, 'cell', lab);
              if (out !== undefined) {
                item.put(j, w.doc.newString(out));
                dirty = true;
              }
            }
          }
        }
      }
    } else if (f.type === 'Sig') {
      const v = f.obj.get('V');
      if (v.isDictionary()) {
        stringEntry(w, v, 'Name', `${loc}/V/Name`, 'author');
        for (const k of ['Reason', 'Location', 'ContactInfo']) stringEntry(w, v, k, `${loc}/V/${k}`, 'metadata', k);
        if (w.write) {
          f.obj.delete('V');
          for (const wd of widgetsOf(f)) wd.delete('AP');
          count(w, 'pdf-signature-removed');
        }
      }
    }
    if (dirty) for (const wd of widgetsOf(f)) if (wd.isIndirect()) changed.push(wd.asIndirect());
  });
  if (w.write) {
    const root = w.doc.getTrailer().get('Root');
    const form = w.doc.getTrailer().get('Root', 'AcroForm');
    if (form.isDictionary() && !form.get('XFA').isNull()) {
      form.delete('XFA');
      count(w, 'pdf-xfa-removed');
    }
    if (root.isDictionary() && all.some((f) => f.type === 'Sig')) root.delete('Perms');
  }
  return changed;
}

/** Rebuilds the appearance of widgets whose value changed, so the page shows the new value. */
export function refreshWidgets(page: Mupdf.PDFPage, changed: Set<number>): boolean {
  let touched = false;
  for (const wd of page.getWidgets()) {
    const obj = wd.getObject();
    if (!obj.isIndirect() || !changed.has(obj.asIndirect())) continue;
    touched = true;
    const value = wd.getValue();
    if (wd.isText()) wd.setTextValue(value);
    else {
      obj.delete('AP');
      wd.setChoiceValue(value);
    }
    wd.update();
  }
  return touched;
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
  const n = w.doc.countObjects();
  for (let num = 1; num < n; num++) {
    let obj: Mupdf.PDFObject;
    try {
      obj = w.doc.newIndirect(num).resolve();
    } catch (e) {
      rethrowTrap(e);
      continue;
    }
    if (!obj.isDictionary()) continue;
    const type = obj.get('Type');
    const isStructElem = (type.isName() && type.asName() === 'StructElem') || (type.isNull() && obj.get('S').isName() && !obj.get('P').isNull() && !obj.get('K').isNull());
    if (isStructElem) for (const k of STRUCT_KEYS) stringEntry(w, obj, k, `obj${num}/${k}`, 'text', k);
    // an annotation no page lists (deleted in Preview, still named by the structure tree) is kept by garbage
    // collection: its author and text are masked like any other, and its appearance, shown nowhere, goes
    const sub = obj.get('Subtype');
    const annot = !w.annots.has(num) && sub.isName() && sub.asName() !== 'Widget' && ((type.isName() && type.asName() === 'Annot') || obj.get('Rect').isArray());
    if (annot) {
      stringEntry(w, obj, 'T', `obj${num}/T`, 'author');
      stringEntry(w, obj, 'Contents', `obj${num}/Contents`, 'pdf-text');
      stringEntry(w, obj, 'Subj', `obj${num}/Subj`, 'text', 'Subj');
      if (w.write) for (const k of ['RC', 'AP']) if (!obj.get(k).isNull()) obj.delete(k);
    }
    if (!w.write) continue;
    for (const [key, code] of DROP_KEYS) {
      if (obj.get(key).isNull()) continue;
      obj.delete(key);
      count(w, code);
    }
  }
}
