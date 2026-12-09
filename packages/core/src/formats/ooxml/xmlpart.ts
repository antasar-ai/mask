// An XML part as tokens with resolved namespaces, plus the "unit" model shared by all OOXML
// processors: a unit is one segment whose text is made of pieces (text tokens, atoms such as tabs,
// or attribute values). Edits on the unit text are mapped back onto the pieces.

import type { Edit, SegmentContext } from '../../types.ts';
import { decodeBytes, encodeString, type TextEncodingName } from '../encoding.ts';
import { decodeEntities, encodeAttr, encodeText, parseAttrs, tokenizeXml, type XmlAttr, type XmlToken } from '../xml.ts';

/** Namespace URIs mapped to the prefixes the processors use, so files with unusual prefixes still match. */
const NS: Record<string, string> = {
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main': 'w',
  'http://purl.oclc.org/ooxml/wordprocessingml/main': 'w',
  'http://schemas.openxmlformats.org/drawingml/2006/main': 'a',
  'http://purl.oclc.org/ooxml/drawingml/main': 'a',
  'http://schemas.openxmlformats.org/presentationml/2006/main': 'p',
  'http://purl.oclc.org/ooxml/presentationml/main': 'p',
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main': 'x',
  'http://purl.oclc.org/ooxml/spreadsheetml/main': 'x',
  'http://schemas.openxmlformats.org/drawingml/2006/chart': 'c',
  'http://purl.oclc.org/ooxml/drawingml/chart': 'c',
  'http://schemas.microsoft.com/office/drawing/2014/chartex': 'cx',
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships': 'r',
  'http://purl.oclc.org/ooxml/officeDocument/relationships': 'r',
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing': 'wp',
  'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing': 'wp',
  'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing': 'xdr',
  'http://purl.oclc.org/ooxml/drawingml/spreadsheetDrawing': 'xdr',
  'http://schemas.openxmlformats.org/drawingml/2006/chartDrawing': 'cdr',
  'http://purl.oclc.org/ooxml/drawingml/chartDrawing': 'cdr',
  'http://schemas.openxmlformats.org/drawingml/2006/picture': 'pic',
  'http://purl.oclc.org/ooxml/drawingml/picture': 'pic',
  'http://schemas.microsoft.com/office/word/2010/wordprocessingShape': 'wps',
  'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup': 'wpg',
  'urn:schemas-microsoft-com:vml': 'v',
  'urn:schemas-microsoft-com:office:office': 'o',
  'urn:schemas-microsoft-com:office:excel': 'xv',
  'urn:schemas-microsoft-com:office:word': 'wv',
  'http://schemas.openxmlformats.org/officeDocument/2006/math': 'm',
  'http://purl.oclc.org/ooxml/officeDocument/math': 'm',
  'http://schemas.openxmlformats.org/package/2006/metadata/core-properties': 'cp',
  'http://purl.org/dc/elements/1.1/': 'dc',
  'http://purl.org/dc/terms/': 'dcterms',
  'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties': 'ep',
  'http://purl.oclc.org/ooxml/officeDocument/extendedProperties': 'ep',
  'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes': 'vt',
  'http://purl.oclc.org/ooxml/officeDocument/docPropsVTypes': 'vt',
  'http://schemas.microsoft.com/office/word/2012/wordml': 'w15',
  'http://schemas.microsoft.com/office/word/2010/wordml': 'w14',
  'http://schemas.openxmlformats.org/drawingml/2006/diagram': 'dgm',
  'http://purl.oclc.org/ooxml/drawingml/diagram': 'dgm',
  'http://schemas.microsoft.com/office/drawing/2008/diagram': 'dsp',
  'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments': 'tc',
  'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main': 'x14',
  'http://schemas.microsoft.com/office/spreadsheetml/2010/11/main': 'x15',
  'http://schemas.microsoft.com/office/excel/2006/main': 'xm',
  'http://schemas.openxmlformats.org/package/2006/relationships': 'rel',
  'http://schemas.openxmlformats.org/package/2006/content-types': 'ct',
  'http://schemas.microsoft.com/office/powerpoint/2018/8/main': 'p188',
  'http://schemas.microsoft.com/office/powerpoint/2012/main': 'p15',
  'http://schemas.microsoft.com/office/powerpoint/2010/main': 'p14',
  'http://schemas.openxmlformats.org/markup-compatibility/2006': 'mc',
  'http://www.w3.org/XML/1998/namespace': 'xml',
};

