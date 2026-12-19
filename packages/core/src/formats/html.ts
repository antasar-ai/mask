// HTML: a byte-preserving tokenizer, and one walker for HTML files and the HTML bodies of mails (EML, MSG).
// The tokenizer and the attribute and charset helpers are shared with generic XML (xmlfile.ts).

import type { Edit, FormatHandler, HandlerContext, Rewrite, SegmentContext, VerifyResult } from '../types.ts';
import { decodeBytes, encodeString, extOf } from './encoding.ts';
import type { TextEncodingName } from './encoding.ts';
import { checkSize, representable, verifyDecodes, withLimits } from './text.ts';
import type { XmlToken } from './xml.ts';
import { decodeHtml, decodeHtmlEntities, type Decoded } from './entities.ts';
import { TextMap, nodeEdits } from './text-map.ts';

export interface MarkupAttr {
  name: string;
  /** Decoded value. */
  value: string;
  /** Offsets of the raw value inside the tag's raw text (between the quotes, if any). */
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'" | '';
}

/** Writes characters the encoding cannot hold as numeric character references. */
export function refsForUnrepresentable(s: string, encoding: TextEncodingName): string {
  if (encoding !== 'windows-1252') return s;
  let out = '';
  for (const ch of s) out += representable(ch, encoding) ? ch : `&#${ch.codePointAt(0)};`;
  return out;
}

/** Charset label to one of the encodings we can write. */
export function encodingFromLabel(label: string | undefined): TextEncodingName | undefined {
  if (!label) return undefined;
  const l = label.trim().toLowerCase();
  if (l === 'utf-8' || l === 'utf8') return 'utf-8';
  if (/^(iso-?8859-1|iso-?8859-15|latin-?1|l1|windows-1252|cp1252|us-ascii|ascii)$/.test(l)) return 'windows-1252';
  if (l === 'utf-16le') return 'utf-16le';
  if (l === 'utf-16be') return 'utf-16be';
  return undefined;
}

export function asciiHead(bytes: Uint8Array, max = 2048): string {
  let s = '';
  const n = Math.min(bytes.length, max);
  for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]!);
  return s;
}

export function joinTokens(tokens: readonly XmlToken[]): string {
  let s = '';
  for (const t of tokens) s += t.raw;
  return s;
}

// ---------------------------------------------------------------------------------------------
// HTML tokenizer, shared with the HTML bodies of mails

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Elements whose content is not markup: script and style become one 'raw' token, the others one 'text' token. */
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'plaintext']);

const isAsciiLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/** End of the tag starting before `from` (exclusive): skips quoted attribute values; a broken tag ends before the next '<'. */
function findTagEnd(html: string, from: number): number {
  let i = from;
  const n = html.length;
  while (i < n) {
    const ch = html.charCodeAt(i);
    if (ch === 62 /* > */) return i + 1;
    if (ch === 61 /* = */) {
      let j = i + 1;
      while (j < n && (html[j] === ' ' || html[j] === '\t' || html[j] === '\r' || html[j] === '\n')) j++;
      const q = html[j];
      if (q === '"' || q === "'") {
        const end = html.indexOf(q, j + 1);
        if (end < 0) {
          const gt = html.indexOf('>', j);
          return gt < 0 ? n : gt + 1;
        }
        i = end + 1;
        continue;
      }
    }
    if (ch === 60 /* < */ && i > from) return i;
    i++;
  }
  return n;
}

