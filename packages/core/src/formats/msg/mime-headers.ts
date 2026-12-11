// RFC 5322 header fields with RFC 2047 encoded words and RFC 2231 parameters. Shared by .eml and by the
// transport headers of .msg (PR_TRANSPORT_MESSAGE_HEADERS). Untouched fields keep their exact bytes and folding.

import type { Rewrite, SegmentContext } from '../../types.ts';
import { applyEdits } from '../../types.ts';
import { binaryToBytes, bytesToBinary, decodeBase64, decodeCharset, encodeBase64, isValidUtf8 } from './charset.ts';

export interface HeaderField {
  /** Field name as written; '' for a line that is not a field (an mbox "From " line or junk). */
  name: string;
  /** The whole field including "Name:" and folded continuation lines, without the final line break. */
  raw: string;
}

export interface HeaderBlock {
  fields: HeaderField[];
  eol: string;
}

/** Splits a header block (text before the blank line, without it) into fields. */
export function splitHeaders(block: string, eol?: string): HeaderBlock {
  const le = eol ?? (/\r\n/.test(block) ? '\r\n' : '\n');
  const lines = block.split(/\r\n|\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const fields: HeaderField[] = [];
  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && fields.length) {
      fields[fields.length - 1]!.raw += le + line;
      continue;
    }
    const colon = line.indexOf(':');
    const name = colon > 0 && /^[\x21-\x39\x3b-\x7e]+$/.test(line.slice(0, colon).trimEnd()) ? line.slice(0, colon).trimEnd() : '';
    fields.push({ name, raw: line });
  }
  return { fields, eol: le };
}

export function joinHeaders(fields: readonly HeaderField[], eol: string): string {
  return fields.map((f) => f.raw + eol).join('');
}

export function headerValue(f: HeaderField): string {
  const colon = f.raw.indexOf(':');
  return colon < 0 ? f.raw : f.raw.slice(colon + 1);
}

export function unfold(s: string): string {
  return s.replace(/\r?\n(?=[ \t])/g, '');
}

// ---- RFC 2047 -----------------------------------------------------------------------------------------------

// encoded text may hold spaces where a mailer did not encode them; mail programs read it so too
const EW = /=\?([^?\s]+)\?([QqBb])\?([^?\r\n]*?)\?=/g;

function qDecode(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '_') out.push(0x20);
    else if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      out.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(c.charCodeAt(0) & 0xff);
  }
  return new Uint8Array(out);
}

export interface EncodedWordInfo {
  charset: string;
  encoding: 'Q' | 'B';
}

/**
 * Decodes encoded words in already unfolded text. Whitespace between adjacent encoded words is dropped,
 * and adjacent words in the same charset are joined as bytes first (so split UTF-8 sequences survive).
 */
export function decodeEncodedWords(s: string, info?: { first?: EncodedWordInfo }): string {
  if (s.indexOf('=?') < 0) return s;
  let out = '';
  let at = 0;
  let pend: { charset: string; bytes: Uint8Array[] } | null = null;
  const flush = () => {
    if (!pend) return;
    let n = 0;
    for (const b of pend.bytes) n += b.length;
    const all = new Uint8Array(n);
    let k = 0;
    for (const b of pend.bytes) {
      all.set(b, k);
      k += b.length;
    }
    out += decodeCharset(all, pend.charset);
    pend = null;
  };
  for (const m of s.matchAll(EW)) {
    const between = s.slice(at, m.index);
    const adjacent = pend !== null && /^[ \t\r\n]*$/.test(between);
    if (!adjacent) {
      flush();
      out += between;
    }
    const charset = m[1]!.split('*')[0]!.toLowerCase();
    const enc = m[2]!.toUpperCase() as 'Q' | 'B';
    if (info && !info.first) info.first = { charset, encoding: enc };
    const bytes = enc === 'B' ? decodeBase64(m[3]!) : qDecode(m[3]!);
    if (pend && pend.charset === charset) pend.bytes.push(bytes);
    else {
      flush();
      pend = { charset, bytes: [bytes] };
    }
    at = m.index + m[0].length;
  }
  flush();
  return out + s.slice(at);
}

const Q_PHRASE_SAFE = /[A-Za-z0-9!*+\-/]/;
const Q_TEXT_SAFE = /[\x21-\x3c\x3e\x40-\x5e\x60-\x7e]/; // printable except = ? _

