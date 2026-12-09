import { writeCfb, type CfbEntry } from '../../../../packages/core/src/formats/msg/cfb-write.ts';
import type { MailAddress, MailSpec } from './types.ts';

/**
 * Writes an Outlook .msg file the way Outlook stores a received Unicode message: IPM.Note, subject, normalized
 * subject and conversation topic, sender and sent-representing names, addresses and search keys, display To/Cc,
 * one recipient storage per address (no entry ids, with PR_SEARCH_KEY "SMTP:ADDRESS"), plain body, HTML body
 * (binary, UTF-8), compressed RTF body (LZFu, literal-only, real CRC; \fromhtml1 when there is HTML, else
 * \fromtext), PR_RTF_IN_SYNC, transport headers, message ids and attachments with data and long file names.
 * The compound file is written by core's CFB writer; LZFu and RTF are produced here independently of core.
 */
export function writeMsg(spec: MailSpec): Uint8Array {
  const entries: CfbEntry[] = [];
  const stream = (path: string, content: Uint8Array) => entries.push({ path, type: 'stream', content });
  const root = new Props();
  const to = spec.to;
  const cc = spec.cc ?? [];
  const atts = spec.attachments ?? [];
  const prefix = /^((?:re|aw|fw|fwd|wg):\s*)/i.exec(spec.subject)?.[1] ?? '';
  const msgId = `<${stripAngle(spec.messageId ?? `${hash(spec.subject + spec.from.email)}@mail.example.com`)}>`;

  root.str(0x001a, 'IPM.Note');
  root.str(0x0037, spec.subject);
  root.str(0x003d, prefix);
  root.str(0x0e1d, spec.subject.slice(prefix.length));
  root.str(0x0070, spec.subject.slice(prefix.length));
  root.str(0x0c1a, spec.from.name);
  root.str(0x0c1e, 'SMTP');
  root.str(0x0c1f, spec.from.email);
  root.str(0x5d01, spec.from.email);
  root.bin(0x0c1d, searchKey(spec.from.email));
  root.str(0x0042, spec.from.name);
  root.str(0x0064, 'SMTP');
  root.str(0x0065, spec.from.email);
  root.str(0x5d02, spec.from.email);
  root.bin(0x003b, searchKey(spec.from.email));
  root.str(0x0e04, to.map((a) => a.name || a.email).join('; '));
  root.str(0x0e03, cc.map((a) => a.name || a.email).join('; '));
  root.str(0x0e02, '');
  root.str(0x1035, msgId);
  if (spec.inReplyTo) root.str(0x1042, `<${stripAngle(spec.inReplyTo)}>`);
  root.str(0x007d, transportHeaders(spec, msgId));
  root.str(0x1000, spec.bodyText.replace(/\r?\n/g, '\r\n'));
  if (spec.bodyHtml !== undefined) {
    root.bin(0x1013, new TextEncoder().encode(spec.bodyHtml));
    root.long(0x3fde, 65001);
  }
  const rtf = spec.bodyHtml !== undefined ? htmlRtf(spec.bodyHtml) : textRtf(spec.bodyText);
  root.bin(0x1009, lzfuLiteral(latin1(rtf)));
  root.bool(0x0e1f, true);
  root.time(0x0039, spec.date);
  root.time(0x0e06, spec.date);
  root.long(0x0e07, 0x00000001);
  root.long(0x3ffd, 1252);
  root.long(0x340d, 0x00040e79);
  root.bool(0x0e1b, atts.length > 0);
  root.long(0x0e17, 0); // message status

  const recips: (MailAddress & { type: number })[] = [...to.map((a) => ({ ...a, type: 1 })), ...cc.map((a) => ({ ...a, type: 2 }))];
  recips.forEach((r, k) => {
    const dir = `__recip_version1.0_#${hex8(k)}`;
    const p = new Props();
    p.long(0x0c15, r.type);
    p.long(0x3000, k);
    p.long(0x0ffe, 6);
    p.long(0x3900, 0);
    p.str(0x3001, r.name || r.email);
    p.str(0x3002, 'SMTP');
    p.str(0x3003, r.email);
    p.str(0x39fe, r.email);
    p.str(0x5ff6, r.name || r.email);
    p.str(0x3a20, r.name || r.email);
    p.bin(0x300b, searchKey(r.email));
    entries.push({ path: dir, type: 'storage' });
    p.emit(dir + '/', stream, 8);
  });
  atts.forEach((a, k) => {
    const dir = `__attach_version1.0_#${hex8(k)}`;
    const p = new Props();
    const dot = a.name.lastIndexOf('.');
    p.long(0x3705, 1);
    p.long(0x0ffe, 7);
    p.long(0x0e21, k);
    p.long(0x370b, 0xffffffff);
    p.long(0x0e20, a.bytes.length);
    p.str(0x3001, a.name);
    p.str(0x3704, shortName(a.name));
    p.str(0x3707, a.name);
    p.str(0x3703, dot >= 0 ? a.name.slice(dot) : '');
    p.str(0x370e, a.mime);
    p.bin(0x3701, a.bytes);
    entries.push({ path: dir, type: 'storage' });
    p.emit(dir + '/', stream, 8);
  });

  // named property mapping: empty, as in a message without named properties
  entries.push({ path: '__nameid_version1.0', type: 'storage' });
  stream('__nameid_version1.0/__substg1.0_00020102', new Uint8Array(0));
  stream('__nameid_version1.0/__substg1.0_00030102', new Uint8Array(0));
  stream('__nameid_version1.0/__substg1.0_00040102', new Uint8Array(0));

  root.emit('', stream, 32, (h) => {
    setU32(h, 8, recips.length); // next recipient id
    setU32(h, 12, atts.length); // next attachment id
    setU32(h, 16, recips.length);
    setU32(h, 20, atts.length);
  });
  return writeCfb(entries);
}