/** Byte-preserving, lenient HTML tokenizer: joining the raw texts gives the input back. Names are lower case. */
export function tokenizeHtml(html: string): XmlToken[] {
  const out: XmlToken[] = [];
  const n = html.length;
  let i = 0;
  let textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart) out.push({ type: 'text', raw: html.slice(textStart, end) });
  };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const c = html.charCodeAt(lt + 1);
    // the inside of a conditional comment is markup that Outlook and Word render: <!--[if gte mso 9]><xml>…<![endif]-->
    const cond = html.startsWith('<!--[if', lt) ? html.indexOf(']>', lt + 7) : -1;
    if (cond > 0 && !html.startsWith('<!-->', cond + 1) && html.indexOf('-->', lt + 4) > cond) {
      pushText(lt);
      out.push({ type: 'doctype', raw: html.slice(lt, cond + 2) });
      i = textStart = cond + 2;
    } else if (html.startsWith('<!--', lt)) {
      pushText(lt);
      const e = html.indexOf('-->', lt + 4);
      const end = e < 0 ? n : e + 3;
      out.push({ type: 'comment', raw: html.slice(lt, end) });
      i = textStart = end;
    } else if (c === 33 /* ! */ || c === 63 /* ? */) {
      pushText(lt);
      const e = html.indexOf('>', lt + 2);
      const end = e < 0 ? n : e + 1;
      out.push({ type: html.startsWith('<![CDATA[', lt) ? 'cdata' : c === 63 ? 'pi' : 'doctype', raw: html.slice(lt, end) });
      i = textStart = end;
    } else if (isAsciiLetter(c) || (c === 47 /* / */ && isAsciiLetter(html.charCodeAt(lt + 2)))) {
      pushText(lt);
      const end = findTagEnd(html, lt + 1);
      const raw = html.slice(lt, end);
      const name = /^<\/?([^\s/>]+)/.exec(raw)![1]!.toLowerCase();
      i = textStart = end;
      if (c === 47) {
        out.push({ type: 'close', raw, name });
        continue;
      }
      const self = VOID.has(name) || raw.endsWith('/>');
      out.push({ type: self ? 'selfclose' : 'open', raw, name });
      if (!self && RAW_TEXT.has(name)) {
        const re = new RegExp(`</${name}[\\s>/]`, 'ig');
        re.lastIndex = end;
        const m = re.exec(html);
        const stop = m ? m.index : n;
        if (stop > end) out.push({ type: name === 'script' || name === 'style' ? 'raw' : 'text', raw: html.slice(end, stop) });
        i = textStart = stop;
      }
    } else {
      i = lt + 1; // a bare '<' is text
    }
  }
  pushText(n);
  return out;
}

/** Attributes of a raw tag, values decoded, with the raw value span (between the quotes, if any). */
export function parseHtmlAttrs(rawTag: string): MarkupAttr[] {
  const attrs: MarkupAttr[] = [];
  const m0 = /^<\/?[^\s/>]*/.exec(rawTag);
  let i = m0 ? m0[0].length : 1;
  const n = rawTag.length;
  while (i < n) {
    while (i < n && /[\s/]/.test(rawTag[i]!)) i++;
    if (i >= n || rawTag[i] === '>') break;
    const ns = i;
    while (i < n && !/[\s=>/]/.test(rawTag[i]!)) i++;
    if (i === ns) {
      i++;
      continue;
    }
    const name = rawTag.slice(ns, i).toLowerCase();
    let j = i;
    while (j < n && /\s/.test(rawTag[j]!)) j++;
    if (rawTag[j] !== '=') {
      i = j;
      continue;
    }
    j++;
    while (j < n && /\s/.test(rawTag[j]!)) j++;
    const q = rawTag[j];
    if (q === '"' || q === "'") {
      let end = rawTag.indexOf(q, j + 1);
      if (end < 0) end = n - 1;
      attrs.push({ name, value: decodeHtmlEntities(rawTag.slice(j + 1, end)), valueStart: j + 1, valueEnd: end, quote: q });
      i = end + 1;
    } else {
      let end = j;
      while (end < n && !/[\s>]/.test(rawTag[end]!)) end++;
      attrs.push({ name, value: decodeHtmlEntities(rawTag.slice(j, end)), valueStart: j, valueEnd: end, quote: '' });
      i = end;
    }
  }
  return attrs;
}

// ---------------------------------------------------------------------------------------------
// HTML walker, for HTML files and the HTML bodies of mails: text nodes are grouped per block element into
// one segment ("Max <b>Mustermann</b>"), whitespace runs read as one space; link targets, alt and title
// texts and meta fields are segments of their own. Only the replaced text is written anew: every
// untouched byte, entities included, is kept.

/** Elements that start and end a block of text; all others (b, span, font, o:p, st1:PersonName) run on. */
const BLOCK = new Set(
  (
    'address article aside blockquote body caption center dd details dialog dir div dl dt fieldset figcaption figure footer ' +
    'form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe legend li main menu nav noscript ol optgroup option ' +
    'p pre section select summary table tbody td template textarea tfoot th thead title tr ul xml'
  ).split(' '),
);

/** <meta name="…" content="…">: the names whose content is a person, a title or free text. */
const META_FIELDS = new Set(['author', 'description', 'keywords', 'copyright', 'publisher', 'creator', 'owner', 'reply-to']);

