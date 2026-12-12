// HTML bodies of mails (tokenizer and entities shared with the HTML handler): block-level grouping of text
// nodes into 'paragraph' segments, and link targets, alt and title texts as 'attribute' segments; every
// untouched byte is kept.

import type { Edit, Rewrite, SegmentContext } from '../../types.ts';
import { decodeHtml, type Decoded } from '../entities.ts';
import { parseHtmlAttrs, tokenizeHtml } from '../html.ts';
import type { MarkupAttr } from '../html.ts';
import { TextMap, nodeEdits } from './text-map.ts';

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
  const tagEdits = new Map<number, { attr: MarkupAttr; dec: Decoded; edits: Edit[] }[]>();
  let block = new TextMap();
  let blockKind: SegmentContext['kind'] = 'paragraph';
  let nBlock = 0;
  let nAttr = 0;
  let nComment = 0;
  let pre = 0;
  let inTitle = false;
  let skip = 0; // inside <script>/<style> content we do not segment
  // Word's <xml> block: each element's text is a property of its own (o:Author, o:LastAuthor)
  let xml = 0;
  let xmlField = '';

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
      const edits = opts.rewrite({ text: b.text, loc, ctx: ctxBase(blockKind, blockKind === 'metadata' ? xmlField : undefined) });
      if (edits && edits.length) {
        for (const [node, list] of nodeEdits(b, edits)) {
          const cur = textEdits.get(node);
          if (cur) for (const e of list) cur.push(e);
          else textEdits.set(node, list);
        }
      }
    }
    block = new TextMap();
    blockKind = xml > 0 ? 'metadata' : inTitle ? 'subject' : 'paragraph';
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
      if (skip === 0 && !inner.startsWith('[') && /\p{L}{2}/u.test(inner)) {
        const loc = `${opts.loc}#c${nComment++}`;
        const lead = inner.length - inner.trimStart().length;
        const edits = opts.rewrite({ text: inner.trim(), loc, ctx: ctxBase('text', 'comment') });
        if (edits && edits.length) {
          const dec: Decoded = { text: inner, pos: Int32Array.from({ length: inner.length + 1 }, (_, k) => k) };
          textEdits.set(
            idx,
            edits.map((e) => ({ start: e.start + lead, end: e.end + lead, text: e.text.replace(/--+/g, '-').replace(/>/g, ' ') })),
          );
          decoded.set(idx, dec);
        }
      }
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
      if (name === 'xml' && !t.raw.endsWith('/>')) xml = Math.max(0, xml + (close ? -1 : 1));
      xmlField = name.slice(name.indexOf(':') + 1);
      flush();
      if (name === 'xml' || close || skip > 0) return;
    }
    if (name === 'br') {
      if (skip === 0) block.addVirtual('\n');
    } else if (BLOCK.has(name)) {
      flush();
      if (name === 'pre') pre = Math.max(0, pre + (close ? -1 : 1));
      if (name === 'title') {
        inTitle = !close;
        blockKind = inTitle ? 'subject' : 'paragraph';
      }
    }
    if (close || skip > 0) return;
    // attributes with text
    const attrs = parseHtmlAttrs(t.raw);
    let metaName = '';
    if (name === 'meta') {
      const nm = attrs.find((a) => a.name === 'name');
      metaName = nm ? t.raw.slice(nm.valueStart, nm.valueEnd).toLowerCase() : '';
    }
    for (const a of attrs) {
      const rawVal = t.raw.slice(a.valueStart, a.valueEnd);
      let take = false;
      if (a.name === 'href') take = !/^\s*(#|cid:|javascript:|data:)/i.test(rawVal) && rawVal.trim() !== '';
      else if (a.name === 'src' || a.name === 'background' || a.name === 'action') take = /^\s*(https?:|mailto:|file:|\\\\)/i.test(rawVal);
      else if (a.name === 'alt' || a.name === 'title' || /^[a-z]+:(?:title|alt)$/.test(a.name)) take = /\S/.test(rawVal);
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
      for (const { attr, dec, edits } of [...ae].sort((a, b) => b.attr.valueStart - a.attr.valueStart)) {
        const rawVal = raw.slice(attr.valueStart, attr.valueEnd);
        let val: string;
        if (attr.quote) {
          val = applyDecodedEdits(rawVal, dec, edits, (s) => encodeHtml(s, canEncode, attr.quote as '"' | "'"));
          raw = raw.slice(0, attr.valueStart) + val + raw.slice(attr.valueEnd);
        } else {
          // unquoted: write the whole value quoted
          let text = dec.text;
          const sorted = [...edits].sort((a, b) => b.start - a.start);
          for (const e of sorted) text = text.slice(0, e.start) + e.text + text.slice(e.end);
          val = '"' + encodeHtml(text, canEncode, '"') + '"';
          raw = raw.slice(0, attr.valueStart) + val + raw.slice(attr.valueEnd);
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
