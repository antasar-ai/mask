// Minimal RFC 5322/2045 writer, used only when writers/eml.ts (mail work stream) is not available yet.

import type { MailAddress, MailSpec } from './writers/types.ts';

const enc = new TextEncoder();

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/(.{76})/g, '$1\r\n');
}

function word(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function addr(a: MailAddress): string {
  const name = /^[\x20-\x7e]*$/.test(a.name) ? `"${a.name.replace(/"/g, '')}"` : word(a.name);
  return `${name} <${a.email}>`;
}

function qp(s: string): string {
  const bytes = enc.encode(s.replace(/\r?\n/g, '\r\n'));
  let out = '';
  let line = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    let piece: string;
    if (b === 13 && bytes[i + 1] === 10) {
      out += line + '\r\n';
      line = '';
      i++;
      continue;
    }
    if ((b >= 33 && b <= 126 && b !== 61) || b === 32) piece = String.fromCharCode(b);
    else piece = '=' + b.toString(16).toUpperCase().padStart(2, '0');
    if (line.length + piece.length > 75) {
      out += line + '=\r\n';
      line = '';
    }
    line += piece;
  }
  return out + line;
}

export function writeEmlFallback(spec: MailSpec): Uint8Array {
  const boundary = `----=_Part_${spec.subject.length}_${spec.date.getTime()}`;
  const alt = `----=_Alt_${spec.date.getTime()}`;
  const h: string[] = [
    `From: ${addr(spec.from)}`,
    `To: ${spec.to.map(addr).join(', ')}`,
  ];
  if (spec.cc && spec.cc.length) h.push(`Cc: ${spec.cc.map(addr).join(', ')}`);
  h.push(`Subject: ${word(spec.subject)}`, `Date: ${spec.date.toUTCString().replace('GMT', '+0000')}`, 'MIME-Version: 1.0');
  if (spec.messageId) h.push(`Message-ID: <${spec.messageId}>`);
  if (spec.inReplyTo) h.push(`In-Reply-To: <${spec.inReplyTo}>`);
  const textPart = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp(spec.bodyText)}\r\n`;
  const htmlPart = spec.bodyHtml ? `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp(spec.bodyHtml)}\r\n` : '';
  const body = spec.bodyHtml ? `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n--${alt}\r\n${textPart}--${alt}\r\n${htmlPart}--${alt}--\r\n` : textPart;
  let out: string;
  if (spec.attachments && spec.attachments.length) {
    out = h.join('\r\n') + `\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${body}`;
    for (const a of spec.attachments) {
      out += `--${boundary}\r\nContent-Type: ${a.mime}; name="${word(a.name)}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${word(a.name)}"\r\n\r\n${b64(a.bytes)}\r\n`;
    }
    out += `--${boundary}--\r\n`;
  } else {
    out = h.join('\r\n') + '\r\n' + body;
  }
  return enc.encode(out);
}
