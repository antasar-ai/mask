import type { MailAddress, MailSpec } from './types.ts';

// Writes a MIME mail (.eml): multipart/alternative when there is an HTML body, multipart/mixed with attachments,
// quoted-printable text parts, base64 attachments, encoded words for non-ASCII names and subjects, and RFC 2231
// file names next to RFC 2047 ones (both forms occur in real mail). Deterministic: the same spec gives the same bytes.

const EOL = '\r\n';
const enc = new TextEncoder();

export function writeEml(spec: MailSpec): Uint8Array {
  const tag = hash(spec.subject + spec.from.email + spec.date.toISOString());
  const headers: string[] = [
    `From: ${address(spec.from, 'Q')}`,
    fold(`To: ${spec.to.map((a) => address(a, 'B')).join(', ')}`),
  ];
  if (spec.cc?.length) headers.push(fold(`Cc: ${spec.cc.map((a) => address(a, 'Q')).join(', ')}`));
  headers.push(fold(`Subject: ${unstructured(spec.subject)}`));
  headers.push(`Date: ${rfc5322Date(spec.date)}`);
  headers.push(`Message-ID: <${stripAngle(spec.messageId ?? `${tag}@mail.example.com`)}>`);
  if (spec.inReplyTo) {
    headers.push(`In-Reply-To: <${stripAngle(spec.inReplyTo)}>`);
    headers.push(`References: <${stripAngle(spec.inReplyTo)}>`);
  }
  headers.push('MIME-Version: 1.0');

  const textPart = part(['Content-Type: text/plain; charset="utf-8"', 'Content-Transfer-Encoding: quoted-printable'], qp(enc.encode(spec.bodyText)));
  let content = textPart;
  if (spec.bodyHtml !== undefined) {
    const htmlPart = part(['Content-Type: text/html; charset="utf-8"', 'Content-Transfer-Encoding: quoted-printable'], qp(enc.encode(spec.bodyHtml)));
    content = multipart('alternative', `----=_alt_${tag}`, [textPart, htmlPart]);
  }
  if (spec.attachments?.length) {
    const atts = spec.attachments.map((a) => {
      const ascii = /^[\x20-\x7e]*$/.test(a.name);
      const nameParam = ascii ? `name="${a.name}"` : `name="${encodedWord(a.name, 'B')}"`;
      const fileParam = ascii ? `filename="${a.name}"` : `filename*=utf-8''${pct(a.name)}`;
      return part(
        [`Content-Type: ${a.mime};${EOL}\t${nameParam}`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment;${EOL}\t${fileParam}`],
        base64(a.bytes),
      );
    });
    content = multipart('mixed', `----=_mixed_${tag}`, [content, ...atts]);
  }
  const msg = headers.join(EOL) + EOL + content;
  return latin1(msg);
}

/** A part: header lines, blank line, body. */
function part(headers: string[], body: string): string {
  return headers.join(EOL) + EOL + EOL + body;
}

function multipart(sub: string, boundary: string, parts: string[]): string {
  const head = `Content-Type: multipart/${sub};${EOL}\tboundary="${boundary}"`;
  return head + EOL + EOL + 'This is a multi-part message in MIME format.' + EOL + parts.map((p) => `--${boundary}${EOL}${p}${EOL}`).join('') + `--${boundary}--${EOL}`;
}

function address(a: MailAddress, encoding: 'Q' | 'B'): string {
  if (!a.name) return `<${a.email}>`;
  if (/^[\x20-\x7e]*$/.test(a.name)) return /[(),.:;<>@[\]"\\]/.test(a.name) ? `"${a.name.replace(/(["\\])/g, '\\$1')}" <${a.email}>` : `${a.name} <${a.email}>`;
  return `${encodedWord(a.name, encoding)} <${a.email}>`;
}

function unstructured(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : encodedWord(s, 'Q');
}

function encodedWord(s: string, encoding: 'Q' | 'B'): string {
  const bytes = enc.encode(s);
  if (encoding === 'B') return `=?utf-8?B?${base64(bytes, 0)}?=`;
  let q = '';
  for (const b of bytes) {
    const ch = String.fromCharCode(b);
    q += b === 0x20 ? '_' : /[A-Za-z0-9!*+\-/]/.test(ch) ? ch : '=' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return `=?utf-8?Q?${q}?=`;
}

function pct(s: string): string {
  let out = '';
  for (const b of enc.encode(s)) {
    const ch = String.fromCharCode(b);
    out += /[A-Za-z0-9.\-_]/.test(ch) ? ch : '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

function fold(line: string): string {
  if (line.length <= 78) return line;
  const words = line.split(' ');
  let out = '';
  let cur = '';
  for (const w of words) {
    if (cur && cur.length + 1 + w.length > 78) {
      out += cur + EOL;
      cur = ' ' + w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  return out + cur;
}

function qp(bytes: Uint8Array): string {
  const lines: string[] = [];
  let cur = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x0a || (b === 0x0d && bytes[i + 1] === 0x0a)) {
      if (b === 0x0d) i++;
      if (cur.endsWith(' ')) cur = cur.slice(0, -1) + '=20';
      lines.push(cur);
      cur = '';
      continue;
    }
    const tok = (b >= 33 && b <= 126 && b !== 61) || b === 0x20 ? String.fromCharCode(b) : '=' + b.toString(16).toUpperCase().padStart(2, '0');
    if (cur.length + tok.length > 75) {
      lines.push(cur + '=');
      cur = '';
    }
    cur += tok;
  }
  if (cur.endsWith(' ')) cur = cur.slice(0, -1) + '=20';
  lines.push(cur);
  return lines.join(EOL);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(bytes: Uint8Array, lineLength = 76): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + (i + 1 < bytes.length ? B64[(n >> 6) & 63]! : '=') + (i + 2 < bytes.length ? B64[n & 63]! : '=');
  }
  if (!lineLength) return s;
  const lines: string[] = [];
  for (let i = 0; i < s.length; i += lineLength) lines.push(s.slice(i, i + lineLength));
  return lines.join(EOL);
}

function rfc5322Date(d: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n: number) => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

function stripAngle(s: string): string {
  return s.replace(/^\s*<|>\s*$/g, '');
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}