/** Which attribute values are segments: link targets, address-like sources, and the texts people read. */
function attrKind(name: string, raw: string): boolean {
  if (!/\S/.test(raw)) return false;
  // in-page anchors are taken too: "#Max_Mustermann" is a name
  if (name === 'href') return !/^\s*(cid:|javascript:|data:)/i.test(raw);
  if (name === 'src' || name === 'background' || name === 'action') return /^\s*(https?:|mailto:|file:|\\\\)/i.test(raw);
  // o:title, v:alt: Office's VML shapes carry a name like title and alt do
  return name === 'alt' || name === 'title' || /^[a-z]+:(?:title|alt)$/.test(name);
}

function metaField(attrs: MarkupAttr[]): string | undefined {
  const name = attrs.find((x) => x.name === 'name' || x.name === 'property')?.value.trim().toLowerCase();
  return name && (META_FIELDS.has(name) || name.endsWith(':author') || name.endsWith(':title')) ? name : undefined;
}

/** Escapes text for an HTML text node or attribute value; characters the charset lacks become &#N;. */
export function encodeHtml(text: string, canEncode: (ch: string) => boolean, quote?: '"' | "'"): string {
  let out = '';
  for (const ch of text) {
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (quote === '"' && ch === '"') out += '&quot;';
    else if (quote === "'" && ch === "'") out += '&#39;';
    else if (ch.charCodeAt(0) < 0x80 || canEncode(ch)) out += ch;
    else out += `&#${ch.codePointAt(0)};`;
  }
  return out;
}

/** Applies edits given in decoded coordinates to the raw text, re-encoding only the replaced parts. */
function applyDecodedEdits(raw: string, dec: Decoded, edits: readonly Edit[], encode: (s: string) => string): string {
  let out = '';
  let at = 0;
  for (const e of edits) {
    const rs = dec.pos[e.start]!;
    const re = dec.pos[e.end]!;
    if (rs < at) continue;
    out += raw.slice(at, rs) + encode(e.text);
    at = re;
  }
  return out + raw.slice(at);
}

export interface HtmlRewriteOptions {
  /** Location prefix, e.g. "1.2/html" or "__substg1.0_10130102". */
  loc: string;
  rewrite: Rewrite;
  /** Whether the output charset can hold a character; others are written as numeric references. */
  canEncode?: (ch: string) => boolean;
  record?: string;
}

/**
 * Calls rewrite for the text blocks, comments, link targets, alt and title texts and meta fields of an
 * HTML document. Returns the rewritten HTML, or undefined when nothing changed.
 */
