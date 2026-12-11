// iCalendar (.ics) and vCard (.vcf): unfold lines, rewrite selected properties and parameters,
// escape and refold changed lines at 75 octets. Untouched lines keep their bytes and folding.

import type { FormatHandler, HandlerContext, SegmentContext, SegmentKind, VerifyResult } from '../types.ts';
import { decodeBytes, extOf } from './encoding.ts';
import { decodeBase64, decodeCharset, decodeQP, encodeBase64, encodeCharset, isValidUtf8 } from './msg/charset.ts';
import { asciiHead } from './html.ts';
import { checkSize, finishText, rewriteText, withLimits } from './text.ts';
import type { Splice } from './text.ts';

interface Logical {
  /** Raw span of all physical lines, without the final line break. */
  start: number;
  end: number;
  text: string;
  /** Line number of the first physical line, 1-based. */
  line: number;
}

export function unfold(src: string): Logical[] {
  const out: Logical[] = [];
  let i = 0;
  let line = 0;
  let cur: Logical | undefined;
  while (i < src.length) {
    let j = i;
    while (j < src.length && src[j] !== '\n' && src[j] !== '\r') j++;
    const next = src[j] === '\r' && src[j + 1] === '\n' ? j + 2 : j < src.length ? j + 1 : j;
    line++;
    const phys = src.slice(i, j);
    if (cur && (phys[0] === ' ' || phys[0] === '\t')) {
      cur.text += phys.slice(1);
      cur.end = j;
    } else if (cur && cur.text.endsWith('=') && isQuotedPrintable(cur.text)) {
      // vCard 2.1: a quoted-printable value goes on after a soft line break "="
      cur.text = cur.text.slice(0, -1) + phys;
      cur.end = j;
    } else {
      if (cur) out.push(cur);
      cur = { start: i, end: j, text: phys, line };
    }
    i = next;
  }
  if (cur) out.push(cur);
  return out.filter((l) => l.text.length > 0);
}

function isQuotedPrintable(text: string): boolean {
  const colon = text.indexOf(':');
  return /;(?:ENCODING=)?QUOTED-PRINTABLE(?=[;:])/i.test(colon < 0 ? text : text.slice(0, colon + 1));
}

interface Param {
  name: string;
  /** Value span inside the logical line text (without quotes). */
  start: number;
  end: number;
  quoted: boolean;
}

interface Prop {
  group: string;
  name: string;
  params: Param[];
  /** Offset of the value inside the logical line text. */
  valueAt: number;
}

export function parseProp(text: string): Prop | undefined {
  const m = /^(?:([A-Za-z0-9-]+)\.)?([A-Za-z0-9-]+)/.exec(text);
  if (!m) return undefined;
  const params: Param[] = [];
  let i = m[0].length;
  while (text[i] === ';') {
    i++;
    const ns = i;
    while (i < text.length && text[i] !== '=' && text[i] !== ';' && text[i] !== ':') i++;
    const name = text.slice(ns, i).toUpperCase();
    if (text[i] !== '=') {
      params.push({ name, start: i, end: i, quoted: false }); // vCard 2.1 bare type, e.g. ;WORK
      continue;
    }
    i++;
    for (;;) {
      if (text[i] === '"') {
        const e = text.indexOf('"', i + 1);
        const end = e < 0 ? text.length : e;
        params.push({ name, start: i + 1, end, quoted: true });
        i = end + 1;
      } else {
        const s = i;
        while (i < text.length && text[i] !== ',' && text[i] !== ';' && text[i] !== ':') i++;
        params.push({ name, start: s, end: i, quoted: false });
      }
      if (text[i] === ',') i++;
      else break;
    }
  }
  if (text[i] !== ':') return undefined;
  return { group: m[1] ?? '', name: m[2]!.toUpperCase(), params, valueAt: i + 1 };
}

