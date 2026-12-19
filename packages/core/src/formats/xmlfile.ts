// Generic XML files: MS Project XML, Confluence and SharePoint exports, SVG, XLIFF and the like.
// Uses the byte-preserving tokenizer, so untouched bytes stay identical.

import { applyEdits, type FormatHandler, type HandlerContext, type SegmentContext, type VerifyResult } from '../types.ts';
import { decodeBytes, encodeString, extOf, type DecodedText } from './encoding.ts';
import { asciiHead, encodingFromLabel, isInlineElement, joinTokens, refsForUnrepresentable, type MarkupAttr } from './html.ts';
import { checkSize, editPieces, withLimits, type Piece } from './text.ts';
import { checkBalanced, decodeEntities, encodeAttr, encodeText, localName, parseAttrs, tokenizeXml, XmlError, type XmlToken } from './xml.ts';
import { SkipFileError } from '../types.ts';

// ---- the markup walker: text runs are grouped per block element, so "Max <b>Mustermann</b>" is one
// segment; edits are spread back onto the text tokens.

interface GroupInfo {
  /** Name of the innermost element that holds the group. */
  element: string;
  /** Element names from the root down to that element. */
  path: string[];
  /** Token index of each open tag in path: identifies element instances, e.g. for records. */
  ids: number[];
  /** One text node directly between an open and its close tag, e.g. <Name>Max</Name>. */
  leaf: boolean;
  text: string;
}

interface MarkupOptions {
  decodeText(raw: string): string;
  encodeText(text: string): string;
  /** CDATA sections, XML only. */
  encodeCdata?(text: string): string;
  parseAttrs(rawTag: string): MarkupAttr[];
  encodeAttr(value: string, quote: '"' | "'" | ''): string;
  /** Inline elements do not end a text group. */
  isInline(name: string): boolean;
  /** Elements that show as a line break inside a group, e.g. <br>. */
  isLineBreak(name: string): boolean;
  /** Elements whose content is not text, e.g. script and style. */
  isSkipped(name: string): boolean;
  groupCtx(g: GroupInfo): SegmentContext | undefined;
  attrCtx(element: string, attr: MarkupAttr, attrs: MarkupAttr[]): SegmentContext | undefined;
}

interface PieceRef extends Piece {
  token: number;
  cdata: boolean;
  crlf: boolean;
}

