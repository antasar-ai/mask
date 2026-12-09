// HTML bodies of mails: a lenient tokenizer that keeps every untouched byte, block-level grouping of text
// nodes into 'paragraph' segments, and link targets, alt and title texts as 'attribute' segments.

import type { Edit, Rewrite, SegmentContext } from '../../types.ts';
import { TextMap, nodeEdits } from './text-map.ts';

export interface HtmlToken {
  type: 'text' | 'tag' | 'comment' | 'other' | 'raw';
  raw: string;
  /** Lower-case element name for tags. */
  name?: string;
  close?: boolean;
}

const RAW_TEXT = new Set(['script', 'style', 'xmp', 'plaintext']);

export function tokenizeHtml(html: string): HtmlToken[] {
  const out: HtmlToken[] = [];
  let i = 0;
  let textStart = 0;
  const n = html.length;
  const flushText = (to: number) => {
    if (to > textStart) out.push({ type: 'text', raw: html.slice(textStart, to) });
  };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const c = html.charCodeAt(lt + 1);
    const isLetter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (html.startsWith('<!--', lt)) {
      flushText(lt);
      const end = html.indexOf('-->', lt + 4);
      const stop = end < 0 ? n : end + 3;
      out.push({ type: 'comment', raw: html.slice(lt, stop) });
      i = textStart = stop;
    } else if (c === 33 /* ! */ || c === 63 /* ? */) {
      flushText(lt);
      const end = html.indexOf('>', lt + 2);
      const stop = end < 0 ? n : end + 1;
      out.push({ type: 'other', raw: html.slice(lt, stop) });
      i = textStart = stop;
    } else if (isLetter || (c === 47 /* / */ && /[A-Za-z]/.test(html[lt + 2] ?? ''))) {
      flushText(lt);
      const stop = findTagEnd(html, lt + 1);
      const raw = html.slice(lt, stop);
      const close = c === 47;
      const m = /^<\/?([A-Za-z][^\s/>]*)/.exec(raw);
      const name = (m?.[1] ?? '').toLowerCase();
      out.push({ type: 'tag', raw, name, close });
      i = textStart = stop;
      if (!close && RAW_TEXT.has(name) && !raw.endsWith('/>')) {
        const re = new RegExp(`</${name}[\\s>/]`, 'ig');
        re.lastIndex = stop;
        const m2 = re.exec(html);
        const endRaw = m2 ? m2.index : n;
        if (endRaw > stop) out.push({ type: 'raw', raw: html.slice(stop, endRaw) });
        i = textStart = endRaw;
      }
    } else {
      i = lt + 1; // a lone '<' is text
    }
  }
  flushText(n);
  return out;
}

function findTagEnd(html: string, from: number): number {
  let i = from;
  const n = html.length;
  while (i < n) {
    const ch = html[i];
    if (ch === '>') return i + 1;
    if (ch === '=') {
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
    if (ch === '<' && i > from) return i; // broken tag: stop before the next one
    i++;
  }
  return n;
}

// ---- entities -----------------------------------------------------------------------------------------------

const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';

export const HTML_ENTITIES: Record<string, string> = (() => {
  const t: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '‌',
    zwj: '‍', lrm: '‎', rlm: '‏', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’',
    sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', dagger: '†', Dagger: '‡', bull: '•',
    hellip: '…', permil: '‰', prime: '′', Prime: '″', lsaquo: '‹', rsaquo: '›', oline: '‾',
    euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
    OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', fnof: 'ƒ', circ: 'ˆ',
    tilde: '˜', Zcaron: 'Ž', zcaron: 'ž', minus: '−', middot: '·',
  };
  LATIN1.split(' ').forEach((name, i) => (t[name] = String.fromCharCode(160 + i)));
  return t;
})();

const C1_1252: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030,
  0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

const NO_SEMI = new Set(['amp', 'lt', 'gt', 'quot', 'nbsp']);

