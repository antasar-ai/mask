// Charsets, code pages and transfer encodings for mail formats.
// Decoding uses TextDecoder (every WHATWG label); encoding covers UTF-8, UTF-16LE and every single-byte
// charset by inverting its decoder. Multi-byte legacy charsets cannot be encoded: callers fall back to UTF-8,
// numeric character references (HTML) or \uN escapes (RTF).

/** Latin-1 view of bytes: one char per byte, so byte offsets equal string offsets. */
export function bytesToBinary(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return s;
}

export function binaryToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Lower-case charset label without quotes and RFC 2231 language suffix. */
export function normCharset(label: string | undefined): string {
  if (!label) return '';
  let l = label.trim().replace(/^["']|["']$/g, '').toLowerCase();
  const star = l.indexOf('*');
  if (star >= 0) l = l.slice(0, star);
  if (l === 'utf8') return 'utf-8';
  if (l === 'ascii' || l === 'us_ascii' || l === 'ansi_x3.4-1968') return 'us-ascii';
  if (l === 'cp1252' || l === 'win-1252') return 'windows-1252';
  if (l === 'latin1' || l === 'iso8859-1' || l === 'iso_8859-1') return 'iso-8859-1';
  if (l === 'latin-9' || l === 'iso8859-15' || l === 'iso_8859-15') return 'iso-8859-15';
  return l;
}

const decoderOk = new Map<string, boolean>();

export function isKnownCharset(label: string): boolean {
  const l = normCharset(label);
  if (!l) return false;
  let ok = decoderOk.get(l);
  if (ok === undefined) {
    try {
      new TextDecoder(l);
      ok = true;
    } catch {
      ok = false;
    }
    decoderOk.set(l, ok);
  }
  return ok;
}

/** Decodes bytes in a charset. Unknown or missing labels: UTF-8 when valid, else windows-1252. */
export function decodeCharset(bytes: Uint8Array, label: string | undefined): string {
  const l = normCharset(label);
  if (l && l !== 'utf-8' && isKnownCharset(l)) return new TextDecoder(l).decode(bytes);
  if (l === 'utf-8') return new TextDecoder('utf-8').decode(bytes);
  return sniffDecode(bytes);
}

export function sniffDecode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

const reverseMaps = new Map<string, Map<number, number> | null>();

/** Char-to-byte table of a single-byte charset, built by decoding all 256 bytes. Null for multi-byte charsets. */
function reverseMap(label: string): Map<number, number> | null {
  let m = reverseMaps.get(label);
  if (m !== undefined) return m;
  m = null;
  if (isKnownCharset(label) && !MULTIBYTE.has(label)) {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    const s = new TextDecoder(label).decode(all);
    if (s.length === 256) {
      m = new Map();
      for (let i = 255; i >= 0; i--) {
        const c = s.charCodeAt(i);
        if (c !== 0xfffd) m.set(c, i);
      }
    }
  }
  reverseMaps.set(label, m);
  return m;
}

const MULTIBYTE = new Set([
  'utf-8', 'utf-16', 'utf-16le', 'utf-16be', 'shift_jis', 'sjis', 'ms932', 'windows-31j', 'euc-jp', 'iso-2022-jp',
  'gbk', 'gb2312', 'gb18030', 'big5', 'big5-hkscs', 'euc-kr', 'ks_c_5601-1987', 'cp949', 'cp936', 'x-gbk', 'hz-gb-2312',
]);

/** True when the charset can encode every character of text. */
export function canEncode(text: string, label: string): boolean {
  return encodeCharset(text, label) !== null;
}

/** Encodes text in a charset; null when the charset cannot represent it (or cannot be encoded at all). */
export function encodeCharset(text: string, label: string | undefined): Uint8Array | null {
  const l = normCharset(label) || 'utf-8';
  if (l === 'utf-8') return new TextEncoder().encode(text);
  if (l === 'us-ascii') {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c > 0x7f) return null;
      out[i] = c;
    }
    return out;
  }
  if (l === 'utf-16le' || l === 'utf-16') return utf16le(text);
  const m = reverseMap(l);
  if (!m) return null;
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const b = c < 0x80 ? c : m.get(c);
    if (b === undefined) return null;
    out[i] = b;
  }
  return out;
}

/** Byte for one character in a single-byte charset, or undefined. */
export function encodeCharByte(code: number, label: string): number | undefined {
  if (code < 0x80) return code;
  const m = reverseMap(normCharset(label));
  return m ? m.get(code) : undefined;
}

export function utf16le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = c >> 8;
  }
  return out;
}

export function fromUtf16le(bytes: Uint8Array): string {
  return new TextDecoder('utf-16le').decode(bytes.subarray(0, bytes.length & ~1));
}