/** Walks the tokens and calls rewrite; replaces the raw text of changed tokens in place. Returns whether anything changed. */
function walkMarkup(tokens: XmlToken[], opts: MarkupOptions, rewrite: HandlerContext['rewrite']): boolean {
  const stack: string[] = [];
  const ids: number[] = [];
  let groupIds: number[] = [];
  let group: PieceRef[] = [];
  let groupElement = '';
  let groupPath: string[] = [];
  let changed = false;
  let p = 0;
  let a = 0;
  let c = 0;
  const skipped = () => stack.some((n) => opts.isSkipped(n));

  // A comment is a segment of its own and does not end the text around it, commented-out markup included.
  const doComment = (ti: number) => {
    const tok = tokens[ti]!;
    const tail = tok.raw.endsWith('-->') ? 3 : 0;
    const inner = tok.raw.slice(4, tok.raw.length - tail);
    if (inner.startsWith('[') || !/\p{L}{2}/u.test(inner)) return;
    const lead = inner.length - inner.trimStart().length;
    const edits = rewrite({ text: inner.trim(), loc: `#c${++c}`, ctx: { kind: 'text', field: 'comment' } });
    if (!edits || !edits.length) return;
    // "--" ends a comment early, ">" can too
    const safe = edits.map((e) => ({ start: e.start + lead, end: e.end + lead, text: e.text.replace(/-{2,}/g, '-').replace(/>/g, ' ') }));
    tok.raw = `<!--${applyEdits(inner, safe)}${tail ? '-->' : ''}`;
    changed = true;
  };

  const flush = () => {
    const pieces = group;
    group = [];
    while (pieces.length && !pieces[pieces.length - 1]!.editable) pieces.pop();
    if (!pieces.some((x) => x.editable && /\S/.test(x.text))) return;
    const text = pieces.map((x) => x.text).join('');
    const first = pieces[0]!;
    const leaf =
      pieces.length === 1 && tokens[first.token - 1]?.type === 'open' && tokens[first.token + 1]?.type === 'close';
    const segCtx = opts.groupCtx({ element: groupElement, path: groupPath, ids: groupIds, leaf, text });
    if (!segCtx) return;
    const edits = rewrite({ text, loc: `#p${++p}`, ctx: segCtx });
    if (!edits || !edits.length) return;
    const out = editPieces(pieces, edits);
    pieces.forEach((piece, i) => {
      if (!piece.editable || out[i] === piece.text) return;
      let t = out[i]!;
      if (piece.crlf) t = t.replace(/\r?\n/g, '\r\n');
      const tok = tokens[piece.token]!;
      tok.raw = piece.cdata ? `<![CDATA[${(opts.encodeCdata ?? ((s: string) => s))(t)}]]>` : opts.encodeText(t);
      changed = true;
    });
  };

  const addPiece = (token: number, decoded: string, cdata: boolean) => {
    if (!group.length) {
      groupElement = stack[stack.length - 1] ?? '';
      groupPath = [...stack];
      groupIds = [...ids];
    }
    const crlf = decoded.includes('\r\n');
    group.push({ token, text: decoded.replace(/\r\n?/g, '\n'), editable: true, cdata, crlf });
  };

  const doAttrs = (ti: number, name: string) => {
    const tok = tokens[ti]!;
    const attrs = opts.parseAttrs(tok.raw);
    let raw = tok.raw;
    // Rewrite in reading order, splice from the end so offsets stay valid.
    const repl: { at: MarkupAttr; value: string }[] = [];
    for (const at of attrs) {
      if (!/\S/.test(at.value)) continue;
      const segCtx = opts.attrCtx(name, at, attrs);
      if (!segCtx) continue;
      const text = at.value.replace(/\r\n?/g, '\n');
      const edits = rewrite({ text, loc: `#a${++a}`, ctx: segCtx });
      if (!edits || !edits.length) continue;
      const out = editPieces([{ text, editable: true }], edits)[0]!;
      if (out !== text) repl.push({ at, value: out });
    }
    for (let k = repl.length - 1; k >= 0; k--) {
      const { at, value } = repl[k]!;
      const enc = opts.encodeAttr(value, at.quote);
      raw = raw.slice(0, at.valueStart) + (at.quote ? enc : `"${enc}"`) + raw.slice(at.valueEnd);
    }
    if (raw !== tok.raw) {
      tok.raw = raw;
      changed = true;
    }
  };

  tokens.forEach((t, ti) => {
    if (t.type === 'open' || t.type === 'selfclose') {
      const name = t.name ?? '';
      if (opts.isLineBreak(name)) {
        if (group.length) group.push({ token: ti, text: '\n', editable: false, cdata: false, crlf: false });
      } else if (!opts.isInline(name)) flush();
      if (!skipped()) doAttrs(ti, name);
      if (t.type === 'open') {
        stack.push(name);
        ids.push(ti);
      }
    } else if (t.type === 'close') {
      const name = t.name ?? '';
      if (!opts.isInline(name)) flush();
      const at = stack.lastIndexOf(name);
      if (at >= 0) stack.length = ids.length = at;
    } else if (t.type === 'text') {
      if (!skipped()) addPiece(ti, opts.decodeText(t.raw), false);
    } else if (t.type === 'cdata') {
      if (!skipped()) addPiece(ti, t.raw.slice(9, -3), true);
    } else if (t.type === 'comment') {
      if (!skipped()) doComment(ti);
    }
  });
  flush();
  return changed;
}


function finishMarkup(input: Uint8Array, ctx: HandlerContext, dec: DecodedText, tokens: XmlToken[], changed: boolean): Uint8Array {
  if (ctx.mode === 'scan' || !changed) return input;
  const text = joinTokens(tokens);
  if (text === dec.text) return input;
  return encodeString(text, dec.encoding, dec.bom);
}

// ---- the handler

/** Leaf values up to this length are table-like cells; longer text is a paragraph. */
const CELL_MAX = 200;

