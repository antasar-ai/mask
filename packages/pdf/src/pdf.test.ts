import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import * as mu from 'mupdf';
import { emlHandler, HandlerRegistry, MaskJob, SkipFileError, applyEdits, encode1252 } from '@antasar/mask-core';
import { collectSegments, namesModel, rewriteWith, testLexicon, writeBothWays } from '@antasar/mask-core/testing';
import type { FormatHandler, Segment } from '@antasar/mask-core';
import { PdfEngineError, pdfHandler } from './index.ts';
import { loadPdfium } from './pdfium.ts';
import { distribute } from './redact.ts';

// ---------------------------------------------------------------- fixtures, built with MuPDF itself

/** A minimal handler for embedded .txt files, so recursion can be tested without other packages. */
const txtHandler: FormatHandler = {
  id: 'txt',
  accepts: (name) => name.endsWith('.txt'),
  async process(input, ctx) {
    const text = new TextDecoder().decode(input);
    const edits = ctx.rewrite({ text, loc: 'txt#0', ctx: { kind: 'paragraph' } });
    if (ctx.mode !== 'write' || !edits) return input;
    return new TextEncoder().encode(applyEdits(text, edits));
  },
  async verify() {
    return { ok: true, problems: [] };
  },
};
const registry = new HandlerRegistry([pdfHandler, txtHandler]);

const XMP = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Word for Max Mustermann"><dc:creator><rdf:Seq><rdf:li>Max Mustermann</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

function save(doc: mu.PDFDocument, options = 'compress'): Uint8Array {
  const buf = doc.saveToBuffer(options);
  const out = buf.asUint8Array().slice();
  buf.destroy();
  return out;
}

function report(): Uint8Array {
  const doc = new mu.PDFDocument();
  const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
  const xres = doc.addObject({ Font: { F1: helv } });
  const stamp = doc.addStream('BT /F1 10 Tf 0 0 Td (Approved by Erika Musterfrau) Tj ET', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, -5, 300, 15],
    Resources: xres,
  });
  const res = doc.addObject({ Font: { F1: helv }, XObject: { X1: stamp } });
  const page1 = [
    'BT /F1 16 Tf 72 770 Td (Project status report) Tj ET',
    'BT /F1 11 Tf 72 730 Td (Owner: Max Mustermann, phone on request) Tj 0 -14 Td (Reviewed with J\\374rgen Wei\\337 on Monday.) Tj ET',
    'BT /F1 11 Tf 72 660 Td (The steering committee chair is Max) Tj 0 -14 Td (M\\374ller from the finance team.) Tj ET',
    'q 1 0 0 1 72 600 cm /X1 Do Q',
    'q 0 0 1 rg 72 540 200 20 re f Q BT 1 1 1 rg /F1 11 Tf 76 546 Td (Contact Max Mustermann) Tj ET',
  ].join('\n');
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, page1));
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 90, res, 'BT /F1 14 Tf 72 500 Td (Rotated page names Max Mustermann too) Tj ET'));

  doc.setMetaData('info:Author', 'Max Mustermann');
  doc.setMetaData('info:Title', 'Report by Max Mustermann');
  doc.setMetaData('info:Subject', 'Status');
  doc.setMetaData('info:Keywords', 'Mustermann, status');
  doc.setMetaData('info:Creator', 'Word');
  doc.getTrailer().get('Root').put('Metadata', doc.addStream(XMP, { Type: 'Metadata', Subtype: 'XML' }));

  const it = doc.outlineIterator();
  it.insert({ title: 'Notes for Max Mustermann', uri: '#page=1', open: true });
  it.destroy();

  const fs = doc.addEmbeddedFile('Max Mustermann notes.txt', 'text/plain', 'Notes taken by Max Mustermann', new Date(0), new Date(0));
  doc.insertEmbeddedFile('Max Mustermann notes.txt', fs);

  const pageObj = doc.findPage(0);
  const field = doc.addObject({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Tx',
    T: '(applicant)',
    TU: '(Applicant name)',
    V: '(Max Mustermann)',
    DA: '(/Helv 10 Tf 0 g)',
    Rect: [72, 400, 300, 420],
    F: 4,
    P: pageObj,
  });
  pageObj.put('Annots', doc.newArray());
  pageObj.get('Annots').push(field);
  doc.getTrailer().get('Root').put('AcroForm', doc.addObject({ Fields: [field], DA: '(/Helv 0 Tf 0 g)', DR: { Font: { Helv: helv } } }));

  const page = doc.loadPage(0);
  const note = page.createAnnotation('Text');
  note.setRect([500, 760, 520, 780]);
  note.setAuthor('Erika Musterfrau');
  note.setContents('Please check with Max Mustermann');
  const free = page.createAnnotation('FreeText');
  free.setRect([300, 60, 560, 90]);
  free.setAuthor('Erika Musterfrau');
  free.setContents('Call Max Mustermann');
  page.createLink([72, 100, 300, 120], 'mailto:max.mustermann@example.com');
  for (const w of page.getWidgets()) w.setTextValue('Max Mustermann');
  page.update();
  page.destroy();
  const out = save(doc);
  doc.destroy();
  return out;
}