export interface Decoded {
  text: string;
  /** pos[i] is the raw offset where decoded unit i starts; pos[text.length] is the raw length. */
  pos: number[];
}

/** Decodes HTML character references and keeps the raw offset of every decoded UTF-16 unit. */
export function decodeHtml(raw: string): Decoded {
  if (raw.indexOf('&') < 0) {
    const pos = new Array<number>(raw.length + 1);
    for (let i = 0; i <= raw.length; i++) pos[i] = i;
    return { text: raw, pos };
  }
  let text = '';
  const pos: number[] = [];
  let i = 0;
  const re = /&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,9}|[A-Za-z][A-Za-z0-9]{0,31})(;?)/y;
  while (i < raw.length) {
    if (raw[i] === '&') {
      re.lastIndex = i;
      const m = re.exec(raw);
      if (m) {
        const body = m[1]!;
        let val: string | undefined;
        if (body[0] === '#') {
          let code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
          if (C1_1252[code]) code = C1_1252[code]!;
          if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd;
          val = String.fromCodePoint(code);
        } else if (m[2] || NO_SEMI.has(body)) {
          val = HTML_ENTITIES[body];
        }
        if (val !== undefined) {
          for (let k = 0; k < val.length; k++) {
            text += val[k];
            pos.push(i);
          }
          i += m[0].length;
          continue;
        }
      }
    }
    text += raw[i];
    pos.push(i);
    i++;
  }
  pos.push(raw.length);
  return { text, pos };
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
export function applyDecodedEdits(raw: string, dec: Decoded, edits: readonly Edit[], encode: (s: string) => string): string {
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

// ---- attributes ---------------------------------------------------------------------------------------------

export interface HtmlAttr {
  name: string;
  /** Raw value span inside the tag (without quotes). */
  start: number;
  end: number;
  quote: '"' | "'" | '';
}

export function parseHtmlAttrs(tag: string): HtmlAttr[] {
  const out: HtmlAttr[] = [];
  const m0 = /^<\/?[^\s/>]*/.exec(tag);
  let i = m0 ? m0[0].length : 1;
  const n = tag.length;
  while (i < n) {
    while (i < n && /[\s/]/.test(tag[i]!)) i++;
    if (i >= n || tag[i] === '>') break;
    const ns = i;
    while (i < n && !/[\s=>/]/.test(tag[i]!)) i++;
    const name = tag.slice(ns, i).toLowerCase();
    if (i === ns) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && /\s/.test(tag[j]!)) j++;
    if (tag[j] !== '=') {
      i = j;
      continue;
    }
    j++;
    while (j < n && /\s/.test(tag[j]!)) j++;
    const q = tag[j];
    if (q === '"' || q === "'") {
      let end = tag.indexOf(q, j + 1);
      if (end < 0) end = n - 1;
      out.push({ name, start: j + 1, end, quote: q });
      i = end + 1;
    } else {
      let end = j;
      while (end < n && !/[\s>]/.test(tag[end]!)) end++;
      out.push({ name, start: j, end, quote: '' });
      i = end;
    }
  }
  return out;
}

// ---- segmentation -------------------------------------------------------------------------------------------

const BLOCK = new Set(
  (
    'address article aside blockquote body caption center dd details dialog dir div dl dt fieldset figcaption figure footer ' +
    'form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe legend li main menu nav noscript ol optgroup option ' +
    'p pre section select summary table tbody td textarea tfoot th thead title tr ul xml'
  ).split(' '),
);

const META_TEXT = new Set(['author', 'description', 'keywords', 'copyright', 'owner']);

export interface HtmlRewriteOptions {
  /** Location prefix, e.g. "1.2/html" or "__substg1.0_10130102". */
  loc: string;
  rewrite: Rewrite;
  /** Whether the output charset can hold a character; others are written as numeric references. */
  canEncode?: (ch: string) => boolean;
  record?: string;
}