interface NsFrame {
  map: Map<string, string>;
  parent: NsFrame | null;
  cache: Map<string, string>;
}

const ROOT_FRAME: NsFrame = { map: new Map([['xml', 'http://www.w3.org/XML/1998/namespace']]), parent: null, cache: new Map() };

function lookup(frame: NsFrame | null, prefix: string): string | undefined {
  for (let f = frame; f; f = f.parent) {
    const u = f.map.get(prefix);
    if (u !== undefined) return u;
  }
  return undefined;
}

function canonName(frame: NsFrame, name: string, isAttr: boolean): string {
  const key = isAttr ? `@${name}` : name;
  const hit = frame.cache.get(key);
  if (hit !== undefined) return hit;
  const i = name.indexOf(':');
  let out: string;
  if (i < 0) {
    if (isAttr) out = name;
    else {
      const uri = lookup(frame, '');
      const p = uri !== undefined ? NS[uri] : undefined;
      out = p ? `${p}:${name}` : name;
    }
  } else {
    const prefix = name.slice(0, i);
    const uri = lookup(frame, prefix);
    const p = uri !== undefined ? NS[uri] : undefined;
    out = p ? `${p}:${name.slice(i + 1)}` : name;
  }
  frame.cache.set(key, out);
  return out;
}

export interface CanonAttr extends XmlAttr {
  /** Attribute name with the canonical prefix, e.g. "w:author"; unprefixed names stay as they are. */
  canon: string;
}

export class XmlPart {
  readonly name: string;
  readonly tokens: XmlToken[];
  /** Canonical element name per tag token. */
  readonly canon: (string | undefined)[];
  /** Index of the enclosing open tag, -1 at the top. */
  readonly parent: Int32Array;
  /** For an open tag the index of its close tag and vice versa; -1 otherwise. */
  readonly match: Int32Array;
  private readonly frames: (NsFrame | undefined)[];
  readonly encoding: TextEncodingName;
  readonly bom: boolean;
  modified = false;

  constructor(name: string, bytes: Uint8Array) {
    this.name = name;
    const dec = decodeBytes(bytes);
    this.encoding = dec.encoding;
    this.bom = dec.bom;
    this.tokens = tokenizeXml(dec.text);
    const n = this.tokens.length;
    this.canon = new Array(n);
    this.parent = new Int32Array(n).fill(-1);
    this.match = new Int32Array(n).fill(-1);
    this.frames = new Array(n);
    const stack: number[] = [];
    const frameStack: NsFrame[] = [ROOT_FRAME];
    for (let i = 0; i < n; i++) {
      const t = this.tokens[i]!;
      this.parent[i] = stack.length ? stack[stack.length - 1]! : -1;
      if (t.type === 'open' || t.type === 'selfclose') {
        let frame = frameStack[frameStack.length - 1]!;
        if (t.raw.includes('xmlns')) {
          const decl = new Map<string, string>();
          for (const a of parseAttrs(t.raw)) {
            if (a.name === 'xmlns') decl.set('', a.value);
            else if (a.name.startsWith('xmlns:')) decl.set(a.name.slice(6), a.value);
          }
          if (decl.size) frame = { map: decl, parent: frame, cache: new Map() };
        }
        this.frames[i] = frame;
        this.canon[i] = canonName(frame, t.name!, false);
        if (t.type === 'open') {
          stack.push(i);
          frameStack.push(frame);
        }
      } else if (t.type === 'close') {
        // Tolerate unbalanced markup (legacy VML): close the nearest matching open tag.
        let k = stack.length - 1;
        while (k >= 0 && this.tokens[stack[k]!]!.name !== t.name) k--;
        if (k >= 0) {
          const open = stack[k]!;
          this.match[open] = i;
          this.match[i] = open;
          this.canon[i] = this.canon[open];
          this.parent[i] = k > 0 ? stack[k - 1]! : -1;
          stack.length = k;
          frameStack.length = k + 1;
        }
      }
    }
  }

