// The contract between format handlers, detectors, the register and the app.
// core runs in browsers, workers and Node: no DOM, no Node APIs.

/** What a detection is about. Groups (below) are what the user switches on and off. */
export type EntityType =
  | 'person'
  | 'org'
  | 'email'
  | 'phone'
  | 'address'
  | 'iban'
  | 'id'
  | 'secret'
  | 'amount'
  | 'custom';

/** The "What to mask" checkboxes. Emails and phones belong to people; custom words are always masked. */
export type MaskGroup = 'person' | 'org' | 'address' | 'ids' | 'amount';

export const GROUP_OF: Record<EntityType, MaskGroup | 'custom'> = {
  person: 'person',
  email: 'person',
  phone: 'person',
  org: 'org',
  address: 'address',
  iban: 'ids',
  id: 'ids',
  secret: 'ids',
  amount: 'amount',
  custom: 'custom',
};

/** Where a piece of text sits. Structured kinds tell detectors that a field holds a name. */
export type SegmentKind =
  | 'paragraph' // running text: a Word paragraph, a slide paragraph, a mail body block, a plain-text line block
  | 'cell' // a table cell; ctx.field holds the column header when known
  | 'header-cell' // a column header itself
  | 'mail-header' // From, To, Cc, Reply-To, Sender display names and addresses; ctx.field holds the header name
  | 'subject' // mail subject, document title
  | 'metadata' // document properties: creator, last modified by, company; ctx.field holds the property name
  | 'author' // comment, tracked-change and annotation authors
  | 'file-name' // a file or folder name, or an attachment name
  | 'attribute' // an XML attribute value or hyperlink target
  | 'json-key'
  | 'json-value' // ctx.field holds the key path, e.g. "fields.assignee.displayName"
  | 'pdf-text'
  | 'text'; // anything else

export interface SegmentContext {
  kind: SegmentKind;
  /** Column header, mail header name, metadata property, JSON key path or XML element name. */
  field?: string;
  /** The record the segment belongs to (table row, JSON object path, message), so first-name, surname and email columns can be linked. */
  record?: string;
  /** Cells and values that are not plain strings. Edits to a 'number' segment must keep it a number. */
  valueType?: 'string' | 'number' | 'date' | 'formula';
  /** Constraints the replacement must respect, e.g. Excel sheet names (31 chars, no []:*?/\\) or a cp1252 body. */
  limits?: { maxLength?: number; forbidden?: string; charset?: 'cp1252' | 'ascii' };
}

export interface Segment {
  /**
   * Decoded text: XML entities, RTF escapes, quoted-printable and the like are already resolved.
   * Line breaks are '\n', tabs '\t'. Handlers decode container encodings only; core handles the rest.
   */
  text: string;
  /**
   * Location inside the file, e.g. "word/document.xml#p12" or "Sheet1!B4". Unique per file and identical
   * between scan and write. Handlers emit segments in reading order per part (signature detection relies on it).
   */
  loc: string;
  ctx: SegmentContext;
}

/** A replacement of seg.text[start, end) by text. Offsets are UTF-16 code units into Segment.text. */
export interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Called by a handler for every text-bearing segment, in scan and in write mode.
 * Returns the edits to apply (sorted, non-overlapping) or undefined to keep the segment byte-identical.
 * In scan mode it records the segment and always returns undefined.
 */
export type Rewrite = (seg: Segment) => Edit[] | undefined;

/** What a container format does with each of its parts. A part without a policy fails the file. */
export type PartPolicy = 'rewrite' | 'drop' | 'recurse' | 'copy';

export interface FileIssue {
  level: 'info' | 'warn' | 'fail';
  code: string;
  message: string;
  part?: string;
}

export interface HandlerContext {
  /** Path of the file inside the job, for reports. Embedded files get "outer.msg/attachment.docx". */
  path: string;
  mode: 'scan' | 'write';
  rewrite: Rewrite;
  /**
   * Process an embedded file (mail attachment, ZIP entry, embedded workbook) with whichever handler accepts it.
   * Resolves to the processed bytes, or null when no handler accepts the file; the caller then applies its own policy.
   */
  recurse(name: string, bytes: Uint8Array): Promise<Uint8Array | null>;
  issue(issue: FileIssue): void;
}

