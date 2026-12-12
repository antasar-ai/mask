// RTF bodies (after LZFu decompression): text runs with \'xx escapes in the document or font code page,
// \uN with \ucN fallback skipping, document info (\author, \operator, ...), field instructions (HYPERLINK) and
// encapsulated HTML (\fromhtml1 with \*\htmltag groups). Edits replace only text atoms, never control words or
// braces, so the group structure is untouched.

import type { Edit, Rewrite, SegmentContext } from '../../types.ts';
import { codePageToCharset, encodeCharByte } from './charset.ts';
import { parseHtmlAttrs } from '../html.ts';
import { TextMap, nodeEdits } from '../text-map.ts';

type Dest = 'body' | 'skip' | 'meta' | 'fldinst' | 'htmltag' | 'text' | 'author' | 'info';

interface State {
  dest: Dest;
  destName: string;
  /** Group depth that owns the destination's segment. */
  owner: number;
  uc: number;
  font: number;
  htmlrtf: boolean;
}

interface Atom {
  start: number;
  end: number;
  text: string;
  /** Literal runs map 1:1 to raw chars; escapes and control symbols are one unit. */
  literal: boolean;
  afterCtrl: boolean;
  uc: number;
  charset: string;
}

const SKIP = new Set(
  (
    'fonttbl colortbl stylesheet listtable listoverridetable rsidtbl generator xmlnstbl mmathPr themedata colorschememapping ' +
    'datastore latentstyles pict objdata blipuid panose falt bkmkstart bkmkend pgdsctbl filetbl listpicture fontemb fontfile ' +
    'private wgrffmtfilter defchp defpap shppict nonshppict sn passwordhash ftnsep ftnsepc aftnsep aftnsepc ' +
    'atrfstart atrfend objclass result macrosig fchars lchars pnseclvl pntxta pntxtb listname'
  ).split(' '),
);
const META = new Set('title subject author manager company operator category keywords comment doccomm hlinkbase'.split(' '));
const AUTHOR = new Set(['revtbl', 'protusertbl', 'atnauthor', 'atnid']);
const BODY_DEST = new Set(
  'fldrslt header headerl headerr headerf footer footerl footerr footerf footnote annotation txe shptxt field upr ud'.split(' '),
);
const SPECIAL: Record<string, string> = {
  emdash: '—', endash: '–', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”',
  bullet: '•', emspace: ' ', enspace: ' ', qmspace: ' ', zwj: '‍', zwnj: '‌',
};
const FCHARSET_CP: Record<number, number> = {
  77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257,
  204: 1251, 222: 874, 238: 1250, 254: 437,
};
const DBCS = new Set(['shift_jis', 'gbk', 'big5', 'euc-kr']);

const byteTables = new Map<string, string>();
function decodeByte(b: number, charset: string): string {
  let t = byteTables.get(charset);
  if (t === undefined) {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    try {
      t = DBCS.has(charset) ? '' : new TextDecoder(charset).decode(all);
    } catch {
      t = new TextDecoder('windows-1252').decode(all);
    }
    if (t.length !== 256) t = new TextDecoder('windows-1252').decode(all);
    byteTables.set(charset, t);
  }
  if (!t) return new TextDecoder(charset).decode(new Uint8Array([b]));
  return t[b]!;
}

function isLead(b: number, charset: string): boolean {
  if (charset === 'shift_jis') return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
  return DBCS.has(charset) && b >= 0x81 && b <= 0xfe;
}

export interface RtfScan {
  /** Charset of \ansicpg (default windows-1252). */
  charset: string;
  fromHtml: boolean;
  fromText: boolean;
}

interface Stream {
  map: TextMap;
  kind: SegmentContext['kind'];
  field?: string;
  /** htmltag fragments are handled as markup. */
  html?: boolean;
}