  /** Canonical name of the parent element of token i. */
  parentName(i: number): string | undefined {
    const p = this.parent[i]!;
    return p >= 0 ? this.canon[p] : undefined;
  }

  /** True when an ancestor of token i has one of the given canonical names. */
  hasAncestor(i: number, names: ReadonlySet<string>): boolean {
    for (let p = this.parent[i]!; p >= 0; p = this.parent[p]!) if (names.has(this.canon[p]!)) return true;
    return false;
  }

  attrs(i: number): CanonAttr[] {
    const t = this.tokens[i]!;
    const frame = this.frames[i] ?? ROOT_FRAME;
    return parseAttrs(t.raw).map((a) => ({ ...a, canon: canonName(frame, a.name, true) }));
  }

  attr(i: number, canon: string): CanonAttr | undefined {
    return this.attrs(i).find((a) => a.canon === canon);
  }

  /** Sets an attribute value (decoded) on tag i, adding the attribute when missing. */
  setAttr(i: number, canonOrRaw: string, value: string): void {
    const t = this.tokens[i]!;
    const a = this.attrs(i).find((x) => x.canon === canonOrRaw || x.name === canonOrRaw);
    if (a) {
      t.raw = t.raw.slice(0, a.valueStart) + encodeAttr(value, a.quote) + t.raw.slice(a.valueEnd);
    } else {
      const end = t.type === 'selfclose' ? t.raw.lastIndexOf('/') : t.raw.length - 1;
      t.raw = `${t.raw.slice(0, end).replace(/\s+$/, '')} ${canonOrRaw}="${encodeAttr(value)}"${t.raw.slice(end)}`;
    }
    this.modified = true;
  }

  removeAttr(i: number, rawName: string): void {
    const t = this.tokens[i]!;
    const a = parseAttrs(t.raw).find((x) => x.name === rawName);
    if (!a) return;
    const raw = t.raw;
    let s = a.valueStart - 2; // before the quote
    while (s >= 0 && /\s/.test(raw[s]!)) s--; // at '='
    s--;
    while (s >= 0 && /\s/.test(raw[s]!)) s--; // last character of the name
    s = s - rawName.length + 1;
    while (s > 0 && /\s/.test(raw[s - 1]!)) s--;
    t.raw = raw.slice(0, s) + raw.slice(a.valueEnd + 1);
    this.modified = true;
  }

  /** Removes the element starting at tag i (with its content). */
  removeElement(i: number): void {
    const end = this.tokens[i]!.type === 'open' && this.match[i]! >= 0 ? this.match[i]! : i;
    for (let k = i; k <= end; k++) this.tokens[k]!.raw = '';
    this.modified = true;
  }

  /** Decoded text of the direct text children of the element opened at i. */
  textOf(i: number): string {
    let s = '';
    const end = this.match[i]!;
    if (end < 0) return s;
    for (let k = i + 1; k < end; k++) {
      const t = this.tokens[k]!;
      if (this.parent[k] !== i) continue;
      if (t.type === 'text') s += decodeEntities(t.raw);
      else if (t.type === 'cdata') s += t.raw.slice(9, -3);
    }
    return s;
  }

  /** Text tokens directly inside the element opened at i. */
  textTokens(i: number): number[] {
    const out: number[] = [];
    const end = this.match[i]!;
    if (end < 0) return out;
    for (let k = i + 1; k < end; k++) {
      const t = this.tokens[k]!;
      if (this.parent[k] === i && (t.type === 'text' || t.type === 'cdata')) out.push(k);
    }
    return out;
  }

  toBytes(): Uint8Array {
    let s = '';
    for (const t of this.tokens) s += t.raw;
    return encodeString(s, this.encoding, this.bom);
  }
}