export interface VerifyResult {
  ok: boolean;
  problems: string[];
}

export interface FormatHandler {
  id: string;
  /** Cheap check from the file name and the first bytes (at least 512, fewer for small files). */
  accepts(name: string, head: Uint8Array): boolean;
  /**
   * Walks every text-bearing segment and calls ctx.rewrite. In scan mode it returns the input unchanged;
   * in write mode it returns the rewritten file. Throws UnsupportedPartError for a part without a policy.
   */
  process(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array>;
  /**
   * Structural check of a written file: the container opens, expected parts exist, XML is well-formed,
   * size fields agree. Leaks are checked separately by running process() in scan mode on the output.
   */
  verify(output: Uint8Array, ctx: HandlerContext): Promise<VerifyResult>;
}

export class UnsupportedPartError extends Error {
  readonly part: string;
  constructor(part: string, detail?: string) {
    super(`No policy for part ${part}${detail ? `: ${detail}` : ''}`);
    this.name = 'UnsupportedPartError';
    this.part = part;
  }
}

/** A file the handler cannot process safely, e.g. encrypted or corrupt. The pipeline skips it and reports why. */
export class SkipFileError extends Error {
  readonly reason: string;
  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = 'SkipFileError';
    this.reason = reason;
  }
}

/** Throws a RangeError unless the edits are sorted, do not overlap and lie inside the text. */
export function checkEdits(text: string, edits: readonly Edit[]): void {
  let at = 0;
  for (const e of edits) {
    if (!(e.start >= at && e.end >= e.start && e.end <= text.length)) throw new RangeError(`bad edit ${e.start}-${e.end} on text of length ${text.length}`);
    at = e.end;
  }
}

/** Applies sorted, non-overlapping edits to a string. */
export function applyEdits(text: string, edits: readonly Edit[] | undefined): string {
  if (!edits || edits.length === 0) return text;
  checkEdits(text, edits);
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += text.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + text.slice(at);
}

/** Where a piece of a segment's text sits in the segment: [start, end). */
export interface TextSpan {
  start: number;
  end: number;
}

/**
 * Spreads edits on a segment's text back onto the pieces it is made of (text runs, attributes, line
 * break elements). The replacement goes into the first text piece the edit covers; covered characters
 * are removed from the other pieces, including pieces that are not text (the caller decides what removing
 * those means). An insertion, or an edit covering no text piece, goes into the nearest text piece.
 * Returns the local edits per piece index, sorted.
 */
export function distributeEdits<P extends TextSpan>(pieces: readonly P[], edits: readonly Edit[], isText: (p: P) => boolean): Map<number, Edit[]> {
  const out = new Map<number, Edit[]>();
  const push = (i: number, e: Edit) => {
    let l = out.get(i);
    if (!l) out.set(i, (l = []));
    l.push(e);
  };
  for (const e of edits) {
    let anchor = -1;
    const covered: number[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]!;
      if (p.start < e.end && p.end > e.start) {
        covered.push(i);
        if (anchor < 0 && isText(p)) anchor = i;
      }
    }
    let insertAt = -1;
    if (anchor < 0) {
      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i]!;
        if (isText(p) && p.start <= e.start && e.start <= p.end) {
          anchor = i;
          break;
        }
      }
      if (anchor < 0) anchor = pieces.findIndex((p) => isText(p) && p.start >= e.start);
      if (anchor < 0) for (let i = pieces.length - 1; i >= 0 && anchor < 0; i--) if (isText(pieces[i]!)) anchor = i;
      if (anchor < 0) {
        if (e.text) throw new RangeError('edit has no text piece to go into');
      } else {
        const p = pieces[anchor]!;
        insertAt = Math.min(Math.max(e.start - p.start, 0), p.end - p.start);
      }
    }
    for (const i of covered) {
      const p = pieces[i]!;
      push(i, { start: Math.max(e.start, p.start) - p.start, end: Math.min(e.end, p.end) - p.start, text: i === anchor ? e.text : '' });
    }
    if (insertAt >= 0 && e.text) push(anchor, { start: insertAt, end: insertAt, text: e.text });
  }
  for (const l of out.values()) l.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}
