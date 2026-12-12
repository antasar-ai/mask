// Small builders for the binary formats: DOCX (docx), XLSX (exceljs), PPTX (pptxgenjs), PDF (pdf-lib), PNG, ZIP.
// They take plain, already-resolved text; planted values are recorded by the caller.

import {
  AlignmentType,
  CommentRangeEnd,
  CommentRangeStart,
  CommentReference,
  DeletedTextRun,
  Document,
  Footer,
  Header,
  HeadingLevel,
  InsertedTextRun,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import ExcelJS from 'exceljs';
import PptxGenJS from 'pptxgenjs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { strFromU8, strToU8, unzipSync, zipSync, zlibSync } from 'fflate';

// ---------- DOCX ----------

export interface DocxComment {
  author: string;
  initials: string;
  text: string;
}

export type DocxBlock =
  | { kind: 'h'; text: string; level?: 1 | 2 }
  | { kind: 'p'; text: string; comment?: DocxComment }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'tracked'; before: string; insAuthor: string; ins: string; delAuthor: string; del: string; after: string };

export interface DocxSpec {
  title: string;
  creator: string;
  lastModifiedBy: string;
  blocks: DocxBlock[];
  header?: string;
  footer?: string;
  custom?: { name: string; value: string }[];
}

const DATE = '2026-03-14T09:30:00Z';

/** The libraries stamp the time of writing into the ZIP and docProps/core.xml: a fixed date instead, so a seed
 * makes the same bytes on any day, and a run in CI can be repeated here. */
function fixedDate(bytes: Uint8Array): Uint8Array {
  const parts = unzipSync(bytes);
  const core = parts['docProps/core.xml'];
  if (core) parts['docProps/core.xml'] = strToU8(strFromU8(core).replace(/(<dcterms:(?:created|modified)\b[^>]*>)[^<]*/g, `$1${DATE.replace('.000', '')}`));
  return zipSync(parts, { level: 6, mtime: new Date(DATE) });
}

export async function writeDocx(spec: DocxSpec): Promise<Uint8Array> {
  const children: (Paragraph | Table)[] = [];
  const comments: { id: number; author: string; initials: string; date: Date; children: Paragraph[] }[] = [];
  let changeId = 1;
  for (const b of spec.blocks) {
    if (b.kind === 'h') {
      children.push(new Paragraph({ text: b.text, heading: b.level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_1 }));
    } else if (b.kind === 'p') {
      const lines = b.text.split('\n');
      lines.forEach((line, i) => {
        if (b.comment && i === 0) {
          const id = comments.length;
          comments.push({
            id,
            author: b.comment.author,
            initials: b.comment.initials,
            date: new Date(DATE),
            children: [new Paragraph({ children: [new TextRun(b.comment.text)] })],
          });
          children.push(
            new Paragraph({
              children: [new CommentRangeStart(id), new TextRun(line), new CommentRangeEnd(id), new TextRun({ children: [new CommentReference(id)] })],
            }),
          );
        } else {
          children.push(new Paragraph({ children: [new TextRun(line)] }));
        }
      });
    } else if (b.kind === 'table') {
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: b.rows.map(
            (r, ri) =>
              new TableRow({
                tableHeader: ri === 0,
                children: r.map((cell) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: cell, bold: ri === 0 })] })] })),
              }),
          ),
        }),
      );
    } else {
      children.push(
        new Paragraph({
          children: [
            new TextRun(b.before),
            new DeletedTextRun({ id: changeId++, author: b.delAuthor, date: DATE, text: b.del }),
            new InsertedTextRun({ id: changeId++, author: b.insAuthor, date: DATE, text: b.ins }),
            new TextRun(b.after),
          ],
        }),
      );
    }
  }
  const doc = new Document({
    title: spec.title,
    creator: spec.creator,
    lastModifiedBy: spec.lastModifiedBy,
    revision: 3,
    comments: { children: comments },
    customProperties: spec.custom ?? [],
    sections: [
      {
        headers: spec.header ? { default: new Header({ children: [new Paragraph({ text: spec.header, alignment: AlignmentType.RIGHT })] }) } : {},
        footers: spec.footer ? { default: new Footer({ children: [new Paragraph({ text: spec.footer })] }) } : {},
        children,
      },
    ],
  });
  return fixedDate(new Uint8Array(await Packer.toBuffer(doc)));
}

// ---------- XLSX ----------

export interface SheetSpec {
  name: string;
  rows: (string | number)[][];
  /** "B4" → note text */
  notes?: Record<string, string>;
  widths?: number[];
}

export interface XlsxSpec {
  creator: string;
  lastModifiedBy: string;
  title?: string;
  company?: string;
  sheets: SheetSpec[];
}

export async function writeXlsx(spec: XlsxSpec): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  wb.creator = spec.creator;
  wb.lastModifiedBy = spec.lastModifiedBy;
  wb.created = new Date(DATE);
  wb.modified = new Date(DATE);
  if (spec.title) wb.title = spec.title;
  if (spec.company) wb.company = spec.company;
  for (const s of spec.sheets) {
    const ws = wb.addWorksheet(s.name);
    for (const r of s.rows) ws.addRow(r);
    ws.getRow(1).font = { bold: true };
    (s.widths ?? []).forEach((w, i) => {
      ws.getColumn(i + 1).width = w;
    });
    for (const [ref, text] of Object.entries(s.notes ?? {})) ws.getCell(ref).note = text;
  }
  return fixedDate(new Uint8Array(await wb.xlsx.writeBuffer()));
}