const SKIP_ATTRS = /^(xmlns(:.*)?|xml:space|xml:lang|xsi:.*|version|encoding|standalone)$/;
// Word 2003 XML: font and style names ("Calibri Light", style "footer") and revision ids
// (wsp:rsidR="00AD706C", read as a company "00 AD") are not content, and a changed one breaks the
// layout. The raw sweep ignores the same names (sweep.ts FONT_ATTR, FONT_ELEMENT).
const FONT_ATTRS = /^(w:ascii|w:hAnsi|w:h-ansi|w:eastAsia|w:fareast|w:cs|w:styleId|\w+:rsid\w*)$/;
const FONT_ELEMENTS = /^(w:font|wx:font|w:altName|w:name|w:rFonts?|w:pStyle|w:rStyle|w:tblStyle|w:link|w:basedOn|w:next|w:lsdException)$/;
const FONT_VALUE = /^(w:val|wx:val|w:name)$/;
const isFontOrStyle = (el: string, at: string) => FONT_ATTRS.test(at) || (FONT_VALUE.test(at) && FONT_ELEMENTS.test(el));

/** Elements whose content is code, styling or binary data. */
const SKIPPED = new Set(['script', 'style', 'binData', 'BinData', 'base64Binary']);
/** Word 2003 XML font table (names, panose, code page bits) and revision id table. */
const SKIPPED_WORD = new Set(['w:fonts', 'w:rsids', 'wsp:rsids']);

export function xmlEncodingHint(bytes: Uint8Array) {
  const m = /^(?:\xef\xbb\xbf)?\s*<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/.exec(asciiHead(bytes, 512));
  return encodingFromLabel(m?.[1]);
}

async function processXml(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input, xmlEncodingHint(input));
  if (/data:image\//i.test(dec.text)) ctx.issue({ level: 'info', code: 'image-not-checked', message: 'Inline images in the XML were not checked.' });
  let tokens;
  try {
    tokens = tokenizeXml(dec.text);
  } catch (e) {
    if (e instanceof XmlError) throw new SkipFileError('invalid-xml', e.message);
    throw e;
  }
  if (tokens.some((t) => t.name && /^(?:binData|base64Binary)$/i.test(localName(t.name)))) {
    throw new SkipFileError('unsupported', 'XML with embedded binary data cannot be checked');
  }
  const enc = dec.encoding;
  const changed = walkMarkup(
    tokens,
    {
      decodeText: decodeEntities,
      encodeText: (s) => refsForUnrepresentable(encodeText(s), enc),
      encodeCdata: (s) => s.replace(/]]>/g, ']]]]><![CDATA[>'),
      parseAttrs: (raw) => parseAttrs(raw) as MarkupAttr[],
      encodeAttr: (v, q) => refsForUnrepresentable(encodeAttr(v, q === "'" ? "'" : '"'), enc),
      isInline: isInlineElement,
      isLineBreak: (n) => localName(n) === 'br',
      isSkipped: (n) => SKIPPED.has(localName(n)) || SKIPPED_WORD.has(n),
      groupCtx: (g) => {
        const field = localName(g.element);
        const segCtx: SegmentContext = { kind: g.leaf && g.text.length <= CELL_MAX && !g.text.trim().includes('\n') ? 'cell' : 'paragraph' };
        if (field) segCtx.field = field;
        // The parent element is the record: <Resource><Name/><EmailAddress/></Resource>.
        if (segCtx.kind === 'cell' && g.path.length >= 2) {
          segCtx.record = `${g.path.slice(0, -1).map(localName).join('/')}@${g.ids[g.ids.length - 2]}`;
        }
        return segCtx;
      },
      attrCtx: (el, at) => (SKIP_ATTRS.test(at.name) || isFontOrStyle(el, at.name) ? undefined : { kind: 'attribute', field: localName(at.name) }),
    },
    withLimits(ctx.rewrite, dec),
  );
  return finishMarkup(input, ctx, dec, tokens, changed);
}

const XML_EXTS = new Set(['xml', 'svg', 'xlf', 'xliff', 'resx', 'kml', 'gpx', 'rss', 'atom', 'xsd', 'xsl', 'xslt', 'mspdi', 'plist', 'opml', 'rdf']);

export const xmlFileHandler: FormatHandler = {
  id: 'xml',
  accepts: (name, head) => {
    const ext = extOf(name);
    if (XML_EXTS.has(ext)) return true;
    if (ext !== '' && ext !== 'xls' && ext !== 'doc') return false;
    return /^\s*(?:<\?xml\s|<Workbook[\s>]|<w:wordDocument[\s>])/i.test(decodeBytes(head).text);
  },
  process: processXml,
  verify: async (output): Promise<VerifyResult> => {
    const problem = checkBalanced(decodeBytes(output, xmlEncodingHint(output)).text);
    return problem ? { ok: false, problems: [problem] } : { ok: true, problems: [] };
  },
};