/** Encodes text as one or more encoded words, each at most 75 chars, joined by a space. */
export function encodeWords(text: string, encoding: 'Q' | 'B' = 'Q', phrase = false): string {
  const charset = 'utf-8';
  const prefix = `=?${charset}?${encoding}?`;
  const max = 75 - prefix.length - 2;
  const words: string[] = [];
  let cur = '';
  let curBytes: number[] = [];
  const safe = phrase ? Q_PHRASE_SAFE : Q_TEXT_SAFE;
  const encChar = (ch: string): string => {
    const bytes = new TextEncoder().encode(ch);
    if (encoding === 'B') return bytesToBinary(bytes);
    if (ch === ' ') return '_';
    if (bytes.length === 1 && safe.test(ch)) return ch;
    let s = '';
    for (const b of bytes) s += '=' + b.toString(16).toUpperCase().padStart(2, '0');
    return s;
  };
  const finish = () => {
    if (!cur && !curBytes.length) return;
    words.push(prefix + (encoding === 'B' ? encodeBase64(new Uint8Array(curBytes), 0) : cur) + '?=');
    cur = '';
    curBytes = [];
  };
  for (const ch of text) {
    if (encoding === 'B') {
      const bytes = Array.from(new TextEncoder().encode(ch));
      if (Math.ceil((curBytes.length + bytes.length) / 3) * 4 > max) finish();
      curBytes.push(...bytes);
    } else {
      const e = encChar(ch);
      if (cur.length + e.length > max) finish();
      cur += e;
    }
  }
  finish();
  return words.join(' ');
}