/** Walks an RTF document and returns its atoms and the text streams that become segments. */
function walk(rtf: string): { atoms: Atom[]; streams: Stream[]; info: RtfScan } {
  const atoms: Atom[] = [];
  const streams: Stream[] = [];
  const fontCharset = new Map<number, string>();
  let ansiCharset = 'windows-1252';
  let deff = 0;
  let fromHtml = false;
  let fromText = false;
  const body: Stream = { map: new TextMap(), kind: 'paragraph' };
  streams.push(body);
  let st: State = { dest: 'body', destName: '', owner: 0, uc: 1, font: 0, htmlrtf: false };
  const stack: State[] = [];
  const open = new Map<number, Stream>(); // owner depth -> stream of a destination group
  let depth = 0;
  let groupStart = false; // the next control word is the first in its group
  let star = false;
  let afterCtrl = false; // previous token was a control word without delimiter
  let skipFallback = 0;
  let uAtom: Atom | null = null;
  let fonttblFont = -1;
  const n = rtf.length;
  let i = 0;

  const streamFor = (): Stream | null => {
    switch (st.dest) {
      case 'body':
        return body;
      case 'skip':
      case 'info':
        return null;
      default:
        return open.get(st.owner) ?? null;
    }
  };
  const charsetNow = () => fontCharset.get(st.font) ?? ansiCharset;
  const virtual = (ch: string) => {
    const s = streamFor();
    if (s) s.map.addVirtual(ch);
  };
  const pushAtom = (a: Atom) => {
    const s = streamFor();
    if (!s) return;
    atoms.push(a);
    const idx = atoms.length - 1;
    if (a.literal) s.map.add(idx, 0, a.text);
    else if (a.text.length === 1) s.map.addCollapsed(idx, 0, 1, a.text);
    else for (let k = 0; k < a.text.length; k++) s.map.addCollapsed(idx, k === 0 ? 0 : 1, 1, a.text[k]!);
  };
  const setDest = (dest: Dest, name: string, kind?: SegmentContext['kind'], field?: string) => {
    st.dest = dest;
    st.destName = name;
    st.owner = depth;
    if (kind) {
      const s: Stream = { map: new TextMap(), kind };
      if (field) s.field = field;
      if (dest === 'htmltag') s.html = true;
      open.set(depth, s);
      streams.push(s);
    }
  };

  while (i < n) {
    const c = rtf[i]!;
    if (c === '{') {
      stack.push({ ...st });
      depth++;
      groupStart = true;
      star = false;
      afterCtrl = false;
      skipFallback = 0;
      i++;
      continue;
    }
    if (c === '}') {
      const closing = open.get(depth);
      if (closing?.html && st.owner === depth && fromHtml) {
        const m = /^\s*<(\/?)([A-Za-z][A-Za-z0-9]*)/.exec(closing.map.text);
        if (m && /^(p|div|tr|li|h[1-6]|table|blockquote|ul|ol|dl|dt|dd|pre|hr|title|address|center)$/i.test(m[2]!)) body.map.addVirtual('\n\n');
        else if (m && /^br$/i.test(m[2]!)) body.map.addVirtual('\n');
        else if (m && /^(td|th)$/i.test(m[2]!)) body.map.addVirtual('\t');
      }
      open.delete(depth);
      const prev = stack.pop();
      if (prev) st = prev;
      depth = Math.max(0, depth - 1);
      groupStart = false;
      afterCtrl = false;
      skipFallback = 0;
      i++;
      continue;
    }
    if (c === '\r' || c === '\n') {
      i++;
      continue;
    }
    if (c === '\\') {
      const d = rtf[i + 1] ?? '';
      if (/[A-Za-z]/.test(d)) {
        let j = i + 1;
        while (j < n && j - i <= 32 && /[A-Za-z]/.test(rtf[j]!)) j++;
        const word = rtf.slice(i + 1, j);
        let param: number | undefined;
        const ps = j;
        if (rtf[j] === '-' && /[0-9]/.test(rtf[j + 1] ?? '')) j++;
        while (j < n && /[0-9]/.test(rtf[j]!)) j++;
        if (j > ps) param = parseInt(rtf.slice(ps, j), 10);
        const delim = rtf[j] === ' ';
        const end = delim ? j + 1 : j;
        const first = groupStart;
        groupStart = false;
        const starred = star;
        star = false;
        if (word === 'bin' && param !== undefined) {
          i = end + Math.max(0, param);
          afterCtrl = false;
          continue;
        }
        if (skipFallback > 0 && word !== 'u') {
          // a control word inside the fallback ends the skip; the fallback stays part of the \u atom
          skipFallback = 0;
        }
        // destinations
        if (first || starred) {
          if (st.dest === 'info' && META.has(word)) setDest('meta', word, 'metadata', word);
          else if (SKIP.has(word)) setDest('skip', word);
          else if (word === 'info') setDest('info', word);
          else if (META.has(word) && st.dest !== 'body') setDest('meta', word, 'metadata', word);
          else if (word === 'fldinst') setDest('fldinst', word, 'attribute', 'fldinst');
          else if (word === 'htmltag' || word === 'mhtmltag') setDest('htmltag', word, 'attribute', 'htmltag');
          else if (AUTHOR.has(word)) setDest('author', word, 'author', word);
          else if (BODY_DEST.has(word)) {
            // text of these groups belongs to the surrounding stream
          } else if (starred && st.dest !== 'skip') setDest('text', word, 'text', word);
        }
        if (st.dest === 'skip' && st.destName === 'fonttbl') {
          if (word === 'f' && param !== undefined) fonttblFont = param;
          else if (word === 'fcharset' && param !== undefined && fonttblFont >= 0) {
            const cp = param === 0 || param === 1 || param === 2 ? undefined : FCHARSET_CP[param];
            const cs = codePageToCharset(cp);
            if (cs) fontCharset.set(fonttblFont, cs);
          } else if (word === 'cpg' && param !== undefined && fonttblFont >= 0) {
            const cs = codePageToCharset(param);
            if (cs) fontCharset.set(fonttblFont, cs);
          }
        }
        switch (word) {
          case 'ansicpg':
            if (param !== undefined) ansiCharset = codePageToCharset(param) ?? ansiCharset;
            break;
          case 'deff':
            if (param !== undefined) deff = param;
            break;
          case 'f':
            if (param !== undefined && st.dest !== 'skip') st.font = param;
            break;
          case 'plain':
            st.font = deff;
            break;
          case 'uc':
            if (param !== undefined) st.uc = Math.max(0, param);
            break;
          case 'fromhtml':
            fromHtml = true;
            break;
          case 'fromtext':
            fromText = true;
            break;
          case 'htmlrtf':
            st.htmlrtf = param !== 0;
            break;
          case 'par':
          case 'line':
          case 'row':
          case 'sect':
          case 'page':
            if (fromHtml && st.dest === 'body') {
              if (!st.htmlrtf) virtual(' '); // a line break of the HTML source; structure comes from the tags
            }
            else virtual(word === 'sect' || word === 'page' ? '\n\n' : '\n');
            break;
          case 'tab':
          case 'cell':
            virtual('\t');
            break;
          case 'u': {
            if (param !== undefined) {
              const code = param < 0 ? param + 65536 : param;
              const a: Atom = { start: i, end, text: String.fromCharCode(code), literal: false, afterCtrl, uc: st.uc, charset: charsetNow() };
              pushAtom(a);
              uAtom = a;
              skipFallback = st.uc;
              afterCtrl = !delim && skipFallback === 0;
              i = end;
              continue;
            }
            break;
          }
          default:
            if (SPECIAL[word] !== undefined) {
              pushAtom({ start: i, end, text: SPECIAL[word]!, literal: false, afterCtrl, uc: st.uc, charset: charsetNow() });
              afterCtrl = !delim;
              i = end;
              continue;
            }
        }
        afterCtrl = !delim;
        i = end;
        continue;
      }
      // control symbols
      if (d === "'") {
        const hex = rtf.slice(i + 2, i + 4);
        const b = parseInt(hex, 16);
        let end = i + 4;
        if (Number.isNaN(b)) {
          i = Math.min(n, i + 2);
          continue;
        }
        if (skipFallback > 0 && uAtom) {
          skipFallback--;
          uAtom.end = end;
          afterCtrl = false;
          i = end;
          continue;
        }
        const cs = charsetNow();
        let text: string;
        if (isLead(b, cs) && rtf[end] === '\\' && rtf[end + 1] === "'") {
          const b2 = parseInt(rtf.slice(end + 2, end + 4), 16);
          text = new TextDecoder(cs).decode(new Uint8Array([b, Number.isNaN(b2) ? 0x3f : b2]));
          end += 4;
        } else if (isLead(b, cs) && end < n && rtf.charCodeAt(end) >= 0x20 && rtf.charCodeAt(end) < 0x7f && !'\\{}'.includes(rtf[end]!)) {
          // the trail byte is often written as a plain character: \'83e
          text = new TextDecoder(cs).decode(new Uint8Array([b, rtf.charCodeAt(end)]));
          end += 1;
        } else text = decodeByte(b, cs);
        groupStart = false;
        pushAtom({ start: i, end, text, literal: false, afterCtrl, uc: st.uc, charset: cs });
        afterCtrl = false;
        i = end;
        continue;
      }
      if (d === '*') {
        star = true;
        i += 2;
        continue;
      }
      if (d === '\\' || d === '{' || d === '}') {
        groupStart = false;
        if (skipFallback > 0 && uAtom) {
          skipFallback--;
          uAtom.end = i + 2;
          i += 2;
          continue;
        }
        pushAtom({ start: i, end: i + 2, text: d, literal: false, afterCtrl, uc: st.uc, charset: charsetNow() });
        afterCtrl = false;
        i += 2;
        continue;
      }
      if (d === '~') {
        groupStart = false;
        pushAtom({ start: i, end: i + 2, text: ' ', literal: false, afterCtrl, uc: st.uc, charset: charsetNow() });
        afterCtrl = false;
        i += 2;
        continue;
      }
      if (d === '_') {
        groupStart = false;
        pushAtom({ start: i, end: i + 2, text: '-', literal: false, afterCtrl, uc: st.uc, charset: charsetNow() });
        afterCtrl = false;
        i += 2;
        continue;
      }
      if (d === '\r' || d === '\n') {
        virtual('\n');
        afterCtrl = false;
        i += 2;
        continue;
      }
      // \- (optional hyphen), \| \: and others: no text
      afterCtrl = false;
      i += 2;
      continue;
    }
    // literal text run
    groupStart = false;
    if (skipFallback > 0 && uAtom) {
      skipFallback--;
      uAtom.end = i + 1;
      afterCtrl = false;
      i++;
      continue;
    }
    let j = i;
    while (j < n && rtf[j] !== '\\' && rtf[j] !== '{' && rtf[j] !== '}' && rtf[j] !== '\r' && rtf[j] !== '\n') j++;
    const raw = rtf.slice(i, j);
    const cs = charsetNow();
    let text = '';
    for (let k = 0; k < raw.length; k++) {
      const code = raw.charCodeAt(k);
      text += code < 0x80 ? raw[k] : decodeByte(code, cs);
    }
    pushAtom({ start: i, end: j, text, literal: true, afterCtrl, uc: st.uc, charset: cs });
    afterCtrl = false;
    i = j;
  }
  return { atoms, streams, info: { charset: ansiCharset, fromHtml, fromText } };
}