export function rewriteHtml(html: string, opts: HtmlRewriteOptions): string | undefined {
  const tokens = tokenizeHtml(html);
  const canEncode = opts.canEncode ?? (() => true);
  const decoded = new Map<number, Decoded>();
  const textEdits = new Map<number, Edit[]>(); // token index -> edits in decoded coordinates
  const tagEdits = new Map<number, { attr: MarkupAttr; dec: Decoded; edits: Edit[] }[]>();
  let block = new TextMap();
  let blockCtx: SegmentContext = { kind: 'paragraph' };
  let blockEl = '';
  let nBlock = 0;
  let nAttr = 0;
  let nComment = 0;
  let pre = 0;
  let skip = 0; // inside <script>/<style> content we do not segment
  // Word's <xml> block: each element's text is a property of its own (o:Author, o:LastAuthor)
  let xml = 0;
  let xmlField = '';

  const ctx = (kind: SegmentContext['kind'], field?: string): SegmentContext => {
    const c: SegmentContext = { kind };
    if (field) c.field = field;
    if (opts.record) c.record = opts.record;
    return c;
  };
  /** What the block that starts now is: a property of Word's <xml>, the title, a table cell, or running text. */
  const ctxNow = (): SegmentContext =>
    xml > 0 ? ctx('metadata', xmlField) : blockEl === 'title' ? ctx('subject', 'title') : blockEl === 'td' ? ctx('cell') : blockEl === 'th' ? ctx('header-cell') : ctx('paragraph');

  const flush = () => {
    const b = block.trim();
    block = new TextMap();
    if (!b.text) return;
    const edits = opts.rewrite({ text: b.text, loc: `${opts.loc}#p${nBlock++}`, ctx: blockCtx });
    if (!edits?.length) return;
    for (const [node, list] of nodeEdits(b, edits)) {
      const cur = textEdits.get(node);
      if (cur) cur.push(...list);
      else textEdits.set(node, list);
    }
  };

  const addText = (idx: number, s: string) => {
    if (!block.text) blockCtx = ctxNow();
    let i = 0;
    while (i < s.length) {
      const ch = s[i]!;
      if (pre > 0) {
        const crlf = ch === '\r' && s[i + 1] === '\n' ? 2 : 0;
        if (crlf || ch === '\r' || ch === '\n') block.addCollapsed(idx, i, i + (crlf || 1), '\n');
        else block.add(idx, i, ch);
        i += crlf || 1;
        continue;
      }
      if (/[ \t\r\n\f]/.test(ch)) {
        let j = i + 1;
        while (j < s.length && /[ \t\r\n\f]/.test(s[j]!)) j++;
        const last = block.lastChar();
        if (block.length > 0 && last !== ' ' && last !== '\n') block.addCollapsed(idx, i, j, ' ');
        i = j;
        continue;
      }
      let j = i + 1;
      while (j < s.length && !/[ \t\r\n\f]/.test(s[j]!)) j++;
      block.add(idx, i, s.slice(i, j));
      i = j;
    }
  };

  const addComment = (idx: number, raw: string) => {
    const inner = raw.slice(4, raw.endsWith('-->') ? -3 : undefined);
    if (inner.startsWith('[') || !/\p{L}{2}/u.test(inner)) return;
    const lead = inner.length - inner.trimStart().length;
    const edits = opts.rewrite({ text: inner.trim(), loc: `${opts.loc}#c${nComment++}`, ctx: ctx('text', 'comment') });
    if (!edits?.length) return;
    // "--" ends a comment early, ">" can too
    textEdits.set(idx, edits.map((e) => ({ start: e.start + lead, end: e.end + lead, text: e.text.replace(/-{2,}/g, '-').replace(/>/g, ' ') })));
    decoded.set(idx, { text: inner, pos: Int32Array.from({ length: inner.length + 1 }, (_, k) => k) });
  };

  const addAttrs = (idx: number, name: string, raw: string) => {
    const attrs = parseHtmlAttrs(raw);
    const meta = name === 'meta' ? metaField(attrs) : undefined;
    for (const a of attrs) {
      const rawVal = raw.slice(a.valueStart, a.valueEnd);
      const isMeta = a.name === 'content' && !!meta && /\S/.test(rawVal);
      const account = a.name === 'data-account-id' || a.name === 'data-username' ||
        (a.name === 'rel' && attrs.some((item) => item.name === 'class' && item.value.split(/\s+/).includes('user-hover')));
      if (!isMeta && !account && !attrKind(a.name, rawVal)) continue;
      const dec = decodeHtml(rawVal);
      const edits = opts.rewrite({ text: dec.text, loc: `${opts.loc}#a${nAttr++}`, ctx: isMeta ? ctx('metadata', meta) : ctx('attribute', account ? 'User ID' : a.name) });
      if (!edits?.length) continue;
      let list = tagEdits.get(idx);
      if (!list) tagEdits.set(idx, (list = []));
      list.push({ attr: a, dec, edits });
    }
  };

  tokens.forEach((t, idx) => {
    if (t.type === 'text') {
      if (skip > 0) return;
      const dec = decodeHtml(t.raw);
      decoded.set(idx, dec);
      addText(idx, dec.text);
      return;
    }
    if (t.type === 'comment') {
      if (skip === 0) addComment(idx, t.raw);
      return;
    }
    if (t.type !== 'open' && t.type !== 'selfclose' && t.type !== 'close') return;
    const name = t.name!;
    const close = t.type === 'close';
    if (name === 'script' || name === 'style') {
      if (close) skip = Math.max(0, skip - 1);
      else if (!t.raw.endsWith('/>')) skip++;
      return;
    }
    if (name === 'xml' || xml > 0) {
      flush();
      if (name === 'xml' && !t.raw.endsWith('/>')) xml = Math.max(0, xml + (close ? -1 : 1));
      xmlField = name.slice(name.indexOf(':') + 1);
      if (name === 'xml' || close || skip > 0) return;
    }
    if (name === 'br') {
      if (skip === 0) block.addVirtual('\n');
    } else if (BLOCK.has(name)) {
      flush();
      if (name === 'pre') pre = Math.max(0, pre + (close ? -1 : 1));
      blockEl = close ? '' : name;
    }
    if (!close && skip === 0) addAttrs(idx, name, t.raw);
  });
  flush();

  if (textEdits.size === 0 && tagEdits.size === 0) return undefined;
  let out = '';
  tokens.forEach((t, idx) => {
    const te = textEdits.get(idx);
    if (te?.length) {
      te.sort((a, b) => a.start - b.start || a.end - b.end);
      const dec = decoded.get(idx)!;
      if (t.type === 'comment') out += '<!--' + applyDecodedEdits(dec.text, dec, te, (s) => s) + (t.raw.endsWith('-->') ? '-->' : '');
      else out += applyDecodedEdits(t.raw, dec, te, (s) => encodeHtml(s, canEncode));
      return;
    }
    const ae = tagEdits.get(idx);
    if (!ae?.length) return void (out += t.raw);
    let raw = t.raw;
    for (const { attr, dec, edits } of [...ae].sort((a, b) => b.attr.valueStart - a.attr.valueStart)) {
      const rawVal = raw.slice(attr.valueStart, attr.valueEnd);
      let val: string;
      if (attr.quote) val = applyDecodedEdits(rawVal, dec, edits, (s) => encodeHtml(s, canEncode, attr.quote as '"' | "'"));
      else {
        // unquoted: write the whole value quoted
        let text = dec.text;
        for (const e of [...edits].sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
        val = '"' + encodeHtml(text, canEncode, '"') + '"';
      }
      raw = raw.slice(0, attr.valueStart) + val + raw.slice(attr.valueEnd);
    }
    out += raw;
  });
  return out === html ? undefined : out;
}

/** Visible text of an HTML document, blocks separated by blank lines. Used by verify() and tests. */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  rewriteHtml(html, {
    loc: 'x',
    rewrite: (seg) => {
      if (seg.ctx.kind !== 'attribute' && seg.ctx.kind !== 'metadata' && seg.ctx.field !== 'comment') parts.push(seg.text);
      return undefined;
    },
  });
  return parts.join('\n\n');
}