// ---- properties ---------------------------------------------------------------------------------------------

class Props {
  readonly list: { tag: number; value: Uint8Array; data?: Uint8Array }[] = [];

  str(id: number, s: string): void {
    const data = utf16(s);
    const value = new Uint8Array(8);
    setU32(value, 0, data.length + 2);
    this.list.push({ tag: (id << 16) | 0x001f, value, data });
  }

  bin(id: number, data: Uint8Array): void {
    const value = new Uint8Array(8);
    setU32(value, 0, data.length);
    this.list.push({ tag: (id << 16) | 0x0102, value, data });
  }

  long(id: number, v: number): void {
    const value = new Uint8Array(8);
    setU32(value, 0, v >>> 0);
    this.list.push({ tag: (id << 16) | 0x0003, value });
  }

  bool(id: number, v: boolean): void {
    const value = new Uint8Array(8);
    value[0] = v ? 1 : 0;
    this.list.push({ tag: (id << 16) | 0x000b, value });
  }

  time(id: number, d: Date): void {
    const value = new Uint8Array(8);
    const ft = BigInt(d.getTime()) * 10000n + 116444736000000000n;
    for (let i = 0; i < 8; i++) value[i] = Number((ft >> BigInt(8 * i)) & 0xffn);
    this.list.push({ tag: (id << 16) | 0x0040, value });
  }

  emit(dir: string, stream: (path: string, c: Uint8Array) => void, headerSize: number, fillHeader?: (h: Uint8Array) => void): void {
    const sorted = [...this.list].sort((a, b) => (a.tag >>> 0) - (b.tag >>> 0));
    const out = new Uint8Array(headerSize + sorted.length * 16);
    fillHeader?.(out);
    sorted.forEach((p, k) => {
      const o = headerSize + k * 16;
      setU32(out, o, p.tag >>> 0);
      setU32(out, o + 4, 6); // readable | writable
      out.set(p.value, o + 8);
      if (p.data) stream(`${dir}__substg1.0_${hex8(p.tag >>> 0)}`, p.data);
    });
    stream(`${dir}__properties_version1.0`, out);
  }
}

// ---- bodies -------------------------------------------------------------------------------------------------

function textRtf(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return (
    '{\\rtf1\\ansi\\ansicpg1252\\fromtext \\fbidis \\deff0{\\fonttbl\r\n{\\f0\\fswiss\\fcharset0 Arial;}\r\n{\\f1\\fmodern Courier New;}\r\n{\\f2\\fnil\\fcharset2 Symbol;}\r\n{\\f3\\fmodern\\fcharset0 Courier New;}}\r\n' +
    '{\\colortbl\\red0\\green0\\blue0;\\red0\\green0\\blue255;}\r\n\\uc1\\pard\\plain\\deftab360 \\f0\\fs20 ' +
    lines.map((l) => rtfEscape(l) + '\\par\r\n').join('') +
    '}'
  );
}