/** Encodes replacement text as RTF in the context of an atom. */
function encodeRtf(text: string, a: Atom): string {
  let out = '';
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    const code = ch.charCodeAt(0);
    if (ch === '\\' || ch === '{' || ch === '}') out += '\\' + ch;
    else if (ch === '\n') out += '\\line ';
    else if (ch === '\t') out += '\\tab ';
    else if (code >= 0x20 && code < 0x80) out += ch;
    else if (code < 0x20) continue;
    else {
      const b = encodeCharByte(code, a.charset);
      if (b !== undefined && !DBCS.has(a.charset)) out += "\\'" + b.toString(16).padStart(2, '0');
      else {
        const signed = code > 32767 ? code - 65536 : code;
        out += `\\u${signed}` + (a.uc > 0 ? '?'.repeat(a.uc) : ' ');
      }
    }
  }
  return out;
}

export interface RtfRewriteOptions {
  loc: string;
  rewrite: Rewrite;
  record?: string;
}

/** Calls rewrite for the visible text, document info and link targets of an RTF document. Returns the new RTF or undefined. */
export function rewriteRtf(rtf: string, opts: RtfRewriteOptions): string | undefined {
  const { atoms, streams } = walk(rtf);
  const perAtom = new Map<number, Edit[]>();
  let nPara = 0;
  let nOther = 0;
  const collect = (map: TextMap, edits: Edit[] | undefined) => {
    if (!edits?.length) return;
    for (const [node, list] of nodeEdits(map, edits)) {
      const cur = perAtom.get(node);
      if (cur) for (const e of list) cur.push(e);
      else perAtom.set(node, list);
    }
  };
  const ctxOf = (kind: SegmentContext['kind'], field?: string): SegmentContext => {
    const c: SegmentContext = { kind };
    if (field) c.field = field;
    if (opts.record) c.record = opts.record;
    return c;
  };
  for (const s of streams) {
    if (s.html) {
      // markup: link targets and alt/title texts; a group without a tag holds text that is shown
      const lead = s.map.text.indexOf('<');
      if (lead < 0 || /\S/.test(s.map.text.slice(0, lead))) {
        const t = s.map.trim();
        if (/\p{L}{2}/u.test(t.text)) {
          const edits = opts.rewrite({ text: t.text, loc: `${opts.loc}#h${nOther++}`, ctx: ctxOf('text', 'htmltag') });
          if (edits?.length) collect(t, edits.map((e) => ({ ...e, text: e.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') })));
        }
        continue;
      }
      const tagMap = s.map.slice(lead, s.map.length);
      const frag = tagMap.text;
      for (const a of parseHtmlAttrs(frag)) {
        const val = frag.slice(a.valueStart, a.valueEnd);
        const take =
          (a.name === 'href' && !/^\s*(#|cid:|javascript:|data:)/i.test(val) && /\S/.test(val)) ||
          ((a.name === 'src' || a.name === 'background') && /^\s*(https?:|mailto:|file:)/i.test(val)) ||
          ((a.name === 'alt' || a.name === 'title') && /\S/.test(val));
        if (!take) continue;
        const sub = tagMap.slice(a.valueStart, a.valueEnd);
        const edits = opts.rewrite({ text: sub.text, loc: `${opts.loc}#a${nOther++}`, ctx: ctxOf('attribute', a.name) });
        if (edits?.length) {
          const esc = edits.map((e) => ({ ...e, text: e.text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }));
          collect(sub, esc);
        }
      }
      continue;
    }
    if (s.kind === 'paragraph') {
      for (const b of s.map.splitBlocks()) {
        collect(b, opts.rewrite({ text: b.text, loc: `${opts.loc}#p${nPara++}`, ctx: ctxOf('paragraph') }));
      }
      continue;
    }
    let t = s.map.trim();
    if (!/\S/.test(t.text)) continue;
    let field = s.field;
    if (s.field === 'fldinst') {
      // HYPERLINK "target": only the target is a link address
      const m = /^HYPERLINK\s+(?:\\l\s+)?"([^"]*)"/i.exec(t.text);
      // \o "tooltip" after the target: shown when the pointer rests on the link (the switch is a control word here)
      if (m) {
        for (const tip of t.text.slice(m[0].length).matchAll(/"([^"]+)"/g)) {
          const from = m[0].length + tip.index + 1;
          const sub = t.slice(from, from + tip[1]!.length);
          collect(sub, opts.rewrite({ text: sub.text, loc: `${opts.loc}#tip${nOther++}`, ctx: ctxOf('attribute', 'title') }));
        }
      }
      if (m) {
        const from = m[0].length - m[1]!.length - 1;
        t = t.slice(from, from + m[1]!.length);
        field = 'href';
        if (!t.text) continue;
      }
    }
    if (s.kind === 'text' && !/\p{L}{2}/u.test(t.text)) continue; // hex data in unknown destinations
    collect(t, opts.rewrite({ text: t.text, loc: `${opts.loc}#${s.field ?? s.kind}${nOther++}`, ctx: ctxOf(s.kind, field) }));
  }
  if (perAtom.size === 0) return undefined;
  // raw replacements, sorted by position
  const reps: { start: number; end: number; text: string }[] = [];
  for (const [idx, list] of perAtom) {
    const a = atoms[idx]!;
    list.sort((x, y) => x.start - y.start || x.end - y.end);
    for (const e of list) {
      let s: number;
      let en: number;
      if (a.literal) {
        s = a.start + e.start;
        en = a.start + e.end;
      } else {
        s = e.start === 0 ? a.start : a.end;
        en = e.end === 0 ? a.start : a.end;
      }
      let text = encodeRtf(e.text, a);
      if (s === a.start && a.afterCtrl) text = ' ' + text;
      reps.push({ start: s, end: en, text });
    }
  }
  reps.sort((x, y) => x.start - y.start || x.end - y.end);
  let out = '';
  let at = 0;
  for (const r of reps) {
    if (r.start < at) continue;
    out += rtf.slice(at, r.start) + r.text;
    at = r.end;
  }
  out += rtf.slice(at);
  return out === rtf ? undefined : out;
}

/** Visible text (body stream) and document flags. Used by verify() and tests. */
export function rtfText(rtf: string): { text: string; info: RtfScan } {
  const { streams, info } = walk(rtf);
  return { text: streams[0]!.map.splitBlocks().map((b) => b.text).join('\n\n'), info };
}

/** Basic RTF well-formedness: starts with {\rtf and braces balance. */
export function checkRtf(rtf: string): string | undefined {
  if (!/^\{\\rtf/.test(rtf)) return 'RTF does not start with {\\rtf';
  let depth = 0;
  for (let i = 0; i < rtf.length; i++) {
    const c = rtf[i];
    if (c === '\\') {
      if (rtf.startsWith('\\bin', i)) {
        const m = /^\\bin(-?\d+) ?/.exec(rtf.slice(i, i + 20));
        if (m) {
          i += m[0].length + Math.max(0, Number(m[1])) - 1;
          continue;
        }
      }
      i++;
    } else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0 && /\S/.test(rtf.slice(i + 1).replace(/\0/g, ''))) return 'text after the closing brace';
      if (depth < 0) return 'unbalanced braces';
    }
  }
  return depth === 0 ? undefined : 'unbalanced braces';
}