/** Charset label declared by a <meta> tag in the first bytes of an HTML document. */
export function sniffHtmlCharset(head: string): string | undefined {
  const m = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(head.slice(0, 4096));
  return m?.[1];
}

// ---------------------------------------------------------------------------------------------
// HTML handler

const HTML_INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small',
  'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'del', 'ins', 'label', 'wbr', 'big', 'tt', 'strike', 'nobr', 'o:p',
  // Confluence storage format
  'ac:link', 'ac:link-body', 'ac:plain-text-link-body', 'ac:emoticon', 'ac:inline-comment-marker', 'ac:placeholder',
]);

export function isInlineElement(name: string): boolean {
  const n = name.toLowerCase();
  return HTML_INLINE.has(n) || n.startsWith('ri:');
}

function charsetFromHtmlHead(bytes: Uint8Array): TextEncodingName | undefined {
  return encodingFromLabel(sniffHtmlCharset(asciiHead(bytes, 4096)));
}

async function processHtml(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input, charsetFromHtmlHead(input));
  if (/data:image\//i.test(dec.text)) ctx.issue({ level: 'info', code: 'image-not-checked', message: 'Inline images in the HTML were not checked.' });
  const out = rewriteHtml(dec.text, { loc: '', rewrite: withLimits(ctx.rewrite, dec), canEncode: (ch) => representable(ch, dec.encoding) });
  return ctx.mode === 'scan' || out === undefined ? input : encodeString(out, dec.encoding, dec.bom);
}

const HTML_EXTS = new Set(['html', 'htm', 'xhtml', 'shtml']);

export const htmlHandler: FormatHandler = {
  id: 'html',
  accepts: (name, head) => {
    const ext = extOf(name);
    if (HTML_EXTS.has(ext)) return true;
    if (ext !== '' && ext !== 'xls' && ext !== 'doc') return false;
    return /^\s*(?:<!doctype html|<html[\s>]|<table[\s>])/i.test(decodeBytes(head).text);
  },
  process: processHtml,
  verify: async (output): Promise<VerifyResult> => {
    const r = verifyDecodes(output);
    if (!r.ok) return r;
    const text = decodeBytes(output, charsetFromHtmlHead(output)).text;
    return joinTokens(tokenizeHtml(text)) === text ? r : { ok: false, problems: ['HTML does not tokenize'] };
  },
};