const SPECIALS = /[()<>[\]:;@\\,."]/;

/** Encodes a display name for an address header in the style of the original. */
export function encodePhrase(text: string, style: { quoted: boolean; encoding?: 'Q' | 'B' }): string {
  if (/^[\x20-\x7e]*$/.test(text)) {
    if (style.encoding && /=\?/.test(text)) return encodeWords(text, style.encoding, true);
    if (style.quoted || SPECIALS.test(text) || /^\s|\s$/.test(text) || text === '') return '"' + text.replace(/(["\\])/g, '\\$1') + '"';
    return text;
  }
  return encodeWords(text, style.encoding ?? 'Q', true);
}

/** Encodes unstructured header text (Subject, X- headers): plain words stay readable, runs of others become encoded words. */
export function encodeUnstructured(text: string, encoding: 'Q' | 'B' = 'Q'): string {
  const parts = text.split(/( +)/);
  const needs = (w: string) => /[^\x20-\x7e]/.test(w) || /=\?.*\?=/.test(w);
  let out = '';
  let i = 0;
  while (i < parts.length) {
    const w = parts[i]!;
    if (i % 2 === 0 && needs(w)) {
      // extend over following words that also need encoding, including the spaces between them
      let j = i;
      let run = w;
      while (j + 2 < parts.length && needs(parts[j + 2]!)) {
        run += parts[j + 1]! + parts[j + 2]!;
        j += 2;
      }
      out += encodeWords(run, encoding, false);
      i = j + 1;
    } else {
      out += w;
      i++;
    }
  }
  return out;
}

/** Writes "Name: value" folded at spaces so that lines stay near 78 chars. Encoded words are never split. */
export function foldField(name: string, value: string, eol: string): string {
  const line = `${name}: ${value}`;
  if (line.length <= 78) return line;
  const words = line.split(' ');
  let out = '';
  let cur = '';
  for (const w of words) {
    if (cur && cur.length + 1 + w.length > 78) {
      out += cur + eol;
      cur = ' ' + w;
    } else cur = cur ? cur + ' ' + w : w;
  }
  return out + cur;
}

// ---- raw 8-bit text in headers ------------------------------------------------------------------------------

/** For .eml: header text is a binary string; 8-bit bytes are UTF-8 when valid, else windows-1252. */
export const binaryRaw = {
  decode(s: string): string {
    if (!/[\x80-\xff]/.test(s)) return s;
    const bytes = binaryToBytes(s);
    return isValidUtf8(bytes) ? new TextDecoder('utf-8').decode(bytes) : new TextDecoder('windows-1252').decode(bytes);
  },
  encode(s: string): string {
    return /[^\x00-\x7f]/.test(s) ? bytesToBinary(new TextEncoder().encode(s)) : s;
  },
};

/** For .msg transport headers: the text is already Unicode. */
export const unicodeRaw = {
  decode: (s: string) => s,
  encode: (s: string) => s,
};

export type RawCodec = typeof binaryRaw;

// ---- policy -------------------------------------------------------------------------------------------------

export type HeaderPolicy = 'address' | 'subject' | 'msgid' | 'drop' | 'keep' | 'text' | 'content';

const ADDRESS = [
  'From', 'To', 'Cc', 'Bcc', 'Reply-To', 'Sender', 'Return-Path', 'Delivered-To', 'X-Original-To',
  'Disposition-Notification-To', 'Resent-From', 'Resent-To', 'Resent-Cc', 'Resent-Bcc', 'Resent-Sender',
  'Resent-Reply-To', 'Errors-To', 'Return-Receipt-To', 'Mail-Followup-To', 'Mail-Reply-To', 'Apparently-To',
  'X-Original-From', 'X-Original-Sender', 'X-Forwarded-To', 'X-Forwarded-For', 'Original-Recipient', 'Final-Recipient',
];
const SUBJECT = ['Subject', 'Thread-Topic'];
const MSGID = ['Message-ID', 'In-Reply-To', 'References', 'Resent-Message-ID', 'Content-ID', 'Original-Message-ID'];
const KEEP = [
  'Date', 'MIME-Version', 'Content-Transfer-Encoding', 'Content-Language', 'Accept-Language', 'Content-Class',
  'Importance', 'Priority', 'Sensitivity', 'Thread-Index', 'Precedence', 'Auto-Submitted', 'Content-Length', 'Lines',
  'Resent-Date', 'Expires', 'Content-MD5', 'X-Priority', 'X-MSMail-Priority', 'X-Auto-Response-Suppress', 'X-Unsent',
  'X-MimeOLE', 'Status', 'X-Status', 'X-Mozilla-Status', 'X-Mozilla-Status2', 'X-UID', 'X-Keywords',
];
const CANON = new Map<string, string>([...ADDRESS, ...SUBJECT, ...MSGID, ...KEEP].map((n) => [n.toLowerCase(), n]));
const POLICY = new Map<string, HeaderPolicy>([
  ...ADDRESS.map((n) => [n.toLowerCase(), 'address'] as const),
  ...SUBJECT.map((n) => [n.toLowerCase(), 'subject'] as const),
  ...MSGID.map((n) => [n.toLowerCase(), 'msgid'] as const),
  ...KEEP.map((n) => [n.toLowerCase(), 'keep'] as const),
  ['content-type', 'content'],
  ['content-disposition', 'content'],
]);

/** Transport, routing and authentication headers: they leak hosts and IPs, and edits invalidate them anyway. */
const DROP = new Set([
  'received', 'received-spf', 'x-received', 'dkim-signature', 'domainkey-signature', 'authentication-results',
  'x-original-authentication-results', 'x-originatororg', 'x-sender-ip', 'envelope-to', 'x-apparently-to', 'path',
  'nntp-posting-host', 'feedback-id', 'x-feedback-id', 'x-csa-complaints', 'x-msfbl', 'x-antiabuse',
  'x-report-abuse', 'x-incomingheadercount', 'x-incomingtopheadermarker', 'x-sieve', 'x-ip', 'x-orig-ip',
  'x-delivered-to', 'x-rcpt-to', 'x-sender', 'x-sender-id', 'x-hashcash', 'x-php-originating-script', 'x-provags-id',
  'x-df-sig', 'list-unsubscribe-post', 'x-originalarrivaltime', 'x-fireeye', 'x-scanned-by', 'x-checked-by',
]);
const DROP_PREFIX = [
  'arc-', 'x-ms-', 'x-microsoft-', 'x-forefront-', 'x-eop', 'x-originating-', 'x-spam', 'x-virus', 'x-gm-',
  'x-google-', 'x-proofpoint-', 'x-mimecast-', 'x-ironport-', 'x-barracuda-', 'x-ses-', 'x-mailgun-', 'x-source',
  'x-envelope-', 'x-yahoo-', 'x-ymail-', 'x-sg-', 'x-authenticated-', 'x-auth-', 'x-sid-', 'x-cmae-', 'x-cloudmark-',
  'x-pobox-', 'x-tm-', 'x-mda-', 'x-exchange-antispam-', 'x-mc-', 'x-mailscanner', 'x-amavis', 'x-dspam', 'x-rspamd',
  'x-abuse-', 'x-ovh-', 'x-ui-', 'x-vade', 'x-cse-', 'x-cnfs-', 'x-pp-', 'x-mailin-', 'x-mailjet-', 'x-mandrill-',
  'x-sfdc-', 'x-sendgrid-', 'x-zoho-', 'x-zm-', 'x-symc-', 'x-fe-', 'x-trend', 'x-tmase-', 'x-nai-', 'x-sophos-',
  'x-lasso-', 'x-sh-', 'x-kse-', 'x-kasl-', 'x-ninja-', 'x-sentinel', 'x-rzg-', 'x-ac-', 'x-dkim',
];

export function headerPolicy(name: string): HeaderPolicy {
  if (!name) return 'text';
  const lower = name.toLowerCase();
  const p = POLICY.get(lower);
  if (p) return p;
  if (DROP.has(lower) || DROP_PREFIX.some((p) => lower.startsWith(p)) || /^x-mailer-.*-id$/.test(lower)) return 'drop';
  return 'text';
}

export function canonicalName(name: string): string {
  return CANON.get(name.toLowerCase()) ?? name;
}

// ---- address lists ------------------------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
}

interface AddrItem {
  display?: Span;
  addr?: Span;
  comments: Span[]; // inner spans, without the parentheses
  group?: Span; // group name
}

/** Parses an address list with raw spans into the (folded) header value. Lenient for broken real-world headers. */
export function parseAddressList(v: string): AddrItem[] {
  const items: AddrItem[] = [];
  const n = v.length;
  let i = 0;
  let itemStart = 0;
  let angle: Span | null = null;
  const comments: Span[] = [];
  let groupSpan: Span | undefined;
  const finish = (end: number) => {
    const item: AddrItem = { comments: [...comments] };
    if (groupSpan) item.group = groupSpan;
    groupSpan = undefined;
    if (angle) {
      const ds = trimSpan(v, itemStart, angle.start - 1, comments);
      if (ds) item.display = ds;
      const as = trimSpan(v, angle.start, angle.end, []);
      if (as) item.addr = as;
    } else {
      // no angle brackets: addr-spec, possibly with comments or a stray display name before it
      const s = trimSpan(v, itemStart, end, comments);
      if (s) {
        const text = stripComments(v, s, comments);
        // the last space outside quotes: "Klaus Krause" klaus@x.de, but not "john doe"@x.de
        let lastSpace = -1;
        for (let k = 0, q = false; k < text.length; k++) {
          if (text[k] === '\\') k++;
          else if (text[k] === '"') q = !q;
          else if (!q && (text[k] === ' ' || text[k] === '\t')) lastSpace = k;
        }
        if (lastSpace > 0 && /@/.test(text.slice(lastSpace + 1)) && !/"/.test(text.slice(lastSpace + 1))) {
          const off = rawOffset(v, s, comments, lastSpace + 1);
          const ds = trimSpan(v, s.start, off, comments);
          if (ds) item.display = ds;
          item.addr = trimSpan(v, off, s.end, comments) ?? undefined;
        } else if (comments.length === 0 || !/[()]/.test(v.slice(s.start, s.end))) item.addr = s;
        else {
          // addr (comment): the address is the part before the first comment
          const first = comments.find((c) => c.start - 1 >= s.start);
          const as = trimSpan(v, s.start, first ? first.start - 1 : s.end, []);
          if (as) item.addr = as;
        }
      }
    }
    if (item.display || item.addr || item.comments.length || item.group) items.push(item);
    angle = null;
    comments.length = 0;
  };
  while (i < n) {
    const c = v[i];
    if (c === '"') {
      i++;
      while (i < n && v[i] !== '"') i += v[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === '(') {
      let depth = 1;
      const s = i + 1;
      i++;
      while (i < n && depth > 0) {
        if (v[i] === '\\') i += 2;
        else {
          if (v[i] === '(') depth++;
          else if (v[i] === ')') depth--;
          i++;
        }
      }
      comments.push({ start: s, end: Math.max(s, depth === 0 ? i - 1 : i) });
    } else if (c === '<') {
      const s = i + 1;
      const e = v.indexOf('>', s);
      angle = { start: s, end: e < 0 ? n : e };
      i = e < 0 ? n : e + 1;
    } else if (c === ',') {
      finish(i);
      i++;
      itemStart = i;
    } else if (c === ':' && !angle && !/@/.test(v.slice(itemStart, i))) {
      const gs = trimSpan(v, itemStart, i, comments);
      if (gs) groupSpan = gs;
      i++;
      itemStart = i;
    } else if (c === ';') {
      finish(i);
      i++;
      itemStart = i;
    } else i++;
  }
  finish(n);
  return items;
}

function inComment(pos: number, comments: readonly Span[]): boolean {
  return comments.some((c) => pos >= c.start - 1 && pos <= c.end);
}

/** Span [from, to) without surrounding whitespace, folding and comments. */
function trimSpan(v: string, from: number, to: number, comments: readonly Span[]): Span | null {
  let a = from;
  let b = to;
  while (a < b && (/\s/.test(v[a]!) || inComment(a, comments))) a++;
  while (b > a && (/\s/.test(v[b - 1]!) || inComment(b - 1, comments))) b--;
  return b > a ? { start: a, end: b } : null;
}

function stripComments(v: string, s: Span, comments: readonly Span[]): string {
  let out = '';
  for (let i = s.start; i < s.end; i++) if (!inComment(i, comments)) out += v[i];
  return out;
}

function rawOffset(v: string, s: Span, comments: readonly Span[], textIndex: number): number {
  let k = 0;
  for (let i = s.start; i < s.end; i++) {
    if (inComment(i, comments)) continue;
    if (k === textIndex) return i;
    k++;
  }
  return s.end;
}

/** Decodes a display-name phrase: quoted strings, atoms and encoded words. */
export function decodePhrase(raw: string, codec: RawCodec): { text: string; quoted: boolean; encoding?: 'Q' | 'B' } {
  const s = unfold(raw);
  const info: { first?: EncodedWordInfo } = {};
  let quoted = false;
  // split into quoted strings and the rest; encoded words are decoded only outside quotes (and inside, leniently)
  let out = '';
  let i = 0;
  let plain = '';
  const flushPlain = () => {
    if (plain) out += decodeEncodedWords(codec.decode(plain), info);
    plain = '';
  };
  while (i < s.length) {
    if (s[i] === '"') {
      flushPlain();
      quoted = true;
      let j = i + 1;
      let q = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) j++;
        q += s[j];
        j++;
      }
      out += decodeEncodedWords(codec.decode(q), info);
      i = j + 1;
    } else {
      plain += s[i];
      i++;
    }
  }
  flushPlain();
  const r: { text: string; quoted: boolean; encoding?: 'Q' | 'B' } = { text: out.replace(/[ \t]+/g, ' ').trim(), quoted };
  if (info.first) r.encoding = info.first.encoding;
  return r;
}

// ---- segmenting and rewriting fields --------------------------------------------------------------------------

export interface HeaderRewriteOptions {
  /** Prefix for locs and records, unique per entity, e.g. "" or "2/msg/". */
  loc: string;
  rewrite: Rewrite;
  mode: 'scan' | 'write';
  eol: string;
  codec: RawCodec;
  /** Called for fields the policy drops (write mode only). */
  onDrop?: (name: string) => void;
  /** Policies the caller handles itself (e.g. 'content' for MIME part headers). Their fields are returned unchanged. */
  skip?: ReadonlySet<HeaderPolicy>;
}

interface SpanRewrite {
  start: number;
  end: number;
  text: string;
}

function replaceSpans(v: string, spans: SpanRewrite[]): string {
  let out = v;
  for (const s of [...spans].sort((a, b) => b.start - a.start)) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}

/**
 * Calls rewrite for every text-bearing header field in reading order and returns the new field list
 * (dropped fields removed in write mode). Fields without edits keep their raw text.
 */
export function rewriteHeaderFields(fields: readonly HeaderField[], o: HeaderRewriteOptions): { fields: HeaderField[]; changed: boolean } {
  const out: HeaderField[] = [];
  let changed = false;
  fields.forEach((f, idx) => {
    const policy = headerPolicy(f.name);
    if (o.skip?.has(policy)) {
      out.push(f);
      return;
    }
    if (policy === 'drop' || (!f.name && idx === 0 && /^From /.test(f.raw))) {
      if (o.mode === 'write') {
        changed = true;
        o.onDrop?.(f.name || 'mbox From line');
      } else out.push(f);
      return;
    }
    if (policy === 'keep' || policy === 'content') {
      out.push(f);
      return;
    }
    const name = canonicalName(f.name);
    const base = `${o.loc}h${idx}:${f.name || 'line'}`;
    const colon = f.name ? f.raw.indexOf(':') + 1 : 0;
    const v = f.raw.slice(colon);
    const ctx = (kind: SegmentContext['kind'], record?: string): SegmentContext => {
      const c: SegmentContext = { kind, field: name || 'header' };
      if (record) c.record = record;
      return c;
    };
    if (policy === 'address') {
      const spans: SpanRewrite[] = [];
      parseAddressList(v).forEach((item, k) => {
        const record = `${o.loc}${name}#${idx}.${k}`;
        if (item.group) {
          const d = decodePhrase(v.slice(item.group.start, item.group.end), o.codec);
          if (d.text) {
            const edits = o.rewrite({ text: d.text, loc: `${base}#${k}.group`, ctx: ctx('mail-header', record) });
            if (edits?.length) spans.push({ ...item.group, text: encodePhrase(applyEdits(d.text, edits), d) });
          }
        }
        if (item.display) {
          const d = decodePhrase(v.slice(item.display.start, item.display.end), o.codec);
          if (d.text) {
            const edits = o.rewrite({ text: d.text, loc: `${base}#${k}.name`, ctx: ctx('mail-header', record) });
            if (edits?.length) spans.push({ ...item.display, text: encodePhrase(applyEdits(d.text, edits), d) });
          }
        }
        if (item.addr) {
          const text = o.codec.decode(unfold(v.slice(item.addr.start, item.addr.end))).replace(/\s+/g, '');
          if (text) {
            const edits = o.rewrite({ text, loc: `${base}#${k}.addr`, ctx: ctx('mail-header', record) });
            if (edits?.length) spans.push({ ...item.addr, text: o.codec.encode(applyEdits(text, edits).replace(/[\s<>,]/g, '')) });
          }
        }
        item.comments.forEach((c, ci) => {
          const raw = v.slice(c.start, c.end);
          const text = decodeEncodedWords(o.codec.decode(unfold(raw))).trim();
          if (!text) return;
          const edits = o.rewrite({ text, loc: `${base}#${k}.c${ci}`, ctx: ctx('mail-header', record) });
          if (edits?.length) spans.push({ ...c, text: encodeComment(applyEdits(text, edits)) });
        });
      });
      if (spans.length && o.mode === 'write') {
        out.push({ name: f.name, raw: f.raw.slice(0, colon) + replaceSpans(v, spans) });
        changed = true;
      } else out.push(f);
      return;
    }
    if (policy === 'msgid') {
      const spans: SpanRewrite[] = [];
      let k = 0;
      let at = 0;
      let nRest = 0;
      const restPiece = (from: number, to: number) => {
        const raw = v.slice(from, to);
        if (!/\p{L}{2}/u.test(raw)) return;
        const text = decodeEncodedWords(o.codec.decode(unfold(raw))).trim();
        const edits = o.rewrite({ text, loc: `${base}#r${nRest++}`, ctx: ctx('text') });
        if (edits?.length) spans.push({ start: from, end: to, text: ' ' + encodeComment(applyEdits(text, edits)) });
      };
      for (const m of v.matchAll(/<([^<>]*)>/g)) {
        const s = m.index + 1;
        if (m.index > at) restPiece(at, m.index);
        at = m.index + m[0].length;
        const text = o.codec.decode(unfold(m[1]!)).trim();
        if (!text) continue;
        const edits = o.rewrite({ text, loc: `${base}#${k++}`, ctx: ctx('text') });
        if (edits?.length) {
          const nt = applyEdits(text, edits).replace(/\s+/g, '-').replace(/[<>]/g, '');
          spans.push({ start: s, end: s + m[1]!.length, text: o.codec.encode(nt) });
        }
      }
      if (k > 0 && at < v.length) restPiece(at, v.length);
      if (k === 0) {
        // no angle brackets: treat as text
        const r = rewriteUnstructured(f, idx, name, v, colon, o, base);
        if (r !== f) changed = true;
        out.push(r);
        return;
      }
      if (spans.length && o.mode === 'write') {
        out.push({ name: f.name, raw: f.raw.slice(0, colon) + replaceSpans(v, spans) });
        changed = true;
      } else out.push(f);
      return;
    }
    // subject, unknown and X- headers, junk lines: unstructured text
    const r = rewriteUnstructured(f, idx, name, v, colon, o, base, policy === 'subject' ? 'subject' : 'text');
    if (r !== f) changed = true;
    out.push(r);
  });
  return { fields: out, changed };
}

function rewriteUnstructured(
  f: HeaderField,
  _idx: number,
  name: string,
  v: string,
  colon: number,
  o: HeaderRewriteOptions,
  base: string,
  kind: SegmentContext['kind'] = 'text',
): HeaderField {
  const info: { first?: EncodedWordInfo } = {};
  const text = decodeEncodedWords(o.codec.decode(unfold(v)), info).replace(/^[ \t]+|[ \t\r\n]+$/g, '');
  if (!/\S/.test(text)) return f;
  const c: SegmentContext = { kind, field: name || 'header' };
  const edits = o.rewrite({ text, loc: base, ctx: c });
  if (!edits?.length || o.mode !== 'write') return f;
  const nt = applyEdits(text, edits);
  if (!f.name) return { name: '', raw: o.codec.encode(nt.replace(/[\r\n]+/g, ' ')) };
  const enc = encodeUnstructured(nt.replace(/[\r\n]+/g, ' '), info.first?.encoding ?? 'Q');
  return { name: f.name, raw: foldField(f.name, enc, o.eol) };
}

function encodeComment(text: string): string {
  if (/[^\x20-\x7e]/.test(text)) return encodeWords(text, 'Q', true);
  return text.replace(/([()\\])/g, '\\$1');
}

// ---- parameters (Content-Type, Content-Disposition) -----------------------------------------------------------

export interface MimeParam {
  /** Lower-case name without the RFC 2231 section and star, e.g. "filename". */
  name: string;
  /** Raw text of the parameter "name=value", span in the unfolded value. */
  start: number;
  end: number;
  section?: number;
  extended: boolean;
  /** Value with quotes removed (not yet percent- or encoded-word-decoded). */
  value: string;
}

export interface ParsedStructured {
  /** Lower-case value before the first ';', e.g. "text/plain" or "attachment". */
  value: string;
  params: MimeParam[];
  /** The unfolded raw value the spans refer to. */
  unfolded: string;
}

export function parseStructured(rawValue: string): ParsedStructured {
  const u = unfold(rawValue);
  const params: MimeParam[] = [];
  let i = 0;
  const n = u.length;
  // main value
  while (i < n && u[i] !== ';') {
    if (u[i] === '"') {
      i++;
      while (i < n && u[i] !== '"') i += u[i] === '\\' ? 2 : 1;
    }
    i++;
  }
  const value = u.slice(0, i).replace(/\([^)]*\)/g, '').trim().toLowerCase();
  while (i < n) {
    if (u[i] === ';' || /\s/.test(u[i]!)) {
      i++;
      continue;
    }
    const start = i;
    while (i < n && u[i] !== '=' && u[i] !== ';') i++;
    const rawName = u.slice(start, i).trim();
    if (u[i] !== '=') continue;
    i++;
    while (i < n && /\s/.test(u[i]!)) i++;
    let val = '';
    if (u[i] === '"') {
      i++;
      while (i < n && u[i] !== '"') {
        if (u[i] === '\\' && i + 1 < n) i++;
        val += u[i];
        i++;
      }
      i++;
    } else {
      const vs = i;
      while (i < n && u[i] !== ';') i++;
      val = u.slice(vs, i).trim();
    }
    const m = /^([^*]+)(?:\*(\d+))?(\*)?$/.exec(rawName);
    const p: MimeParam = {
      name: (m?.[1] ?? rawName).toLowerCase().trim(),
      start,
      end: i,
      extended: !!m?.[3],
      value: val,
    };
    if (m?.[2] !== undefined) p.section = Number(m[2]);
    params.push(p);
  }
  return { value, params, unfolded: u };
}

/** Value of a parameter, with RFC 2231 continuations and charsets and RFC 2047 encoded words decoded. */
export function paramValue(ps: ParsedStructured, name: string, codec: RawCodec = binaryRaw): string | undefined {
  let all = ps.params.filter((p) => p.name === name);
  if (!all.length) return undefined;
  // RFC 2231: the extended form wins over a plain one given for older readers
  const ext = all.filter((p) => p.extended || p.section !== undefined);
  if (ext.length) all = ext.some((p) => p.section !== undefined) ? ext.filter((p) => p.section !== undefined) : [ext[0]!];
  const sorted = [...all].sort((a, b) => (a.section ?? 0) - (b.section ?? 0));
  if (sorted.some((p) => p.extended || p.section !== undefined)) {
    let charset = '';
    let bytes: number[] = [];
    let text = '';
    sorted.forEach((p, k) => {
      let v = p.value;
      if (p.extended) {
        if (k === 0) {
          const m = /^([^']*)'[^']*'(.*)$/.exec(v);
          if (m) {
            charset = m[1]!;
            v = m[2]!;
          }
        }
        for (let i = 0; i < v.length; i++) {
          if (v[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(v.slice(i + 1, i + 3))) {
            bytes.push(parseInt(v.slice(i + 1, i + 3), 16));
            i += 2;
          } else bytes.push(v.charCodeAt(i) & 0xff);
        }
      } else {
        if (bytes.length) {
          text += decodeCharset(new Uint8Array(bytes), charset || 'utf-8');
          bytes = [];
        }
        text += codec.decode(v);
      }
    });
    if (bytes.length) text += decodeCharset(new Uint8Array(bytes), charset || 'utf-8');
    return text;
  }
  return decodeEncodedWords(codec.decode(sorted[0]!.value));
}

/** Style of a parameter as written: RFC 2231, RFC 2047 in quotes, or plain. */
export function paramStyle(ps: ParsedStructured, name: string): 'rfc2231' | 'rfc2047' | 'plain' | undefined {
  const all = ps.params.filter((p) => p.name === name);
  if (!all.length) return undefined;
  if (all.some((p) => p.extended || p.section !== undefined)) return 'rfc2231';
  if (all.some((p) => /=\?.*\?=/.test(p.value))) return 'rfc2047';
  return 'plain';
}

/** Encodes a parameter for writing. */
export function encodeParam(name: string, value: string, style: 'rfc2231' | 'rfc2047' | 'plain'): string {
  if (/^[\x20-\x7e]*$/.test(value) && style !== 'rfc2231') return `${name}="${value.replace(/(["\\])/g, '\\$1')}"`;
  if (style === 'rfc2231') {
    let pct = '';
    for (const b of new TextEncoder().encode(value)) {
      const ch = String.fromCharCode(b);
      pct += /[A-Za-z0-9!#$&+\-.^_`|~]/.test(ch) ? ch : '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
    return `${name}*=utf-8''${pct}`;
  }
  return `${name}="${encodeWords(value, 'B', false)}"`;
}

/**
 * Rewrites the value of a structured field with some parameters replaced: params named in `replace` are
 * written once (in place of the first occurrence) and their continuations removed.
 */
export function rebuildStructured(f: HeaderField, ps: ParsedStructured, replace: Map<string, string>, eol: string): HeaderField {
  const u = ps.unfolded;
  const pieces: string[] = [];
  const firstSemi = (() => {
    let i = 0;
    while (i < u.length && u[i] !== ';') {
      if (u[i] === '"') {
        i++;
        while (i < u.length && u[i] !== '"') i += u[i] === '\\' ? 2 : 1;
      }
      i++;
    }
    return i;
  })();
  const head = u.slice(0, firstSemi).trim();
  const done = new Set<string>();
  for (const p of ps.params) {
    const r = replace.get(p.name);
    if (r !== undefined) {
      if (done.has(p.name)) continue;
      done.add(p.name);
      pieces.push(r);
    } else pieces.push(u.slice(p.start, p.end).trim());
  }
  const raw = `${f.name}: ${head}` + pieces.map((p) => `;${eol}\t${p}`).join('');
  return { name: f.name, raw };
}