/** Windows code page number to a TextDecoder label. */
export function codePageToCharset(cp: number | undefined): string | undefined {
  if (cp === undefined) return undefined;
  const fixed: Record<number, string> = {
    65001: 'utf-8', 20127: 'us-ascii', 28591: 'iso-8859-1', 28592: 'iso-8859-2', 28593: 'iso-8859-3', 28594: 'iso-8859-4',
    28595: 'iso-8859-5', 28596: 'iso-8859-6', 28597: 'iso-8859-7', 28598: 'iso-8859-8', 28599: 'iso-8859-9',
    28603: 'iso-8859-13', 28605: 'iso-8859-15', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 874: 'windows-874',
    20866: 'koi8-r', 21866: 'koi8-u', 50220: 'iso-2022-jp', 50221: 'iso-2022-jp', 50222: 'iso-2022-jp', 51932: 'euc-jp',
    54936: 'gb18030', 52936: 'hz-gb-2312', 1200: 'utf-16le', 10000: 'macintosh', 866: 'ibm866',
  };
  if (fixed[cp]) return fixed[cp];
  if (cp >= 1250 && cp <= 1258) return `windows-${cp}`;
  return undefined;
}

// ---- base64 -------------------------------------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62; // base64url, seen in the wild
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

/** Tolerant base64 decoder: skips whitespace and junk, stops at padding. */
export function decodeBase64(s: string): Uint8Array {
  const out = new Uint8Array(Math.floor((s.length * 3) / 4) + 3);
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) break; // '='
    const v = c < 256 ? B64_INDEX[c]! : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, n);
}

/** Base64 with lines of `lineLength` chars (0: no line breaks). */
export function encodeBase64(bytes: Uint8Array, lineLength = 76, eol = '\r\n'): string {
  let s = '';
  let line = 0;
  const push = (chunk: string) => {
    if (lineLength > 0 && line + chunk.length > lineLength) {
      s += eol;
      line = 0;
    }
    s += chunk;
    line += chunk.length;
  };
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const v = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    push(B64[(v >> 18) & 63]! + B64[(v >> 12) & 63]! + B64[(v >> 6) & 63]! + B64[v & 63]!);
  }
  if (i < bytes.length) {
    const b1 = bytes[i + 1] ?? 0;
    const v = (bytes[i]! << 16) | (b1 << 8);
    push(B64[(v >> 18) & 63]! + B64[(v >> 12) & 63]! + (i + 1 < bytes.length ? B64[(v >> 6) & 63]! : '=') + '=');
  }
  return s;
}

/** True when the string holds only base64 alphabet, padding and whitespace. */
export function isCleanBase64(s: string): boolean {
  return /^[A-Za-z0-9+/=\s]*$/.test(s);
}

// ---- quoted-printable ---------------------------------------------------------------------------------------

const HEX = '0123456789ABCDEF';

function hexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

/** Decodes quoted-printable from a binary string to bytes. Soft line breaks are removed; bad escapes kept literally. */
export function decodeQP(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) {
      // '='
      if (s[i + 1] === '\r' && s[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (s[i + 1] === '\n') {
        i += 1;
        continue;
      }
      // "=  \r\n": soft break with trailing whitespace
      let j = i + 1;
      while (s[j] === ' ' || s[j] === '\t') j++;
      if (j > i + 1 && (s[j] === '\n' || (s[j] === '\r' && s[j + 1] === '\n') || j === s.length)) {
        i = s[j] === '\r' ? j + 1 : j;
        continue;
      }
      const h = hexVal(s.charCodeAt(i + 1));
      const l = hexVal(s.charCodeAt(i + 2));
      if (h >= 0 && l >= 0) {
        out[n++] = (h << 4) | l;
        i += 2;
        continue;
      }
      out[n++] = c;
      continue;
    }
    out[n++] = c & 0xff;
  }
  return out.subarray(0, n);
}

/**
 * Encodes bytes as quoted-printable. Line breaks in the data (LF or CRLF) become hard breaks written as `eol`;
 * lines are soft-wrapped at 76 characters.
 */
export function encodeQP(bytes: Uint8Array, eol = '\r\n', binary = false): string {
  const lines: string[] = [];
  let cur = '';
  const flushSoft = () => {
    lines.push(cur + '=');
    cur = '';
  };
  const add = (tok: string) => {
    if (cur.length + tok.length > 75) flushSoft();
    cur += tok;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (!binary && (b === 0x0a || (b === 0x0d && bytes[i + 1] === 0x0a))) {
      if (b === 0x0d) i++;
      // trailing whitespace before a hard break must be encoded
      const last = cur.charCodeAt(cur.length - 1);
      if (last === 0x20 || last === 0x09) {
        cur = cur.slice(0, -1);
        add('=' + HEX[last >> 4] + HEX[last & 15]);
      }
      lines.push(cur);
      cur = '';
      continue;
    }
    const literal = (b >= 33 && b <= 126 && b !== 61) || b === 0x20 || b === 0x09;
    // a leading '.' or "From " can confuse SMTP and mbox; encode the dot
    if (literal && !(b === 0x2e && cur.length === 0)) add(String.fromCharCode(b));
    else add('=' + HEX[b >> 4] + HEX[b & 15]);
  }
  const last = cur.charCodeAt(cur.length - 1);
  if (last === 0x20 || last === 0x09) cur = cur.slice(0, -1) + '=' + HEX[last >> 4] + HEX[last & 15];
  lines.push(cur);
  return lines.join(eol);
}