// ---------- PPTX ----------

export interface SlideSpec {
  title: string;
  bullets?: string[];
  table?: string[][];
  notes?: string;
}

export interface PptxSpec {
  author: string;
  company: string;
  title: string;
  subject?: string;
  slides: SlideSpec[];
}

export async function writePptx(spec: PptxSpec): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.author = spec.author;
  pptx.company = spec.company;
  pptx.title = spec.title;
  if (spec.subject) pptx.subject = spec.subject;
  pptx.layout = 'LAYOUT_16x9';
  for (const s of spec.slides) {
    const slide = pptx.addSlide();
    slide.addText(s.title, { x: 0.4, y: 0.25, w: 9.2, h: 0.8, fontSize: 26, bold: true });
    if (s.bullets && s.bullets.length > 0) {
      slide.addText(
        s.bullets.map((b) => ({ text: b, options: { bullet: true, breakLine: true } })),
        { x: 0.5, y: 1.2, w: s.table ? 4.4 : 9, h: 3.8, fontSize: 14, valign: 'top' },
      );
    }
    if (s.table) {
      slide.addTable(
        s.table.map((r, ri) => r.map((cell) => ({ text: cell, options: { bold: ri === 0, fontSize: 11 } }))),
        { x: s.bullets ? 5.1 : 0.5, y: 1.2, w: s.bullets ? 4.5 : 9, border: { type: 'solid', pt: 0.5, color: '999999' } },
      );
    }
    if (s.notes) slide.addNotes(s.notes);
  }
  const out = (await pptx.write({ outputType: 'uint8array' })) as Uint8Array;
  return fixedDate(new Uint8Array(out));
}

// ---------- PDF ----------

export interface PdfSpec {
  title: string;
  author: string;
  subject?: string;
  lines: string[];
}

const OUTSIDE_WIN_ANSI = /[^\x20-\x7e -ÿ€ŠšŽžŒœŸƒ…†‡ˆ‰‹›•˜™\n]/g; // WinAnsi has Š Ž Œ too
const BASE_LETTER: Record<string, string> = { ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ı: 'i' };

/**
 * WinAnsi cannot encode everything; replace what Helvetica cannot draw. A letter it lacks is drawn as its base
 * letter (Dursunoğlu as Dursunoglu), as a writer would type it, so the truth holds a name and not "DURSUNO?LU".
 */
export function winAnsiSafe(s: string): string {
  return s
    .replace(/[„“]/g, '"')
    .replace(/[‚‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/→/g, '->')
    .replace(OUTSIDE_WIN_ANSI, (ch) => BASE_LETTER[ch] ?? ch.normalize('NFD').replace(/\p{M}/gu, ''))
    .replace(OUTSIDE_WIN_ANSI, '?');
}

export async function writePdf(spec: PdfSpec): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(spec.title);
  pdf.setAuthor(spec.author);
  if (spec.subject) pdf.setSubject(spec.subject);
  pdf.setCreator('Microsoft Word');
  pdf.setProducer('antasar fixtures');
  pdf.setCreationDate(new Date(DATE));
  pdf.setModificationDate(new Date(DATE));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const size = 10.5;
  const maxW = 480;
  let page = pdf.addPage([595, 842]);
  let y = 790;
  const wrap = (text: string, f: typeof font, fs: number): string[] => {
    const out: string[] = [];
    let cur = '';
    for (const word of text.split(' ')) {
      const next = cur ? `${cur} ${word}` : word;
      if (f.widthOfTextAtSize(next, fs) > maxW && cur) {
        out.push(cur);
        cur = word;
      } else cur = next;
    }
    out.push(cur);
    return out;
  };
  const title = winAnsiSafe(spec.title);
  page.drawText(title, { x: 56, y, size: 15, font: bold });
  y -= 30;
  for (const raw of spec.lines) {
    const line = winAnsiSafe(raw);
    for (const l of line === '' ? [''] : wrap(line, font, size)) {
      if (y < 60) {
        page = pdf.addPage([595, 842]);
        y = 790;
      }
      if (l) page.drawText(l, { x: 56, y, size, font });
      y -= size * 1.45;
    }
  }
  return await pdf.save();
}

// ---------- PNG ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** A tiny RGB PNG filled with one colour plus a diagonal stripe. */
export function writePng(w: number, h: number, rgb: [number, number, number]): Uint8Array {
  const raw = new Uint8Array(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (1 + w * 3) + 1 + x * 3;
      const stripe = Math.abs(x - y) < 2;
      raw[o] = stripe ? 255 : rgb[0];
      raw[o + 1] = stripe ? 255 : rgb[1];
      raw[o + 2] = stripe ? 255 : rgb[2];
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', zlibSync(raw)), chunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