const MAP = {
  'Max Mustermann': 'Jan Schmidt',
  'Erika Musterfrau': 'Anna Becker',
  'Jürgen Weiß': 'Paul Wagner',
  'Max Müller': 'Tom Richter',
  'max.mustermann': 'jan.schmidt',
  Mustermann: 'Schmidt',
};
const ORIGINAL = ['Mustermann', 'Musterfrau', 'Jürgen', 'Weiß', 'Müller'];

/** All text a raw-byte reader could find: the file with every Flate stream inflated. */
function rawText(pdf: Uint8Array): string {
  const s = Buffer.from(pdf).toString('latin1');
  let out = s;
  const re = /stream\r?\n/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    try {
      out += Buffer.from(inflateSync(Buffer.from(pdf.subarray(start, end)))).toString('latin1');
    } catch {
      // not Flate
    }
  }
  return out;
}

const PDFTOTEXT = ['/opt/homebrew/bin/pdftotext', 'pdftotext'].find((p) => spawnSync(p, ['-v']).status === 0);

function pdftotext(pdf: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), 'mask-pdf-'));
  try {
    const file = join(dir, 'in.pdf');
    writeFileSync(file, pdf);
    const r = spawnSync(PDFTOTEXT!, ['-enc', 'UTF-8', file, '-'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pageCount(pdf: Uint8Array): number {
  const doc = new mu.PDFDocument(pdf);
  const n = doc.countPages();
  doc.destroy();
  return n;
}

/** A PDF string literal of text in WinAnsiEncoding. */
function lit(text: string): string {
  return `(${[...encode1252(text)].map((b) => (b < 0x20 || b > 0x7e || b === 0x28 || b === 0x29 || b === 0x5c ? `\\${b.toString(8).padStart(3, '0')}` : String.fromCharCode(b))).join('')})`;
}

/** One A4 page drawing content with Helvetica (WinAnsi) as /F1, and optional extra resources. */
function onePage(content: string, extra: (doc: mu.PDFDocument) => Record<string, unknown> = () => ({})): Uint8Array {
  const doc = new mu.PDFDocument();
  const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: helv }, ...extra(doc) }), content));
  const out = save(doc);
  doc.destroy();
  return out;
}

/** Baseline origin of each character of page 1, as "c@x,y". */
function charPositions(pdf: Uint8Array): string[] {
  const doc = new mu.PDFDocument(pdf);
  const out: string[] = [];
  doc.loadPage(0).toStructuredText('').walk({
    onChar: (c, origin) => {
      if (c.trim()) out.push(`${c}@${origin[0].toFixed(1)},${origin[1].toFixed(1)}`);
    },
  });
  doc.destroy();
  return out;
}

/** Page text as MuPDF reads it: an independent reader for what the handler drew. */
function muText(pdf: Uint8Array): string {
  const doc = mu.Document.openDocument(pdf, 'application/pdf');
  try {
    let out = '';
    for (let i = 0; i < doc.countPages(); i++) out += doc.loadPage(i).toStructuredText().asText();
    return out;
  } finally {
    doc.destroy();
  }
}

const pageTextOf = async (pdf: Uint8Array) => (await collectSegments(pdfHandler, pdf)).filter((s) => s.ctx.kind === 'pdf-text').map((s) => s.text).join('\n');

const ctx = { path: 'test.pdf', mode: 'write' as const, rewrite: () => undefined, recurse: async () => null, issue: () => {} };