// ---------------------------------------------------------------------------------------------
// Units and pieces

/** How a piece's text is stored: plain XML text, OOXML escaped string (_xHHHH_), or attribute. */
export type PieceEncoding = 'xml' | 'xstr' | 'xstr-dml';

export interface Piece {
  type: 'text' | 'atom' | 'attr';
  tok: number;
  start: number;
  end: number;
  text: string;
  enc?: PieceEncoding;
  /** For text pieces: the open tag of the element, to set xml:space="preserve" when needed. */
  open?: number;
  /** For attribute pieces: the raw attribute name. */
  attr?: string;
}

export interface Unit {
  text: string;
  loc: string;
  ctx: SegmentContext;
  pieces: Piece[];
  /** Sort key: reading order inside the part. */
  order: number;
  /** Custom write-back instead of the piece mapping. */
  apply?: (edits: Edit[], newText: string) => void;
  /** Text after edits (set in write mode). */
  result?: string;
  /** Free slot for processors (table coordinates, cell info). */
  meta?: unknown;
}

const XSTR_RE = /_x([0-9A-Fa-f]{4})_/g;

export function decodeXstr(s: string, dml: boolean): string {
  if (s.indexOf('_x') < 0) return s;
  return s.replace(XSTR_RE, (_m, h: string) => {
    const c = String.fromCharCode(parseInt(h, 16));
    return c === '\v' && dml ? '\n' : c;
  });
}