export function unescapeText(s: string): string {
  return s.replace(/\\([\\;,nN:])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

export function escapeText(s: string): string {
  return s.replace(/[\\;,]/g, '\\$&').replace(/\r\n|\r|\n/g, '\\n');
}

/** Splits a structured value (N, ADR, ORG) at unescaped ';'. */
function splitStructured(value: string, at: number): { start: number; end: number }[] {
  const parts: { start: number; end: number }[] = [];
  let s = 0;
  for (let i = 0; i <= value.length; i++) {
    if (value[i] === '\\') {
      i++;
      continue;
    }
    if (i === value.length || value[i] === ';') {
      parts.push({ start: at + s, end: at + i });
      s = i + 1;
    }
  }
  return parts;
}

/** Folds a logical line at 75 octets (UTF-8), without splitting characters. */
export function fold(line: string, eol: string): string {
  const enc = new TextEncoder();
  let out = '';
  let width = 0;
  for (const ch of line) {
    const w = enc.encode(ch).length;
    if (width + w > 75) {
      out += `${eol} `;
      width = 1;
    }
    out += ch;
    width += w;
  }
  return out;
}

const KIND: Record<string, SegmentKind> = {
  SUMMARY: 'subject',
  DESCRIPTION: 'paragraph',
  COMMENT: 'paragraph',
  NOTE: 'paragraph',
  'X-ALT-DESC': 'paragraph',
  'X-WR-CALNAME': 'subject',
  'X-WR-CALDESC': 'paragraph',
};
const STRUCTURED = new Set(['N', 'ADR', 'ORG']);
const PERSON_PROPS = new Set(['ORGANIZER', 'ATTENDEE', 'X-MS-OLK-SENDER']);
const PERSON_PARAMS = new Set(['CN', 'EMAIL', 'SENT-BY', 'DELEGATED-TO', 'DELEGATED-FROM', 'MEMBER', 'DIR']);
const FILE_PARAMS = new Set(['X-FILENAME', 'FILENAME', 'X-APPLE-FILENAME']);
// dates, rules, ids of the format and flags: no text a person wrote
const STRUCTURAL = new Set([
  'BEGIN', 'END', 'VERSION', 'PRODID', 'CALSCALE', 'METHOD', 'DTSTART', 'DTEND', 'DTSTAMP', 'DUE', 'COMPLETED', 'CREATED',
  'LAST-MODIFIED', 'REV', 'RRULE', 'RDATE', 'EXDATE', 'EXRULE', 'RECURRENCE-ID', 'TZID', 'TZNAME', 'TZOFFSETFROM', 'TZOFFSETTO',
  'TZURL', 'SEQUENCE', 'STATUS', 'TRANSP', 'CLASS', 'PRIORITY', 'PERCENT-COMPLETE', 'ACTION', 'TRIGGER', 'DURATION', 'REPEAT',
  'FREEBUSY', 'KIND', 'GENDER', 'TZ', 'GEO',
]);
const IMAGES = new Set(['PHOTO', 'LOGO']);

/** Quoted-printable for one logical line: '=', ';', control and 8-bit bytes as =XX, line breaks as =0D=0A. */
function qpInline(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b >= 33 && b <= 126 && b !== 61 && b !== 59 ? String.fromCharCode(b) : b === 32 ? ' ' : '=' + b.toString(16).toUpperCase().padStart(2, '0');
  return out.replace(/ $/, '=20');
}

/** Breaks a quoted-printable line with soft line breaks "=" at 76 characters, never inside =XX. */
function foldQP(line: string, eol: string): string {
  let out = '';
  let at = 0;
  while (line.length - at > 75) {
    let cut = at + 75;
    const eq = line.lastIndexOf('=', cut - 1);
    if (eq > cut - 3 && eq >= at) cut = eq;
    out += line.slice(at, cut) + '=' + eol;
    at = cut;
  }
  return out + line.slice(at);
}

async function processVText(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input);
  const src = dec.text;
  const rewrite = withLimits(ctx.rewrite, dec);
  const eol = /\r\n/.test(src) ? '\r\n' : '\n';
  const splices: Splice[] = [];
  let record = 0;
  const dropLine = (l: Logical) => {
    const brk = src[l.end] === '\r' && src[l.end + 1] === '\n' ? 2 : src[l.end] === '\n' || src[l.end] === '\r' ? 1 : 0;
    splices.push({ start: l.start, end: l.end + brk, text: '' });
  };
  for (const l of unfold(src)) {
    const prop = parseProp(l.text);
    if (!prop) continue;
    if (prop.name === 'BEGIN') {
      record++;
      continue;
    }
    // Replacements inside the logical line text, applied from the end.
    const repl: { start: number; end: number; text: string }[] = [];
    const rec = `#${record}`;
    const loc = (suffix: string) => `#L${l.line}${suffix}`;
    const value = l.text.slice(prop.valueAt);
    const param = (name: string) => prop.params.find((p) => p.name === name);
    const paramText = (p: Param | undefined) => (p ? l.text.slice(p.start, p.end) : '');
    const isQP = isQuotedPrintable(l.text);
    const binary =
      /^(?:b|base64)$/i.test(paramText(param('ENCODING'))) || /^binary$/i.test(paramText(param('VALUE'))) || prop.params.some((p) => p.start === p.end && /^BASE64$/i.test(p.name));

    // parameters that name a person or a file, on any property
    for (const [pi, p] of prop.params.entries()) {
      const fileParam = FILE_PARAMS.has(p.name);
      if ((!PERSON_PARAMS.has(p.name) && !fileParam) || p.start === p.end) continue;
      let v = l.text.slice(p.start, p.end);
      let at = p.start;
      const mailto = /^mailto:/i.exec(v);
      if (mailto) {
        at += mailto[0].length;
        v = v.slice(mailto[0].length);
      }
      const segCtx: SegmentContext = fileParam ? { kind: 'file-name', record: rec } : { kind: 'mail-header', field: prop.name, record: rec };
      const out = rewriteText(rewrite, v, loc(`;${p.name}${pi}`), segCtx);
      if (out === undefined) continue;
      const clean = out.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
      const needQuote = !p.quoted && /[:;,]/.test(clean);
      repl.push(needQuote ? { start: p.start, end: p.end, text: `"${l.text.slice(p.start, at)}${clean}"` } : { start: at, end: p.end, text: clean });
    }

    if (binary) {
      const part = paramText(prop.params.find((p) => FILE_PARAMS.has(p.name))) || prop.name.toLowerCase();
      if (IMAGES.has(prop.name)) {
        ctx.issue({ level: 'info', code: 'image-not-checked', message: `Picture ${prop.name} copied, not checked`, part });
      } else if (prop.name === 'ATTACH') {
        const bytes = decodeBase64(value);
        const out = await ctx.recurse(part, bytes);
        if (out === null) {
          ctx.issue({ level: 'warn', code: 'attachment-removed', message: 'An attachment was removed: it cannot be checked', part });
          dropLine(l);
          continue;
        }
        if (out !== bytes) repl.push({ start: prop.valueAt, end: l.text.length, text: encodeBase64(out, 0) });
      } else {
        // keys, sounds and other binary values cannot be checked
        ctx.issue({ level: 'warn', code: 'attachment-removed', message: `${prop.name} was removed: it cannot be checked`, part });
        dropLine(l);
        continue;
      }
    } else if (PERSON_PROPS.has(prop.name)) {
      const mailto = /^mailto:/i.exec(value);
      const at = prop.valueAt + (mailto ? mailto[0].length : 0);
      const out = rewriteText(rewrite, l.text.slice(at), loc(':'), { kind: 'mail-header', field: prop.name, record: rec });
      if (out !== undefined) repl.push({ start: at, end: l.text.length, text: out.replace(/[\r\n\s]+/g, '') });
    } else if (!STRUCTURAL.has(prop.name)) {
      const kind = KIND[prop.name] ?? 'cell';
      const parts = STRUCTURED.has(prop.name) ? splitStructured(value, prop.valueAt) : [{ start: prop.valueAt, end: l.text.length }];
      // vCard 2.1: quoted-printable in the CHARSET parameter's code page
      const csParam = param('CHARSET');
      let cs = paramText(csParam) || undefined;
      if (isQP && !cs) cs = isValidUtf8(decodeQP(value)) ? 'utf-8' : 'windows-1252';
      const outs: (string | undefined)[] = [];
      parts.forEach((part, i) => {
        const segCtx: SegmentContext = { kind, field: prop.name, record: rec };
        const suffix = parts.length > 1 ? `:${i + 1}` : ':';
        const raw = l.text.slice(part.start, part.end);
        const text = isQP ? decodeCharset(decodeQP(raw), cs) : unescapeText(raw);
        outs.push(rewriteText(rewrite, text, loc(suffix), segCtx));
      });
      if (isQP && outs.some((o) => o !== undefined)) {
        const texts = outs.map((o, i) => o ?? decodeCharset(decodeQP(l.text.slice(parts[i]!.start, parts[i]!.end)), cs));
        let enc = texts.map((t) => encodeCharset(t, cs));
        if (enc.some((b) => b === null)) {
          enc = texts.map((t) => encodeCharset(t, 'utf-8'));
          if (csParam) repl.push({ start: csParam.start, end: csParam.end, text: 'UTF-8' });
          else repl.push({ start: prop.valueAt - 1, end: prop.valueAt - 1, text: ';CHARSET=UTF-8' });
        }
        parts.forEach((part, i) => repl.push({ start: part.start, end: part.end, text: qpInline(enc[i]!) }));
      } else outs.forEach((o, i) => o !== undefined && repl.push({ start: parts[i]!.start, end: parts[i]!.end, text: escapeText(o) }));
    }
    if (!repl.length) continue;
    let text = l.text;
    for (const r of repl.sort((a, b) => b.start - a.start)) text = text.slice(0, r.start) + r.text + text.slice(r.end);
    splices.push({ start: l.start, end: l.end, text: isQP ? foldQP(text, eol) : fold(text, eol) });
  }
  return finishText(input, ctx, dec, splices);
}

const EXTS = new Set(['ics', 'ical', 'icalendar', 'ifb', 'vcs', 'vcf', 'vcard']);

export const vtextHandler: FormatHandler = {
  id: 'ics-vcf',
  accepts: (name, head) => {
    const ext = extOf(name);
    if (EXTS.has(ext)) return true;
    if (ext !== '') return false;
    return /^(?:\xef\xbb\xbf)?BEGIN:(VCALENDAR|VCARD)\b/i.test(asciiHead(head, 32));
  },
  process: processVText,
  verify: async (output): Promise<VerifyResult> => {
    const lines = unfold(decodeBytes(output).text);
    const begins = lines.filter((l) => /^BEGIN:/i.test(l.text)).length;
    const ends = lines.filter((l) => /^END:/i.test(l.text)).length;
    return begins === ends && begins > 0 ? { ok: true, problems: [] } : { ok: false, problems: ['BEGIN and END do not match'] };
  },
};