// ---------------------------------------------------------------- tests

describe('pdfHandler', () => {
  it('accepts PDFs by magic bytes', () => {
    expect(pdfHandler.accepts('x.bin', new TextEncoder().encode('%PDF-1.7\n'))).toBe(true);
    expect(pdfHandler.accepts('x.pdf', new TextEncoder().encode('PK\u0003\u0004'))).toBe(false);
  });

  it('finds text blocks, metadata, annotations, bookmarks, fields and embedded files', async () => {
    const segs = await collectSegments(pdfHandler, report(), 'report.pdf', registry);
    const find = (pred: (s: Segment) => boolean) => segs.filter(pred);
    const locs = segs.map((s) => s.loc);
    expect(new Set(locs).size).toBe(locs.length);

    const body = find((s) => s.ctx.kind === 'pdf-text' && /^p\d+#b\d+$/.test(s.loc));
    expect(body.some((s) => s.text.includes('Owner: Max Mustermann') && s.text.includes(' Reviewed with Jürgen Weiß'))).toBe(true);
    expect(body.some((s) => s.text.includes('chair is Max Müller from'))).toBe(true);
    expect(body.some((s) => s.loc.startsWith('p1#') && s.text.includes('Approved by Erika Musterfrau'))).toBe(true);
    expect(body.some((s) => s.loc.startsWith('p2#') && s.text.includes('Max Mustermann'))).toBe(true);

    expect(find((s) => s.ctx.kind === 'metadata' && s.ctx.field === 'Author')[0]?.text).toBe('Max Mustermann');
    expect(find((s) => s.ctx.kind === 'metadata' && s.ctx.field === 'Title')[0]?.text).toBe('Report by Max Mustermann');
    expect(find((s) => s.loc.startsWith('xmp#') && s.ctx.field === 'dc:creator')[0]?.text).toBe('Max Mustermann');
    expect(find((s) => s.ctx.kind === 'author').map((s) => s.text)).toContain('Erika Musterfrau');
    expect(find((s) => s.loc.endsWith('/Contents')).map((s) => s.text)).toContain('Please check with Max Mustermann');
    expect(find((s) => s.loc.includes('/ap#')).some((s) => s.text.includes('Call Max Mustermann'))).toBe(true);
    expect(find((s) => s.ctx.kind === 'attribute')[0]?.text).toBe('mailto:max.mustermann@example.com');
    expect(find((s) => s.loc.startsWith('outline#'))[0]?.text).toBe('Notes for Max Mustermann');
    expect(find((s) => s.ctx.kind === 'cell')[0]).toMatchObject({ text: 'Max Mustermann', ctx: { field: 'Applicant name' } });
    expect(find((s) => s.ctx.kind === 'file-name').map((s) => s.text)).toContain('Max Mustermann notes.txt');
    expect(find((s) => s.loc.endsWith('>txt#0'))[0]?.text).toBe('Notes taken by Max Mustermann');
  });

  it('replaces names everywhere and keeps the page count', async () => {
    const input = report();
    const { output, issues } = await rewriteWith(pdfHandler, input, MAP, 'report.pdf', registry);
    expect(issues.filter((i) => i.level === 'fail')).toEqual([]);
    expect(pageCount(output)).toBe(pageCount(input));
    expect(await pdfHandler.verify(output, ctx)).toEqual({ ok: true, problems: [] });

    // a second scan of the output finds no original name, in any part
    const again = await collectSegments(pdfHandler, output, 'report.pdf', registry);
    for (const s of again) for (const name of ORIGINAL) expect(s.text, s.loc).not.toContain(name);
    expect(again.find((s) => s.ctx.field === 'Author')?.text).toBe('Jan Schmidt');
    expect(again.find((s) => s.ctx.kind === 'file-name')?.text).toBe('Jan Schmidt notes.txt');
    expect(again.find((s) => s.loc.endsWith('>txt#0'))?.text).toBe('Notes taken by Jan Schmidt');
    expect(again.some((s) => s.loc.startsWith('xmp#'))).toBe(false);

    // nothing left in the bytes either, compressed or not
    const raw = rawText(output);
    for (const name of ['Mustermann', 'Musterfrau']) expect(raw).not.toContain(name);
  });

  it.skipIf(!PDFTOTEXT)('pdftotext shows the substitutes and none of the originals', async () => {
    const { output } = await rewriteWith(pdfHandler, report(), MAP, 'report.pdf', registry);
    const text = pdftotext(output);
    for (const name of ORIGINAL) expect(text).not.toContain(name);
    for (const sub of ['Owner: Jan Schmidt', 'Paul Wagner', 'Tom', 'Richter', 'Anna Becker', 'Contact Jan Schmidt', 'Call Jan Schmidt']) expect(text).toContain(sub);
    // text around the replacements survives
    for (const kept of ['Project status report', 'Reviewed with', 'on Monday.', 'from the finance team.', 'Rotated page names']) expect(text).toContain(kept);
  });

  it('masks an annotation that no page lists but another object still names', async () => {
    const doc = new mu.PDFDocument();
    const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: helv } }), 'BT /F1 12 Tf 72 720 Td (Prepared by the project office) Tj ET'));
    // deleted from the page in Preview, still named by the structure tree: garbage collection keeps it
    const note = doc.addObject({ Type: 'Annot', Subtype: 'FreeText', Rect: [70, 250, 245, 275], T: '(Max Mustermann)', Contents: '(Call Max Mustermann)' });
    doc.getTrailer().get('Root').put('StructTreeRoot', doc.addObject({ Type: 'StructTreeRoot', K: doc.addObject({ Type: 'OBJR', Obj: note }) }));
    const input = save(doc);
    doc.destroy();
    const segs = await collectSegments(pdfHandler, input);
    expect(segs.map((x) => x.text)).toEqual(expect.arrayContaining(['Max Mustermann', 'Call Max Mustermann']));
    const { output } = await rewriteWith(pdfHandler, input, MAP);
    expect(rawText(output)).not.toContain('Mustermann');
    expect(rawText(output)).toContain('Call Jan Schmidt');
  });

  it('drops older revisions of an incrementally updated file', async () => {
    const doc = new mu.PDFDocument();
    const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    const res = doc.addObject({ Font: { F1: helv } });
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, 'BT /F1 12 Tf 72 720 Td (Prepared by Max Mustermann) Tj ET'));
    doc.setMetaData('info:Author', 'Max Mustermann');
    const v1 = save(doc, 'decompress');
    doc.destroy();

    const edit = new mu.PDFDocument(v1);
    edit.setMetaData('info:Author', 'Project office');
    const page = edit.findPage(0);
    page.put('Contents', edit.addStream('BT /F1 12 Tf 72 720 Td (Prepared by the project office) Tj ET', {}));
    const v2 = save(edit, 'incremental');
    edit.destroy();

    const check = new mu.PDFDocument(v2);
    expect(check.countVersions()).toBe(2);
    check.destroy();
    expect(rawText(v2)).toContain('Mustermann');
    // the current revision has no name, so the scan finds none
    const segs = await collectSegments(pdfHandler, v2);
    expect(segs.some((s) => s.text.includes('Mustermann'))).toBe(false);

    const { output } = await rewriteWith(pdfHandler, v2, {});
    expect(rawText(output)).not.toContain('Mustermann');
    const out = new mu.PDFDocument(output);
    expect(out.countVersions()).toBe(1);
    out.destroy();
    expect(await pdfHandler.verify(output, ctx)).toMatchObject({ ok: true });
  });

  it('skips encrypted and scanned files', async () => {
    const doc = new mu.PDFDocument();
    const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: helv } }), 'BT /F1 12 Tf 72 720 Td (Max Mustermann) Tj ET'));
    const locked = save(doc, 'encrypt=aes-128,user-password=secret,owner-password=owner');
    const ownerOnly = save(doc, 'encrypt=aes-128,owner-password=owner');
    doc.destroy();
    await expect(collectSegments(pdfHandler, locked)).rejects.toMatchObject({ name: 'SkipFileError', reason: 'encrypted' });
    await expect(collectSegments(pdfHandler, ownerOnly)).rejects.toMatchObject({ name: 'SkipFileError', reason: 'encrypted' });

    const scan = new mu.PDFDocument();
    const pix = new mu.Pixmap(mu.ColorSpace.DeviceRGB, [0, 0, 32, 32], false);
    pix.clear(200);
    const img = scan.addImage(new mu.Image(pix));
    scan.insertPage(-1, scan.addPage([0, 0, 595, 842], 0, scan.addObject({ XObject: { Im0: img } }), 'q 595 0 0 842 0 0 cm /Im0 Do Q'));
    const scanned = save(scan);
    scan.destroy();
    const err = await collectSegments(pdfHandler, scanned).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkipFileError);
    expect((err as SkipFileError).reason).toBe('scanned');
  });

  it('skips a text PDF with one scanned page, and one whose OCR layer lies over the page image', async () => {
    const pix = new mu.Pixmap(mu.ColorSpace.DeviceRGB, [0, 0, 32, 32], false);
    pix.clear(200);
    // a contract with a scanned signature page
    const mixed = new mu.PDFDocument();
    const helv = mixed.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    mixed.insertPage(-1, mixed.addPage([0, 0, 595, 842], 0, mixed.addObject({ Font: { F1: helv } }), 'BT /F1 12 Tf 72 720 Td (Vertrag mit Max Mustermann) Tj ET'));
    const img = mixed.addImage(new mu.Image(pix));
    mixed.insertPage(-1, mixed.addPage([0, 0, 595, 842], 0, mixed.addObject({ XObject: { Im0: img } }), 'q 595 0 0 842 0 0 cm /Im0 Do Q'));
    const withScan = save(mixed);
    mixed.destroy();
    await expect(collectSegments(pdfHandler, withScan)).rejects.toMatchObject({ name: 'SkipFileError', reason: 'scanned' });

    // OCR: invisible text (render mode 3) over the scan
    const ocr = new mu.PDFDocument();
    const f = ocr.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    const im = ocr.addImage(new mu.Image(pix));
    ocr.insertPage(-1, ocr.addPage([0, 0, 595, 842], 0, ocr.addObject({ Font: { F1: f }, XObject: { Im0: im } }), 'q 595 0 0 842 0 0 cm /Im0 Do Q BT 3 Tr /F1 12 Tf 72 720 Td (Max Mustermann) Tj ET'));
    const scannedOcr = save(ocr);
    ocr.destroy();
    const res = await rewriteWith(pdfHandler, scannedOcr, MAP, 'scan.pdf', registry).catch((e: unknown) => e);
    expect(res).toMatchObject({ name: 'SkipFileError', reason: 'scanned' });
  });

  it('removes text drawn with a Type3 font and leaves its neighbours', async () => {
    const doc = new mu.PDFDocument();
    const glyph = () => doc.addStream('600 0 0 0 500 700 d1 0 0 500 700 re f', {});
    const t3 = doc.addObject({
      Type: 'Font',
      Subtype: 'Type3',
      FontBBox: [0, 0, 600, 700],
      FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      CharProcs: { M: glyph(), a: glyph(), x: glyph() },
      Encoding: { Type: 'Encoding', Differences: [77, 'M', 97, 'a', 120, 'x'] },
      FirstChar: 77,
      LastChar: 120,
      Widths: Array.from({ length: 44 }, (_, i) => ([0, 20, 43].includes(i) ? 600 : 0)),
      Resources: {},
    });
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { T3: t3 } }), 'BT /T3 12 Tf 72 720 Td (Max xaM Max) Tj ET'));
    const input = save(doc);
    doc.destroy();
    const { output } = await rewriteWith(pdfHandler, input, { Max: 'Jan' });
    const text = (await collectSegments(pdfHandler, output)).map((s) => s.text).join('\n');
    expect(text).not.toContain('Max');
    expect(text).toContain('xaM');
    expect(text.match(/Jan/g)).toHaveLength(2);
  });

  it('skips a page whose font maps its glyphs to no letters, which no rule could read', async () => {
    const doc = new mu.PDFDocument();
    const glyph = () => doc.addStream('600 0 0 0 500 700 d1 0 0 500 700 re f', {});
    const chars = [...new Set('Mustermann')];
    const t3 = doc.addObject({
      Type: 'Font',
      Subtype: 'Type3',
      FontBBox: [0, 0, 600, 700],
      FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      CharProcs: Object.fromEntries(chars.map((c) => [`g${c.charCodeAt(0)}`, glyph()])),
      Encoding: { Type: 'Encoding', Differences: chars.flatMap((c) => [c.charCodeAt(0), `g${c.charCodeAt(0)}`]) },
      FirstChar: 32,
      LastChar: 126,
      Widths: Array.from({ length: 95 }, () => 600),
      Resources: {},
    });
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { T3: t3 } }), 'BT /T3 12 Tf 72 720 Td (Mustermann) Tj ET'));
    const input = save(doc);
    doc.destroy();
    await expect(collectSegments(pdfHandler, input)).rejects.toMatchObject({ name: 'SkipFileError', reason: 'scanned' });
  });

  it('skips text it cannot remove, such as a name in ActualText, with a reason', async () => {
    const doc = new mu.PDFDocument();
    const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    const content = '/Span <</ActualText (Max Mustermann)>> BDC BT /F1 11 Tf 72 700 Td (Max Mustermann) Tj ET EMC\nBT /F1 11 Tf 72 650 Td (Hallo) Tj ET';
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: helv } }), content));
    const input = save(doc);
    doc.destroy();
    await expect(rewriteWith(pdfHandler, input, MAP)).rejects.toBeInstanceOf(SkipFileError);
  });

  it("keeps line positions when lines use TD leading with the ' and \" operators", async () => {
    const doc = new mu.PDFDocument();
    const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    const content = `BT /F1 12 Tf 72 720 Td (Owner Smith) Tj 0 -14 TD (second line) Tj (Smith third) ' 0 0 (fourth Smith) " (fifth line) ' ET`;
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: helv } }), content));
    const input = save(doc);
    doc.destroy();
    const { output } = await rewriteWith(pdfHandler, input, { Smith: 'Jones' });
    const out = new mu.PDFDocument(output);
    const lines: string[] = [];
    out.loadPage(0).toStructuredText('').walk({
      beginLine: () => lines.push(''),
      onChar: (c, origin) => {
        lines[lines.length - 1] += lines[lines.length - 1] ? c : `${Math.round(origin[1])}:${c}`;
      },
    });
    out.destroy();
    expect(lines.join('|')).not.toContain('Smith');
    for (const l of ['136:second line', '150: third', '164:fourth ', '178:fifth line']) expect(lines).toContain(l);
  });

  it('keeps the rest of a kerned TJ line in place under character spacing', async () => {
    const input = onePage('BT /F1 9 Tf 1 Tc 72 720 Td [(Hello Smith) -250 (and more)] TJ ET');
    const { output, issues } = await rewriteWith(pdfHandler, input, { Smith: 'Jones' });
    const before = charPositions(input);
    expect(before.slice(5, 10).map((p) => p[0]).join('')).toBe('Smith');
    const after = charPositions(output);
    for (const p of [...before.slice(0, 5), ...before.slice(10)]) expect(after).toContain(p);
    expect(await pageTextOf(output)).not.toContain('Smith');
    expect(issues.some((i) => i.code === 'pdf-text-shifted')).toBe(false);
  });

  it('reads an IBAN and a phone number wrapped onto the next line as one and removes every part', async () => {
    // laid out like pdf-lib's drawText, as the fixture generator does: one text object per wrapped line
    const lines = [
      '§ 1 Gegenstand: Beratungsleistungen im Programm Quasar (Datenmigration, Testmanagement,',
      'Cutover).',
      '§ 2 Vergütung: 456.000 € zzgl. USt. Zahlung innerhalb von 30 Tagen auf das Konto IBAN DE75 3884',
      '2357 5631 5993 18.',
      '§ 3 Ansprechpartner des Auftragnehmers ist Frau Dr. de Bruijn (shadi.de-bruijn@axest-bank.de, +49',
      '(0)341 21221316).',
    ];
    const input = onePage(lines.map((l, i) => `BT /F1 10.5 Tf 56 ${760 - i * 15.225} Td ${lit(l)} Tj ET`).join('\n'));
    const text = await pageTextOf(input);
    expect(text).toContain('Testmanagement, Cutover).\n§ 2');
    expect(text).toContain('Konto IBAN DE75 3884 2357 5631 5993 18.\n§ 3');
    expect(text).toContain('+49 (0)341 21221316');
    const { output } = await rewriteWith(pdfHandler, input, { 'DE75 3884 2357 5631 5993 18': 'DE00 1111 2222 3333 4444 55', '+49 (0)341 21221316': '+49 30 0000000' });
    const after = await pageTextOf(output);
    for (const gone of ['DE75', '3884', '2357', '5631', '5993', '21221316']) expect(after).not.toContain(gone);
    expect(after.replace(/\s+/g, '')).toContain('DE00111122223333444455');
    if (PDFTOTEXT) for (const gone of ['DE75', '3884', '2357', '5631', '5993', '21221316']) expect(pdftotext(output)).not.toContain(gone);
  });

  it('reads Ž from WinAnsi text and draws Latin Extended-A substitutes', async () => {
    const input = onePage(`BT /F1 11 Tf 72 720 Td ${lit('Still waiting; Žygimantas will follow up.')} Tj ET`);
    expect(await pageTextOf(input)).toContain('Žygimantas will');
    const { output, issues } = await rewriteWith(pdfHandler, input, { Žygimantas: 'Łukasz Żak-Dvořák' });
    expect(await pdfHandler.verify(output, ctx)).toEqual({ ok: true, problems: [] });
    const after = await pageTextOf(output);
    expect(after).not.toContain('ygimantas');
    // PDFium's own Helvetica has no Ż or ř; MuPDF and poppler read the ToUnicode map
    expect(muText(output)).toContain('Łukasz Żak-Dvořák');
    if (PDFTOTEXT) expect(pdftotext(output)).toContain('Łukasz Żak-Dvořák');
    expect(issues.some((i) => i.code === 'pdf-substitute-glyphs')).toBe(false);
    // a substitute Helvetica cannot draw still removes the original, and says so
    const cyrillic = await rewriteWith(pdfHandler, input, { Žygimantas: 'Жанна' });
    expect(await pageTextOf(cyrillic.output)).not.toContain('ygimantas');
    expect(cyrillic.issues.some((i) => i.level === 'warn' && i.code === 'pdf-substitute-glyphs')).toBe(true);
  });

  it('keeps image data when the page with an alpha image is rewritten', async () => {
    const input = onePage('q 100 0 0 100 72 600 cm /Im Do Q BT /F1 12 Tf 72 720 Td (Hello Smith) Tj ET', (doc) => {
      const pix = new mu.Pixmap(mu.ColorSpace.DeviceRGB, [0, 0, 4, 4], true);
      pix.clear(128);
      return { XObject: { Im: doc.addImage(new mu.Image(pix)) } };
    });
    const { output } = await rewriteWith(pdfHandler, input, { Smith: 'Jones' });
    expect(await pdfHandler.verify(output, ctx)).toEqual({ ok: true, problems: [] });
    const doc = new mu.PDFDocument(output);
    const images: mu.PDFObject[] = [];
    doc.loadPage(0).getObject().get('Resources', 'XObject').forEach((x) => images.push(x));
    expect(images).toHaveLength(1);
    expect(images[0]!.isStream()).toBe(true);
    expect(images[0]!.get('SMask').isStream()).toBe(true);
    doc.destroy();
  });

  it('flags embedded files no handler accepts and removes them on write', async () => {
    const doc = new mu.PDFDocument();
    const helv = doc.addSimpleFont(new mu.Font('Helvetica'), 'Latin');
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: helv } }), 'BT /F1 12 Tf 72 720 Td (Hello) Tj ET'));
    doc.insertEmbeddedFile('blob.bin', doc.addEmbeddedFile('blob.bin', 'application/octet-stream', 'Max Mustermann', new Date(0), new Date(0)));
    const input = save(doc);
    doc.destroy();
    const { output, issues } = await rewriteWith(pdfHandler, input, {});
    expect(issues.some((i) => i.level === 'fail' && i.code === 'pdf-embedded-unsupported')).toBe(true);
    expect(rawText(output)).not.toContain('Mustermann');
  });

  it('fails the file that traps the engine and loads a fresh engine for the next one', async () => {
    const first = await loadPdfium();
    const call = first.call;
    first.call = (fn, ...args) => {
      if (fn === 'FPDF_GetPageCount') throw new WebAssembly.RuntimeError('memory access out of bounds');
      return call(fn, ...args);
    };
    try {
      await expect(collectSegments(pdfHandler, report(), 'report.pdf', registry)).rejects.toBeInstanceOf(PdfEngineError);
    } finally {
      first.call = call;
    }
    const segs = await collectSegments(pdfHandler, report(), 'report.pdf', registry);
    expect(segs.some((s) => s.text.includes('Max Mustermann'))).toBe(true);
    expect(await loadPdfium()).not.toBe(first);
    const { output } = await rewriteWith(pdfHandler, report(), MAP, 'report.pdf', registry);
    expect(await pdfHandler.verify(output, ctx)).toEqual({ ok: true, problems: [] });
  });
});