function htmlRtf(html: string): string {
  let body = '';
  const re = /<[^>]*>|[^<]+/g;
  for (const m of html.matchAll(re)) {
    const tok = m[0];
    if (tok.startsWith('<')) {
      body += `{\\*\\htmltag64 ${rtfEscape(tok)}}`;
      if (/^<(\/p|br|\/div|\/h\d|\/li|\/tr)\b/i.test(tok)) body += '\\htmlrtf \\par\r\n\\htmlrtf0 ';
    } else {
      const text = tok.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
        if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
        return ENTITIES[e] ?? m;
      });
      body += rtfEscape(text).replace(/\r?\n/g, '\\par\r\n');
    }
  }
  return (
    '{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\fbidis \\deff0{\\fonttbl\r\n{\\f0\\fswiss\\fcharset0 Arial;}\r\n{\\f1\\fmodern Courier New;}\r\n{\\f2\\fnil\\fcharset2 Symbol;}\r\n{\\f3\\fmodern\\fcharset0 Courier New;}}\r\n' +
    '{\\colortbl\\red0\\green0\\blue0;\\red0\\green0\\blue255;}\r\n\\uc1\\pard\\plain\\deftab360 \\f0\\fs24 ' +
    body +
    '}'
  );
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö',
  Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', ndash: '\u2013', mdash: '\u2014', euro: '\u20ac',
  bdquo: '\u201e', ldquo: '\u201c', rdquo: '\u201d', sbquo: '\u201a', lsquo: '\u2018', rsquo: '\u2019', hellip: '\u2026',
};

const CP1252: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89,
  0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/** RTF text: \'xx for windows-1252 characters, \uN? for the rest. */
function rtfEscape(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i]!;
    if (ch === '\\' || ch === '{' || ch === '}') out += '\\' + ch;
    else if (ch === '\t') out += '\\tab ';
    else if (c >= 0x20 && c < 0x80) out += ch;
    else if (c === 0x0a || c === 0x0d) out += ch;
    else if (c >= 0xa0 && c <= 0xff) out += "\\'" + c.toString(16);
    else if (CP1252[c] !== undefined) out += "\\'" + CP1252[c]!.toString(16);
    else out += `\\u${c > 32767 ? c - 65536 : c}?`;
  }
  return out;
}

const LZFU_PREFIX_LENGTH = 207;

/** Compressed RTF made of literal runs only (valid LZFu), with the end marker and a real CRC. */
function lzfuLiteral(raw: Uint8Array): Uint8Array {
  const data: number[] = [];
  let k = 0;
  for (;;) {
    const ctrlAt = data.length;
    data.push(0);
    let bit = 0;
    for (; bit < 8 && k < raw.length; bit++) data.push(raw[k++]!);
    if (bit < 8) {
      const pos = (LZFU_PREFIX_LENGTH + raw.length) % 4096;
      data[ctrlAt] = 1 << bit;
      data.push((pos >> 4) & 0xff, (pos << 4) & 0xf0);
      break;
    }
  }
  const body = new Uint8Array(data);
  const out = new Uint8Array(16 + body.length);
  setU32(out, 0, body.length + 12);
  setU32(out, 4, raw.length);
  setU32(out, 8, 0x75465a4c);
  setU32(out, 12, crc(body));
  out.set(body, 16);
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc(bytes: Uint8Array): number {
  let c = 0;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)) >>> 0;
  return c >>> 0;
}

function transportHeaders(spec: MailSpec, msgId: string): string {
  const addr = (a: MailAddress) => (a.name ? `"${a.name}" <${a.email}>` : `<${a.email}>`);
  const lines = [
    `Received: from mail.example.com (mail.example.com [192.0.2.25]) by mx.example.org with ESMTPS id 4f2a; ${spec.date.toUTCString()}`,
    `Authentication-Results: mx.example.org; spf=pass smtp.mailfrom=${spec.from.email}`,
    `From: ${addr(spec.from)}`,
    `To: ${spec.to.map(addr).join(', ')}`,
  ];
  if (spec.cc?.length) lines.push(`Cc: ${spec.cc.map(addr).join(', ')}`);
  lines.push(`Subject: ${spec.subject}`, `Date: ${spec.date.toUTCString()}`, `Message-ID: ${msgId}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="utf-8"');
  return lines.join('\r\n') + '\r\n\r\n';
}

// ---- helpers ------------------------------------------------------------------------------------------------

function searchKey(email: string): Uint8Array {
  return latin1(`SMTP:${email.toUpperCase()}\0`);
}

function shortName(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = (dot >= 0 ? name.slice(0, dot) : name).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const ext = (dot >= 0 ? name.slice(dot + 1) : '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 3);
  const b = base.length > 8 ? base.slice(0, 6) + '~1' : base || 'ATTACH';
  return ext ? `${b}.${ext}` : b;
}

function utf16(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = c >> 8;
  }
  return out;
}

function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function setU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function stripAngle(s: string): string {
  return s.replace(/^\s*<|>\s*$/g, '');
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}
