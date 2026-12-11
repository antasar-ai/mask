// HTML, plus the markup walker shared with generic XML: text runs are grouped per block element,
// so "Max <b>Mustermann</b>" is one segment; edits are spread back onto the text tokens.

import { applyEdits, type FormatHandler, type HandlerContext, type SegmentContext, type VerifyResult } from '../types.ts';
import { decodeBytes, encodeString, extOf } from './encoding.ts';
import type { DecodedText, TextEncodingName } from './encoding.ts';
import { checkSize, editPieces, representable, verifyDecodes, withLimits } from './text.ts';
import type { Piece } from './text.ts';
import type { XmlToken } from './xml.ts';
import { decodeHtmlEntities } from './entities.ts';

// ---------------------------------------------------------------------------------------------
// Shared markup walker

export interface MarkupAttr {
  name: string;
  /** Decoded value. */
  value: string;
  /** Offsets of the raw value inside the tag's raw text (between the quotes, if any). */
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'" | '';
}

export interface GroupInfo {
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

export interface MarkupOptions {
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
  /** Names match case-insensitively (HTML). */
  caseInsensitive: boolean;
  groupCtx(g: GroupInfo): SegmentContext | undefined;
  attrCtx(element: string, attr: MarkupAttr, attrs: MarkupAttr[]): SegmentContext | undefined;
}

interface PieceRef extends Piece {
  token: number;
  cdata: boolean;
  crlf: boolean;
}

/** Walks the tokens and calls rewrite; replaces the raw text of changed tokens in place. Returns whether anything changed. */
export function walkMarkup(tokens: XmlToken[], opts: MarkupOptions, rewrite: HandlerContext['rewrite']): boolean {
  const norm = (n: string) => (opts.caseInsensitive ? n.toLowerCase() : n);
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
  // The inside of a conditional comment is tokenized as markup; as in mail bodies (msg/html-text.ts).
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
      const name = norm(t.name ?? '');
      if (opts.isLineBreak(name)) {
        if (group.length) group.push({ token: ti, text: '\n', editable: false, cdata: false, crlf: false });
      } else if (!opts.isInline(name)) flush();
      if (!skipped()) doAttrs(ti, name);
      if (t.type === 'open') {
        stack.push(name);
        ids.push(ti);
      }
    } else if (t.type === 'close') {
      const name = norm(t.name ?? '');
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

export function finishMarkup(input: Uint8Array, ctx: HandlerContext, dec: DecodedText, tokens: XmlToken[], changed: boolean): Uint8Array {
  if (ctx.mode === 'scan' || !changed) return input;
  const text = joinTokens(tokens);
  if (text === dec.text) return input;
  return encodeString(text, dec.encoding, dec.bom);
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

export function encodeHtmlText(s: string, encoding: TextEncodingName): string {
  const t = s.replace(/[&<> ]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&nbsp;'));
  return refsForUnrepresentable(t, encoding);
}

export function encodeHtmlAttr(s: string, quote: '"' | "'" | '', encoding: TextEncodingName): string {
  const t = encodeHtmlText(s, encoding);
  return quote === "'" ? t.replace(/'/g, '&#39;') : t.replace(/"/g, '&quot;');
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

const META_FIELDS = new Set(['author', 'description', 'keywords', 'copyright', 'publisher', 'creator', 'owner', 'reply-to']);

export function charsetFromHtmlHead(bytes: Uint8Array): TextEncodingName | undefined {
  const head = asciiHead(bytes, 4096);
  const m = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
  return encodingFromLabel(m?.[1]);
}

async function processHtml(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input, charsetFromHtmlHead(input));
  const tokens = tokenizeHtml(dec.text);
  const enc = dec.encoding;
  const changed = walkMarkup(
    tokens,
    {
      decodeText: decodeHtmlEntities,
      encodeText: (s) => encodeHtmlText(s, enc),
      parseAttrs: parseHtmlAttrs,
      encodeAttr: (v, q) => encodeHtmlAttr(v, q, enc),
      isInline: isInlineElement,
      isLineBreak: (n) => n === 'br',
      isSkipped: (n) => n === 'script' || n === 'style' || n === 'noscript' || n === 'template',
      caseInsensitive: true,
      groupCtx: (g) => {
        if (g.element === 'title' && g.path.includes('head')) return { kind: 'subject', field: 'title' };
        // Word's <xml> block: o:Author, o:LastAuthor
        if (g.path.includes('xml')) return { kind: 'metadata', field: g.element.slice(g.element.indexOf(':') + 1) };
        if (g.element === 'td' || g.element === 'th') return { kind: g.element === 'th' ? 'header-cell' : 'cell' };
        return { kind: 'paragraph' };
      },
      attrCtx: (el, at, attrs) => {
        // o:title, v:alt: Office's VML shapes carry a name like title and alt do
        if (at.name === 'href' || at.name === 'title' || at.name === 'alt' || /^[a-z]+:(?:title|alt)$/.test(at.name)) return { kind: 'attribute', field: at.name };
        if (el === 'meta' && at.name === 'content') {
          const name = attrs.find((x) => x.name === 'name' || x.name === 'property')?.value.toLowerCase();
          if (name && (META_FIELDS.has(name) || name.endsWith(':author') || name.endsWith(':title'))) return { kind: 'metadata', field: name };
        }
        return undefined;
      },
    },
    withLimits(ctx.rewrite, dec),
  );
  return finishMarkup(input, ctx, dec, tokens, changed);
}

const HTML_EXTS = new Set(['html', 'htm', 'xhtml', 'shtml']);

export const htmlHandler: FormatHandler = {
  id: 'html',
  accepts: (name, head) => {
    const ext = extOf(name);
    if (HTML_EXTS.has(ext)) return true;
    if (ext !== '') return false;
    return /^\s*(<!doctype html|<html[\s>])/i.test(asciiHead(head, 512).replace(/^﻿|^\xef\xbb\xbf/, ''));
  },
  process: processHtml,
  verify: async (output): Promise<VerifyResult> => {
    const r = verifyDecodes(output);
    if (!r.ok) return r;
    const text = decodeBytes(output, charsetFromHtmlHead(output)).text;
    return joinTokens(tokenizeHtml(text)) === text ? r : { ok: false, problems: ['HTML does not tokenize'] };
  },
};