/**
 * Calls rewrite for the text blocks, link targets and alt/title texts of an HTML document.
 * Returns the rewritten HTML, or undefined when nothing changed.
 */
export function rewriteHtml(html: string, opts: HtmlRewriteOptions): string | undefined {
  const tokens = tokenizeHtml(html);
  const canEncode = opts.canEncode ?? (() => true);
  const decoded = new Map<number, Decoded>();
  const textEdits = new Map<number, Edit[]>(); // token index -> edits in decoded coordinates
  const tagEdits = new Map<number, { attr: HtmlAttr; dec: Decoded; edits: Edit[] }[]>();
  let block = new TextMap();
  let blockKind: SegmentContext['kind'] = 'paragraph';
  let nBlock = 0;
  let nAttr = 0;
  let nComment = 0;
  let pre = 0;
  let inTitle = false;
  let skip = 0; // inside <script>/<style>/<xml> content we do not segment

  const ctxBase = (kind: SegmentContext['kind'], field?: string): SegmentContext => {
    const c: SegmentContext = { kind };
    if (field) c.field = field;
    if (opts.record) c.record = opts.record;
    return c;
  };

  const flush = () => {
    const trimmed = block.trim();
    for (const b of trimmed.text ? [trimmed] : []) {
      const loc = `${opts.loc}#p${nBlock++}`;
      const edits = opts.rewrite({ text: b.text, loc, ctx: ctxBase(blockKind) });
      if (edits && edits.length) {
        for (const [node, list] of nodeEdits(b, edits)) {
          const cur = textEdits.get(node);
          if (cur) for (const e of list) cur.push(e);
          else textEdits.set(node, list);
        }
      }
    }
    block = new TextMap();
    blockKind = inTitle ? 'subject' : 'paragraph';
  };

  tokens.forEach((t, idx) => {
    if (t.type === 'text') {
      if (skip > 0) return;
      const dec = decodeHtml(t.raw);
      decoded.set(idx, dec);
      const s = dec.text;
      let i = 0;
      while (i < s.length) {
        const ch = s[i]!;
        if (pre > 0) {
          if (ch === '\r' && s[i + 1] === '\n') {
            block.addCollapsed(idx, i, i + 2, '\n');
            i += 2;
          } else if (ch === '\r' || ch === '\n') {
            block.addCollapsed(idx, i, i + 1, '\n');
            i++;
          } else {
            block.add(idx, i, ch);
            i++;
          }
          continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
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
      return;
    }
    if (t.type === 'comment') {
      const inner = t.raw.slice(4, t.raw.endsWith('-->') ? -3 : undefined);
      if (skip === 0 && !inner.startsWith('[') && inner.indexOf('<') < 0 && /\p{L}{2}/u.test(inner)) {
        const loc = `${opts.loc}#c${nComment++}`;
        const lead = inner.length - inner.trimStart().length;
        const edits = opts.rewrite({ text: inner.trim(), loc, ctx: ctxBase('text', 'comment') });
        if (edits && edits.length) {
          const dec: Decoded = { text: inner, pos: Array.from({ length: inner.length + 1 }, (_, k) => k) };
          textEdits.set(
            idx,
            edits.map((e) => ({ start: e.start + lead, end: e.end + lead, text: e.text.replace(/--+/g, '-').replace(/>/g, ' ') })),
          );
          decoded.set(idx, dec);
        }
      }
      return;
    }
    if (t.type !== 'tag') return;
    const name = t.name!;
    if (name === 'script' || name === 'style' || name === 'xml') {
      if (t.close) skip = Math.max(0, skip - 1);
      else if (!t.raw.endsWith('/>')) skip++;
      if (name === 'xml') flush();
      return;
    }
    if (name === 'br') {
      if (skip === 0) block.addVirtual('\n');
    } else if (BLOCK.has(name)) {
      flush();
      if (name === 'pre') pre = Math.max(0, pre + (t.close ? -1 : 1));
      if (name === 'title') {
        inTitle = !t.close;
        blockKind = inTitle ? 'subject' : 'paragraph';
      }
    }
    if (t.close || skip > 0) return;
    // attributes with text
    const attrs = parseHtmlAttrs(t.raw);
    let metaName = '';
    if (name === 'meta') {
      const nm = attrs.find((a) => a.name === 'name');
      metaName = nm ? t.raw.slice(nm.start, nm.end).toLowerCase() : '';
    }
    for (const a of attrs) {
      const rawVal = t.raw.slice(a.start, a.end);
      let take = false;
      if (a.name === 'href') take = !/^\s*(#|cid:|javascript:|data:)/i.test(rawVal) && rawVal.trim() !== '';
      else if (a.name === 'src' || a.name === 'background' || a.name === 'action') take = /^\s*(https?:|mailto:|file:|\\\\)/i.test(rawVal);
      else if (a.name === 'alt' || a.name === 'title') take = /\S/.test(rawVal);
      else if (a.name === 'content' && META_TEXT.has(metaName)) take = /\S/.test(rawVal);
      if (!take) continue;
      const dec = decodeHtml(rawVal);
      const loc = `${opts.loc}#a${nAttr++}`;
      const kind = a.name === 'content' ? 'metadata' : 'attribute';
      const edits = opts.rewrite({ text: dec.text, loc, ctx: ctxBase(kind, a.name === 'content' ? metaName : a.name) });
      if (edits && edits.length) {
        let list = tagEdits.get(idx);
        if (!list) tagEdits.set(idx, (list = []));
        list.push({ attr: a, dec, edits });
      }
    }
  });
  flush();

  if (textEdits.size === 0 && tagEdits.size === 0) return undefined;
  let out = '';
  tokens.forEach((t, idx) => {
    const te = textEdits.get(idx);
    if (te && te.length) {
      te.sort((a, b) => a.start - b.start || a.end - b.end);
      const dec = decoded.get(idx)!;
      if (t.type === 'comment') {
        out += '<!--' + applyDecodedEdits(dec.text, dec, te, (s) => s) + (t.raw.endsWith('-->') ? '-->' : '');
      } else {
        out += applyDecodedEdits(t.raw, dec, te, (s) => encodeHtml(s, canEncode));
      }
      return;
    }
    const ae = tagEdits.get(idx);
    if (ae && ae.length) {
      let raw = t.raw;
      for (const { attr, dec, edits } of [...ae].sort((a, b) => b.attr.start - a.attr.start)) {
        const rawVal = raw.slice(attr.start, attr.end);
        let val: string;
        if (attr.quote) {
          val = applyDecodedEdits(rawVal, dec, edits, (s) => encodeHtml(s, canEncode, attr.quote as '"' | "'"));
          raw = raw.slice(0, attr.start) + val + raw.slice(attr.end);
        } else {
          // unquoted: write the whole value quoted
          let text = dec.text;
          const sorted = [...edits].sort((a, b) => b.start - a.start);
          for (const e of sorted) text = text.slice(0, e.start) + e.text + text.slice(e.end);
          val = '"' + encodeHtml(text, canEncode, '"') + '"';
          raw = raw.slice(0, attr.start) + val + raw.slice(attr.end);
        }
      }
      out += raw;
      return;
    }
    out += t.raw;
  });
  return out === html ? undefined : out;
}

/** Visible text of an HTML document, blocks separated by blank lines. Used by verify() and tests. */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  rewriteHtml(html, {
    loc: 'x',
    rewrite: (seg) => {
      if (seg.ctx.kind === 'paragraph' || seg.ctx.kind === 'subject') parts.push(seg.text);
      return undefined;
    },
  });
  return parts.join('\n\n');
}

/** Charset declared by a <meta> tag in the first bytes of an HTML document. */
export function sniffHtmlCharset(head: string): string | undefined {
  const m = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(head.slice(0, 4096));
  return m?.[1];
}