export function encodeXstr(s: string, dml: boolean): string {
  let out = s.replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_');
  if (dml) out = out.replace(/\n/g, '_x000B_');
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`);
}

/** Decoded text of a text or CDATA token. */
export function tokenText(t: XmlToken, enc: PieceEncoding = 'xml'): string {
  const s = t.type === 'cdata' ? t.raw.slice(9, -3) : decodeEntities(t.raw);
  return enc === 'xml' ? s : decodeXstr(s, enc === 'xstr-dml');
}

/** Builds unit text and pieces incrementally. */
export class UnitBuilder {
  text = '';
  pieces: Piece[] = [];
  addText(px: XmlPart, tok: number, enc: PieceEncoding = 'xml', open?: number): void {
    const s = tokenText(px.tokens[tok]!, enc);
    if (!s) return;
    const p: Piece = { type: 'text', tok, start: this.text.length, end: this.text.length + s.length, text: s, enc };
    if (open !== undefined) p.open = open;
    this.pieces.push(p);
    this.text += s;
  }
  addAtom(tok: number, ch: string): void {
    this.pieces.push({ type: 'atom', tok, start: this.text.length, end: this.text.length + ch.length, text: ch });
    this.text += ch;
  }
  /** A separator that exists only in the segment text (e.g. between table cells); it cannot be removed. */
  addSeparator(ch: string): void {
    this.pieces.push({ type: 'atom', tok: -1, start: this.text.length, end: this.text.length + ch.length, text: ch });
    this.text += ch;
  }
  get hasText(): boolean {
    return this.pieces.some((p) => p.type === 'text');
  }
}

export function attrUnit(px: XmlPart, tok: number, a: XmlAttr, loc: string, ctx: SegmentContext, order = tok): Unit {
  return {
    text: a.value,
    loc,
    ctx,
    order,
    pieces: [{ type: 'attr', tok, start: 0, end: a.value.length, text: a.value, attr: a.name }],
  };
}

/** A unit for the direct text content of the element opened at i. */
export function elementUnit(px: XmlPart, i: number, loc: string, ctx: SegmentContext, enc: PieceEncoding = 'xml'): Unit {
  const b = new UnitBuilder();
  for (const k of px.textTokens(i)) b.addText(px, k, enc, i);
  return { text: b.text, loc, ctx, order: i, pieces: b.pieces };
}

export class EditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EditError';
  }
}

export function checkEdits(text: string, edits: readonly Edit[]): void {
  let at = 0;
  for (const e of edits) {
    if (!(e.start >= at && e.end >= e.start && e.end <= text.length)) throw new EditError(`bad edit ${e.start}-${e.end} on text of length ${text.length}`);
    at = e.end;
  }
}

/**
 * Distributes unit edits onto pieces. The replacement goes into the piece where the edit starts;
 * covered characters are removed from the following pieces. Atoms covered by an edit are removed.
 * Returns local edits per piece index.
 */
export function distributeEdits(pieces: readonly Piece[], edits: readonly Edit[]): Map<number, Edit[]> {
  const out = new Map<number, Edit[]>();
  const push = (i: number, e: Edit) => {
    let l = out.get(i);
    if (!l) out.set(i, (l = []));
    l.push(e);
  };
  const editable = (p: Piece) => p.type !== 'atom';
  for (const e of edits) {
    let anchor = -1;
    const covered: number[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]!;
      if (p.start < e.end && p.end > e.start) {
        covered.push(i);
        if (anchor < 0 && editable(p)) anchor = i;
      }
    }
    let insertAt = -1;
    if (anchor < 0) {
      // Pure insertion, or the edit covers only atoms: find the nearest editable piece.
      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i]!;
        if (editable(p) && p.start <= e.start && e.start <= p.end) {
          anchor = i;
          break;
        }
      }
      if (anchor < 0) for (let i = 0; i < pieces.length; i++) if (editable(pieces[i]!) && pieces[i]!.start >= e.start) { anchor = i; break; }
      if (anchor < 0) for (let i = pieces.length - 1; i >= 0; i--) if (editable(pieces[i]!)) { anchor = i; break; }
      if (anchor < 0) {
        if (e.text) throw new EditError('edit has no text piece to go into');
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

export function applyLocal(text: string, edits: readonly Edit[]): string {
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += text.slice(at, e.start) + e.text;
    at = Math.max(at, e.end);
  }
  return out + text.slice(at);
}

export function encodePieceText(s: string, enc: PieceEncoding | undefined): string {
  if (enc === 'xstr') return encodeText(encodeXstr(s, false));
  if (enc === 'xstr-dml') return encodeText(encodeXstr(s, true));
  return encodeText(s);
}

/** Applies unit edits to the part tokens. */
export function applyUnit(px: XmlPart, u: Unit, edits: Edit[]): void {
  checkEdits(u.text, edits);
  let newText = '';
  {
    let at = 0;
    for (const e of edits) {
      newText += u.text.slice(at, e.start) + e.text;
      at = e.end;
    }
    newText += u.text.slice(at);
  }
  u.result = newText;
  if (u.apply) {
    u.apply(edits, newText);
    px.modified = true;
    return;
  }
  const local = distributeEdits(u.pieces, edits);
  for (const [i, le] of local) {
    const p = u.pieces[i]!;
    if (p.type === 'atom') {
      if (p.tok >= 0) px.tokens[p.tok]!.raw = '';
      continue;
    }
    const s = applyLocal(p.text, le);
    if (s === p.text) continue;
    if (p.type === 'attr') {
      px.setAttr(p.tok, p.attr!, p.enc && p.enc !== 'xml' ? encodeXstr(s, p.enc === 'xstr-dml') : s);
      p.text = s;
      continue;
    }
    const t = px.tokens[p.tok]!;
    t.raw = encodePieceText(s, p.enc);
    t.type = 'text';
    p.text = s;
    if (p.open !== undefined && /^\s|\s$/.test(s)) ensurePreserve(px, p.open);
  }
  px.modified = true;
}

/** Adds xml:space="preserve" to an open tag (w:t, x:t) so leading and trailing spaces survive. */
export function ensurePreserve(px: XmlPart, open: number): void {
  const n = px.canon[open];
  if (n !== 'w:t' && n !== 'x:t' && n !== 'w:delText' && n !== 'w:instrText' && n !== 'm:t') return;
  const t = px.tokens[open]!;
  if (/xml:space\s*=/.test(t.raw)) return;
  t.raw = t.raw.replace(/^(<[^\s/>]+)/, '$1 xml:space="preserve"');
}

/** True for plain numbers as written in OOXML values. */
export function isNumeric(s: string): boolean {
  return /^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/.test(s);
}
