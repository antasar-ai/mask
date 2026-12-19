// Files we recognise but cannot mask: RTF, Office 97-2003 binary files, OpenDocument, and empty files
// that claim a document type. Each is refused with a reason that names the format. Without this
// handler they would reach the plain-text fallback, which cannot see a name behind an RTF escape
// (J\'fcrgen) and would write an empty PDF as if it were fine.

import * as CFB from 'cfb';
import { SkipFileError, type FormatHandler } from '../types.ts';
import { extOf, startsWithBytes } from './encoding.ts';

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];
const RTF_MAGIC = [0x7b, 0x5c, 0x72, 0x74, 0x66]; // {\rtf

const LEGACY_EXT = new Set(['doc', 'dot', 'xls', 'xlt', 'xla', 'ppt', 'pot', 'pps']);
const ODF: Record<string, string> = { odt: 'an OpenDocument text', ods: 'an OpenDocument spreadsheet', odp: 'an OpenDocument presentation' };
const ODF_SAVE: Record<string, string> = { odt: 'docx', ods: 'xlsx', odp: 'pptx' };
/** Formats that are never empty when intact: an empty one is damaged, not empty text. */
const DOCUMENT_EXT = new Set([...LEGACY_EXT, ...Object.keys(ODF), 'pdf', 'msg', 'oft', 'rtf']);

/** The stream that tells which Office 97-2003 program wrote a compound file. */
const LEGACY_KINDS = [
  { stream: 'WordDocument', what: 'a Word 97-2003 document', ext: 'doc', save: 'docx' },
  { stream: 'Workbook', what: 'an Excel 97-2003 workbook', ext: 'xls', save: 'xlsx' },
  { stream: 'Book', what: 'an Excel 5.0/95 workbook', ext: 'xls', save: 'xlsx' },
  { stream: 'PowerPoint Document', what: 'a PowerPoint 97-2003 presentation', ext: 'ppt', save: 'pptx' },
];

/** What an Office 97-2003 file is, in words, with the format to save it as; undefined when the compound file is something else. */
export function legacyOfficeKind(bytes: Uint8Array): { what: string; ext: string; save: string } | undefined {
  let names: Set<string>;
  try {
    // compound file names ignore case: Excel 5.0 wrote "BOOK" as well as "Book"
    names = new Set(CFB.read(bytes, { type: 'buffer' }).FileIndex.map((f) => f.name.toLowerCase()));
  } catch {
    return undefined;
  }
  return LEGACY_KINDS.find((k) => names.has(k.stream.toLowerCase()));
}

export const legacyHandler: FormatHandler = {
  id: 'legacy',
  accepts(name, head) {
    const ext = extOf(name);
    if (head.length === 0) return DOCUMENT_EXT.has(ext);
    if (ext === 'rtf' || startsWithBytes(head, RTF_MAGIC)) return true;
    if (LEGACY_EXT.has(ext)) return startsWithBytes(head, CFB_MAGIC);
    return ext in ODF;
  },
  async process(input, ctx) {
    const ext = extOf(ctx.path);
    if (input.length === 0) throw new SkipFileError('corrupt', 'The file is empty');
    if (ext === 'rtf' || startsWithBytes(input, RTF_MAGIC)) throw new SkipFileError('unsupported', 'This file does not match its format. Save it as .rtf or .docx to mask it.');
    if (ext in ODF) throw new SkipFileError('unsupported', `The file is ${ODF[ext]} (.${ext}): save it as .${ODF_SAVE[ext]} to mask it`);
    const kind = legacyOfficeKind(input);
    throw new SkipFileError('unsupported', kind ? `The file is ${kind.what} (.${kind.ext}): save it as .${kind.save} to mask it` : 'The file is an older binary Office file that cannot be masked');
  },
  async verify() {
    return { ok: false, problems: ['never written'] };
  },
};
