// HTML, plus the markup walker shared with generic XML: text runs are grouped per block element,
// so "Max <b>Mustermann</b>" is one segment; edits are spread back onto the text tokens.

import type { FormatHandler, HandlerContext, SegmentContext, VerifyResult } from '../types.ts';
import { decodeBytes, encodeString, extOf } from './encoding.ts';
import type { DecodedText, TextEncodingName } from './encoding.ts';
import { checkSize, distributeEdits, representable, verifyDecodes, withLimits } from './text.ts';
import type { Piece } from './text.ts';
import type { XmlToken } from './xml.ts';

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
  const skipped = () => stack.some((n) => opts.isSkipped(n));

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
    const out = distributeEdits(pieces, edits);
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
      const out = distributeEdits([{ text, editable: true }], edits)[0]!;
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
// HTML tokenizer

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'noscript']);

function findTagEnd(s: string, from: number): number {
  let quote = '';
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if ((c === '"' || c === "'") && /[=\s]/.test(s[i - 1] ?? '')) quote = c;
    else if (c === '>') return i;
  }
  return s.length - 1;
}

/** Byte-preserving HTML tokenizer: joining the raw texts gives the input back. */
export function tokenizeHtml(src: string): XmlToken[] {
  const out: XmlToken[] = [];
  const n = src.length;
  let i = 0;
  let textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart) out.push({ type: 'text', raw: src.slice(textStart, end) });
  };
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    const c = src[lt + 1] ?? '';
    if (src.startsWith('<!--', lt)) {
      pushText(lt);
      const e = src.indexOf('-->', lt + 4);
      const end = e < 0 ? n : e + 3;
      out.push({ type: 'comment', raw: src.slice(lt, end) });
      i = textStart = end;
    } else if (c === '!' || c === '?') {
      pushText(lt);
      const e = src.indexOf('>', lt);
      const end = e < 0 ? n : e + 1;
      out.push({ type: src.startsWith('<![CDATA[', lt) ? 'cdata' : c === '?' ? 'pi' : 'doctype', raw: src.slice(lt, end) });
      i = textStart = end;
    } else if (c === '/' && /[A-Za-z]/.test(src[lt + 2] ?? '')) {
      pushText(lt);
      const e = findTagEnd(src, lt + 2);
      const raw = src.slice(lt, e + 1);
      out.push({ type: 'close', raw, name: /^<\/([^\s/>]+)/.exec(raw)![1]!.toLowerCase() });
      i = textStart = e + 1;
    } else if (/[A-Za-z]/.test(c)) {
      pushText(lt);
      const e = findTagEnd(src, lt + 1);
      const raw = src.slice(lt, e + 1);
      const name = /^<([^\s/>]+)/.exec(raw)![1]!.toLowerCase();
      const self = VOID.has(name) || raw.endsWith('/>');
      out.push({ type: self ? 'selfclose' : 'open', raw, name });
      i = textStart = e + 1;
      if (!self && RAW_TEXT.has(name)) {
        const re = new RegExp(`</${name}[\\s>/]`, 'ig');
        re.lastIndex = i;
        const m = re.exec(src);
        const end = m ? m.index : n;
        if (end > i) out.push({ type: 'text', raw: src.slice(i, end) });
        i = textStart = end;
      }
    } else {
      i = lt + 1; // a bare '<' is text
    }
  }
  pushText(n);
  return out;
}

export function parseHtmlAttrs(rawTag: string): MarkupAttr[] {
  const attrs: MarkupAttr[] = [];
  const m0 = /^<\/?[^\s/>]+/.exec(rawTag);
  let i = m0 ? m0[0].length : 1;
  const n = rawTag.length - 1; // before '>'
  while (i < n) {
    while (i < n && /[\s/]/.test(rawTag[i]!)) i++;
    const ns = i;
    while (i < n && !/[\s=/>]/.test(rawTag[i]!)) i++;
    if (i === ns) break;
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
      const e = rawTag.indexOf(q, j + 1);
      const end = e < 0 ? n : e;
      attrs.push({ name, value: decodeHtmlEntities(rawTag.slice(j + 1, end)), valueStart: j + 1, valueEnd: end, quote: q });
      i = end + 1;
    } else {
      let e = j;
      while (e < n && !/[\s>]/.test(rawTag[e]!)) e++;
      attrs.push({ name, value: decodeHtmlEntities(rawTag.slice(j, e)), valueStart: j, valueEnd: e, quote: '' });
      i = e;
    }
  }
  return attrs;
}

// ---------------------------------------------------------------------------------------------
// HTML entities

export const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', euml: 'ë', iuml: 'ï', Euml: 'Ë', Iuml: 'Ï', yuml: 'ÿ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', yacute: 'ý',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Yacute: 'Ý',
  agrave: 'à', egrave: 'è', igrave: 'ì', ograve: 'ò', ugrave: 'ù', Agrave: 'À', Egrave: 'È', Igrave: 'Ì', Ograve: 'Ò', Ugrave: 'Ù',
  acirc: 'â', ecirc: 'ê', icirc: 'î', ocirc: 'ô', ucirc: 'û', Acirc: 'Â', Ecirc: 'Ê', Icirc: 'Î', Ocirc: 'Ô', Ucirc: 'Û',
  atilde: 'ã', otilde: 'õ', ntilde: 'ñ', Atilde: 'Ã', Otilde: 'Õ', Ntilde: 'Ñ',
  aring: 'å', Aring: 'Å', aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø', ccedil: 'ç', Ccedil: 'Ç', eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ',
  scaron: 'š', Scaron: 'Š', zcaron: 'ž', Zcaron: 'Ž', oelig: 'œ', OElig: 'Œ',
  euro: '€', cent: '¢', pound: '£', yen: '¥', curren: '¤', copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', micro: 'µ',
  para: '¶', sect: '§', middot: '·', bull: '•', hellip: '…', ndash: '–', mdash: '—', shy: '­', times: '×', divide: '÷',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›',
  iexcl: '¡', iquest: '¿', ordf: 'ª', ordm: 'º', sup1: '¹', sup2: '²', sup3: '³', frac12: '½', frac14: '¼', frac34: '¾',
  brvbar: '¦', not: '¬', macr: '¯', acute: '´', cedil: '¸', uml: '¨', ensp: ' ', emsp: ' ', thinsp: ' ',
  zwnj: '‌', zwj: '‍', lrm: '‎', rlm: '‏', dagger: '†', Dagger: '‡', permil: '‰', prime: '′', Prime: '″',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', check: '✓', hyphen: '‐', minus: '−',
};

export function decodeHtmlEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return HTML_ENTITIES[e] ?? m;
  });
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
        if (g.element === 'td' || g.element === 'th') return { kind: g.element === 'th' ? 'header-cell' : 'cell' };
        return { kind: 'paragraph' };
      },
      attrCtx: (el, at, attrs) => {
        if (at.name === 'href' || at.name === 'title' || at.name === 'alt') return { kind: 'attribute', field: at.name };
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