describe('write workers', () => {
  it('a job rebuilt from the write snapshot writes the same PDF bytes', async () => {
    const pdf = report();
    const txt = new TextEncoder().encode('Freigabe: Max Mustermann, Erika Musterfrau');
    const files = [
      { path: 'Berichte/report.pdf', size: pdf.length, read: async () => pdf },
      { path: 'Berichte/notes.txt', size: txt.length, read: async () => txt },
    ];
    const newJob = () => new MaskJob(testLexicon(), new HandlerRegistry([pdfHandler, txtHandler]), { seed: 'parity' });
    const model = namesModel(['Max Mustermann', 'Erika Musterfrau', 'Jürgen Weiß', 'Max Müller', 'Max', 'Müller']);
    const { one, helper, single, parallel } = await writeBothWays(newJob, files, undefined, model);
    expect(one.files.get('Berichte/report.pdf')?.status).toBe('written');
    expect(rawText(single[0]!.bytes)).not.toContain('Mustermann');
    expect(parallel).toEqual(single);
    expect(helper.restoreData().entries).toEqual(one.restoreData().entries);
  });
});

it('reopens a masked PDF in a forwarded EML after removing a scanned sibling', async () => {
  const pdf = onePage('BT /F1 12 Tf 72 720 Td (Owner Max Mustermann) Tj ET');
  const scan = onePage('q 595 0 0 842 0 0 cm /Im Do Q', (doc) => {
    const pix = new mu.Pixmap(mu.ColorSpace.DeviceRGB, [0, 0, 32, 32], false);
    pix.clear(200);
    return { XObject: { Im: doc.addImage(new mu.Image(pix)) } };
  });
  const part = (name: string, bytes: Uint8Array) =>
    '--x\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="' + name +
    '"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + Buffer.from(bytes).toString('base64').match(/.{1,76}/g)!.join('\r\n') + '\r\n';
  const inner = 'Subject: Minutes\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\nContent-Type: text/plain\r\n\r\nSee report\r\n' +
    part('scan.pdf', scan) + part('Max Mustermann.pdf', pdf) + '--x--\r\n';
  const raw = 'Subject: Forward\r\nContent-Type: multipart/mixed; boundary=y\r\n\r\n--y\r\nContent-Type: message/rfc822\r\n\r\n' + inner + '\r\n--y--\r\n';
  const file = { path: 'mail.eml', size: raw.length, read: async () => new TextEncoder().encode(raw) };
  const job = new MaskJob(testLexicon(), new HandlerRegistry([pdfHandler, emlHandler]), { seed: 'mail', blankImages: true });
  const result = await job.scanFile(file);
  expect(result.issues).toEqual([expect.objectContaining({ code: 'attachment-removed', part: 'scan.pdf' })]);
  await job.classify(namesModel(['Max Mustermann']));
  const written = await job.writeFile(file);
  expect(job.files.get(file.path)).toMatchObject({ status: 'written' });
  const output = new TextDecoder().decode(written!.bytes);
  expect(output).not.toMatch(/Mustermann|scan\.pdf/);
  expect(output).toContain('See report\r\n--x\r\nContent-Type: application/pdf');
  const encoded = /base64\r\n\r\n([\s\S]+?)\r\n--x--/.exec(output)![1]!;
  const copy = Buffer.from(encoded, 'base64');
  expect(muText(copy)).toContain('Owner');
  expect(muText(copy)).not.toMatch(/Max|Mustermann/);
  expect(rawText(copy)).not.toContain('Mustermann');
  expect(pageCount(copy)).toBe(1);
});

describe('distribute', () => {
  it('splits a substitute over lines at spaces', () => {
    expect(distribute('Jan Schmidt', [3, 6])).toEqual(['Jan', 'Schmidt']);
    expect(distribute('Dr. Jan Schmidt', [7, 7])).toEqual(['Dr. Jan', 'Schmidt']);
    expect(distribute('[PERSON-1]', [3, 6])).toEqual(['[PERSON-1]', '']);
    expect(distribute('Jan Schmidt', [9])).toEqual(['Jan Schmidt']);
  });
});
