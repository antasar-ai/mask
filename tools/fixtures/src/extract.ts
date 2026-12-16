// Brute-force text extraction for the leak checker. Deliberately independent of packages/core: it does not parse
// formats properly, it pulls every string it can find out of the bytes, in several decodings, so that a value the
// tool's own parsers overlooked still shows up here.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import CFB from 'cfb';
import type { CFB$Container } from 'cfb';
import { inflateSync, unzipSync, unzlibSync } from 'fflate';

const MAX_DEPTH = 6;

const latin1 = new TextDecoder('latin1');
const cp1252 = new TextDecoder('windows-1252');
const utf8 = new TextDecoder('utf-8');
const utf16le = new TextDecoder('utf-16le');
const utf16be = new TextDecoder('utf-16be');

function startsWith(b: Uint8Array, sig: number[]): boolean {
  return sig.every((x, i) => b[i] === x);
}

// ---------- XML / HTML ----------

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', euro: '€', ndash: '–', mdash: '—', bdquo: '„', ldquo: '“', rdquo: '”' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

/** Two views of markup: text nodes glued (Word splits words across runs) and text nodes spaced, plus attribute values. */
export function markupViews(s: string): string[] {
  const attrs: string[] = [];
  const spaced = s.replace(/<[^>]*>/g, (tag) => {
    for (const m of tag.matchAll(/\s[\w:.-]+\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs.push(decodeEntities(m[2] ?? m[3] ?? ''));
    return ' ';
  });
  // Paragraph-like closers become line breaks in the glued view so words of adjacent paragraphs do not merge.
  const glued = s.replace(/<\/(w:p|a:p|p|div|br|tr|si|row|text:p)>|<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '');
  return [decodeEntities(glued), decodeEntities(spaced), attrs.join('\n')];
}

function looksLikeMarkup(s: string): boolean {
  return /<[a-zA-Z?!\/][^>]*>/.test(s.slice(0, 20000));
}

// ---------- text decoding ----------

function textViews(b: Uint8Array): string[] {
  const out: string[] = [];
  if (startsWith(b, [0xff, 0xfe])) out.push(utf16le.decode(b.subarray(2)));
  else if (startsWith(b, [0xfe, 0xff])) out.push(utf16be.decode(b.subarray(2)));
  else {
    const body = startsWith(b, [0xef, 0xbb, 0xbf]) ? b.subarray(3) : b;
    out.push(utf8.decode(body));
    out.push(cp1252.decode(body));
  }
  const extra: string[] = [];
  for (let i = 0; i < out.length; i++) {
    let t = out[i]!;
    if (looksLikeMarkup(t)) {
      // font names are not content: Office themes list Euphemia, Shruti and Latha as typefaces
      t = out[i] = t
        .replace(/\s(?:typeface|panose|w:ascii|w:hAnsi|w:eastAsia|w:cs)\s*=\s*(?:"[^"]*"|'[^']*')/g, ' ')
        .replace(/(<(?:w:font|w:altName|(?:\w+:)?name|(?:\w+:)?rFont)\s+(?:w:name|w:val|val)\s*=\s*)(?:"[^"]*"|'[^']*')/g, '$1""')
        .replace(/font-family\s*:(?:&quot;|&#39;|&apos;|[^;}<>\n])*/gi, 'font-family:');
      extra.push(...markupViews(t));
      // the raw view of an XML or HTML file without element and attribute names: anchor="ctr" is not the
      // codename Anchor (only real markup: a CSV line "Name <name@x.de>" also contains angle brackets)
      if (/^\s*</.test(t)) out[i] = t.replace(/<\/?[\w:.-]+|\s[\w:.-]+(?=\s*=\s*["'])/g, ' ');
    }
    if (/\\u[0-9a-fA-F]{4}/.test(t)) extra.push(t.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))));
    if (/=[0-9A-F]{2}/.test(t) && /=\r?\n/.test(t)) extra.push(qpDecodeString(t));
  }
  return [...extra, ...out];
}

// ---------- RTF and LZFu (MS-OXRTFCP) ----------

const LZFU_PREBUF =
  '{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx';

/** Decompresses a PR_RTF_COMPRESSED stream. Returns null when the header is not LZFu/MELA. */
export function lzfuDecompress(b: Uint8Array): Uint8Array | null {
  if (b.length < 16) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const compSize = dv.getUint32(0, true);
  const rawSize = dv.getUint32(4, true);
  const type = dv.getUint32(8, true);
  if (type === 0x414c454d) return b.subarray(16, 16 + rawSize); // MELA: uncompressed
  if (type !== 0x75465a4c) return null; // LZFu
  const dict = new Uint8Array(4096);
  for (let i = 0; i < LZFU_PREBUF.length; i++) dict[i] = LZFU_PREBUF.charCodeAt(i);
  let wp = LZFU_PREBUF.length;
  const out: number[] = [];
  let ip = 16;
  const end = Math.min(b.length, 4 + compSize);
  outer: while (ip < end) {
    const control = b[ip++] as number;
    for (let bit = 0; bit < 8; bit++) {
      if (ip >= end) break outer;
      if ((control & (1 << bit)) === 0) {
        const ch = b[ip++] as number;
        out.push(ch);
        dict[wp] = ch;
        wp = (wp + 1) % 4096;
      } else {
        if (ip + 1 >= end + 1) break outer;
        const word = ((b[ip] as number) << 8) | (b[ip + 1] as number);
        ip += 2;
        const offset = word >> 4;
        const len = (word & 0xf) + 2;
        if (offset === wp) break outer;
        for (let i = 0; i < len; i++) {
          const ch = dict[(offset + i) % 4096] as number;
          out.push(ch);
          dict[wp] = ch;
          wp = (wp + 1) % 4096;
        }
      }
    }
  }
  return new Uint8Array(out);
}

/** Plain text from RTF: \'hh as windows-1252, \uN as Unicode, control words and groups removed. */
export function rtfText(rtf: string): string {
  let out = '';
  const bytes: number[] = [];
  const flush = () => {
    if (bytes.length) {
      out += cp1252.decode(new Uint8Array(bytes));
      bytes.length = 0;
    }
  };
  let skipNext = 0;
  for (let i = 0; i < rtf.length; ) {
    const ch = rtf[i] as string;
    if (ch === '\\') {
      const next = rtf[i + 1] ?? '';
      if (next === "'") {
        const hex = rtf.slice(i + 2, i + 4);
        if (skipNext > 0) skipNext--;
        else bytes.push(parseInt(hex, 16));
        i += 4;
        continue;
      }
      if (next === '\\' || next === '{' || next === '}') {
        flush();
        out += next;
        i += 2;
        continue;
      }
      const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 40));
      if (m) {
        flush();
        const word = m[1] as string;
        if (word === 'u' && m[2]) {
          let code = Number(m[2]);
          if (code < 0) code += 65536;
          out += String.fromCharCode(code);
          skipNext = 1;
        } else if (word === 'par' || word === 'line' || word === 'row' || word === 'cell') out += '\n';
        else if (word === 'tab') out += '\t';
        i += m[0].length;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '\r' || ch === '\n') {
      flush();
      i++;
      continue;
    }
    if (skipNext > 0) {
      skipNext--;
      i++;
      continue;
    }
    flush();
    out += ch;
    i++;
  }
  flush();
  return out;
}

// ---------- MIME ----------

function qpDecodeBytes(s: string): Uint8Array {
  const t = s.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const ch = t[i] as string;
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      out.push(parseInt(t.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(t.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(out);
}

function qpDecodeString(s: string): string {
  return utf8.decode(qpDecodeBytes(s));
}

function binToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function decodeCharset(b: Uint8Array, charset: string | undefined): string {
  const cs = (charset ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(cs === 'iso-8859-1' || cs === 'us-ascii' ? 'windows-1252' : cs).decode(b);
  } catch {
    return utf8.decode(b);
  }
}

/** RFC 2047 encoded words; adjacent encoded words separated by whitespace are joined. */
export function decodeWords(s: string): string {
  return s
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, cs: string, enc: string, text: string) => {
      const bytes = enc.toUpperCase() === 'B' ? new Uint8Array(Buffer.from(text, 'base64')) : qpDecodeBytes(text.replace(/_/g, ' '));
      return decodeCharset(bytes, cs.split('*')[0]);
    });
}

function headerParam(h: string, name: string): string | undefined {
  const star = new RegExp(`${name}\\*=([^;\\r\\n]+)`, 'i').exec(h);
  if (star) {
    const v = (star[1] as string).trim().replace(/^"|"$/g, '');
    const m = /^([^']*)'[^']*'(.*)$/.exec(v);
    if (m) return decodeURIComponent((m[2] as string).replace(/%(?![0-9A-Fa-f]{2})/g, '%25'));
    return v;
  }
  const m = new RegExp(`${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, 'i').exec(h);
  if (!m) return undefined;
  return m[2] ?? m[1];
}

function mimeViews(bin: string, depth: number): string[] {
  const sep = /\r?\n\r?\n/.exec(bin);
  const headRaw = sep ? bin.slice(0, sep.index) : bin;
  const body = sep ? bin.slice(sep.index + sep[0].length) : '';
  const head = headRaw.replace(/\r?\n[ \t]+/g, ' ');
  const out: string[] = [];
  // Headers: raw bytes as UTF-8 plus RFC 2047 decoding.
  const headText = utf8.decode(binToBytes(head));
  out.push(headText, decodeWords(headText));
  const ctype = /^content-type:\s*(.*)$/im.exec(head)?.[1] ?? 'text/plain';
  const cte = (/^content-transfer-encoding:\s*(\S+)/im.exec(head)?.[1] ?? '7bit').toLowerCase();
  const disp = /^content-disposition:\s*(.*)$/im.exec(head)?.[1] ?? '';
  const filename = headerParam(disp, 'filename') ?? headerParam(ctype, 'name');
  if (filename) out.push(decodeWords(filename));
  if (/^multipart\//i.test(ctype)) {
    const boundary = headerParam(ctype, 'boundary');
    if (boundary) {
      const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*\\r?\\n?`));
      for (const p of parts) if (p.trim()) out.push(...mimeViews(p, depth));
    } else out.push(utf8.decode(binToBytes(body)));
    return out;
  }
  let bytes: Uint8Array;
  if (cte === 'base64') bytes = new Uint8Array(Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64'));
  else if (cte === 'quoted-printable') bytes = qpDecodeBytes(body);
  else bytes = binToBytes(body);
  if (/^text\//i.test(ctype) && !/attachment/i.test(disp)) {
    const t = decodeCharset(bytes, headerParam(ctype, 'charset'));
    out.push(t);
    if (/html/i.test(ctype) || looksLikeMarkup(t)) out.push(...markupViews(t));
  } else if (/^message\/rfc822/i.test(ctype)) {
    out.push(...mimeViews(latin1.decode(bytes), depth + 1));
  } else {
    out.push(...extractViews(bytes, filename ?? 'attachment.bin', depth + 1));
  }
  out.push(body.length < 200000 ? utf8.decode(binToBytes(body)) : '');
  return out;
}

function looksLikeMail(b: Uint8Array, name: string): boolean {
  if (/\.eml$/i.test(name)) return true;
  const head = latin1.decode(b.subarray(0, 2048));
  const hits = head.match(/^(From|To|Subject|Date|MIME-Version|Message-ID|Received|Return-Path|Content-Type):/gim);
  return (hits?.length ?? 0) >= 3;
}

// ---------- PDF ----------

let pdftotextPath: string | null | undefined;

function findPdftotext(): string | null {
  if (pdftotextPath !== undefined) return pdftotextPath;
  for (const p of ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', '/usr/bin/pdftotext']) {
    if (existsSync(p)) return (pdftotextPath = p);
  }
  return (pdftotextPath = null);
}

export const extractWarnings: string[] = [];

function pdfStringViews(s: string): string[] {
  const out: string[] = [];
  // hex strings
  for (const m of s.matchAll(/<([0-9A-Fa-f\s]{4,})>/g)) {
    const hex = (m[1] as string).replace(/\s+/g, '');
    const bytes = new Uint8Array(Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex'));
    out.push(startsWith(bytes, [0xfe, 0xff]) ? utf16be.decode(bytes.subarray(2)) : cp1252.decode(bytes));
  }
  // literal strings with escapes and balanced parentheses
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '(') continue;
    let depth = 1;
    const bytes: number[] = [];
    let j = i + 1;
    for (; j < s.length && depth > 0; j++) {
      const ch = s[j] as string;
      if (ch === '\\') {
        const n = s[j + 1] ?? '';
        const oct = /^[0-7]{1,3}/.exec(s.slice(j + 1, j + 4));
        if (oct) {
          bytes.push(parseInt(oct[0], 8) & 0xff);
          j += oct[0].length;
        } else {
          const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 };
          if (n !== '\n' && n !== '\r') bytes.push(map[n] ?? n.charCodeAt(0));
          j++;
        }
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
    if (bytes.length > 0) {
      const b = new Uint8Array(bytes);
      out.push(startsWith(b, [0xfe, 0xff]) ? utf16be.decode(b.subarray(2)) : cp1252.decode(b));
    }
    i = j;
  }
  // Text-showing operators split words into pieces; a glued view helps.
  return [out.join(' '), out.join('')];
}

function pdfViews(b: Uint8Array): string[] {
  const out: string[] = [];
  const exe = findPdftotext();
  if (exe) {
    const dir = mkdtempSync(join(tmpdir(), 'leakcheck-'));
    try {
      const f = join(dir, 'in.pdf');
      writeFileSync(f, b);
      out.push(execFileSync(exe, ['-enc', 'UTF-8', f, '-'], { maxBuffer: 256 * 1024 * 1024 }).toString('utf8'));
    } catch (e) {
      extractWarnings.push(`pdftotext failed: ${(e as Error).message.split('\n')[0]}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (!extractWarnings.includes('pdftotext not found')) extractWarnings.push('pdftotext not found');
  const raw = latin1.decode(b);
  const chunks = [raw];
  const re = /(?<!end)stream\r?\n/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    const data = b.subarray(start, end);
    for (const fn of [unzlibSync, inflateSync]) {
      try {
        chunks.push(latin1.decode(fn(data)));
        break;
      } catch {
        /* not deflate */
      }
    }
    re.lastIndex = end;
  }
  for (const c of chunks) {
    out.push(c);
    out.push(...pdfStringViews(c));
  }
  return out;
}

// ---------- CFB (.msg and other OLE files) ----------

function cfbViews(b: Uint8Array, depth: number): string[] {
  const out: string[] = [];
  let doc: CFB$Container;
  try {
    doc = CFB.read(Buffer.from(b), { type: 'buffer' });
  } catch (e) {
    extractWarnings.push(`cfb read failed: ${(e as Error).message}`);
    return [latin1.decode(b)];
  }
  doc.FileIndex.forEach((entry, i) => {
    out.push(entry.name, doc.FullPaths[i] ?? '');
    const content = entry.content as Uint8Array | number[] | undefined;
    if (!content || content.length === 0 || entry.type !== 2) return;
    const data = content instanceof Uint8Array ? content : new Uint8Array(content);
    const upper = entry.name.toUpperCase();
    // an attached ZIP, Office file or PDF is read as what it is: its compressed bytes hold two capitals by chance
    if (upper.includes('3701') && isContainer(data)) {
      if (depth < MAX_DEPTH) out.push(...extractViews(data, entry.name, depth + 1));
      return;
    }
    // compressed RTF is read as its text: in the compressed bytes a short name turns up by chance ("Bar" of a stand-in
    // Bartl-Vogler, cut off by a control byte, reads as Bär)
    const rtf = upper.includes('1009') ? lzfuDecompress(data) : null;
    if (rtf) {
      const s = latin1.decode(rtf);
      out.push(s, rtfText(s));
    } else out.push(utf16le.decode(data.length % 2 ? data.subarray(0, data.length - 1) : data), latin1.decode(data), utf8.decode(data));
    if (depth < MAX_DEPTH && (upper.includes('3701') || isContainer(data))) out.push(...extractViews(data, entry.name, depth + 1));
  });
  return out;
}

function isContainer(b: Uint8Array): boolean {
  return startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0xd0, 0xcf, 0x11, 0xe0]) || startsWith(b, [0x25, 0x50, 0x44, 0x46]);
}

// ---------- entry point ----------

/** All text views of a file. Never throws. */
export function extractViews(b: Uint8Array, name: string, depth = 0): string[] {
  if (depth > MAX_DEPTH) return [];
  try {
    if (startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0x50, 0x4b, 0x05, 0x06])) {
      let entries: Record<string, Uint8Array>;
      try {
        entries = unzipSync(b);
      } catch (e) {
        extractWarnings.push(`unzip failed for ${name}: ${(e as Error).message}`);
        return [latin1.decode(b)];
      }
      const out: string[] = [];
      for (const [entryName, data] of Object.entries(entries)) {
        out.push(entryName);
        out.push(...extractViews(data, entryName, depth + 1));
      }
      return out;
    }
    if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return cfbViews(b, depth);
    if (startsWith(b, [0x25, 0x50, 0x44, 0x46])) return pdfViews(b);
    if (looksLikeMail(b, name)) return [...mimeViews(latin1.decode(b), depth), ...textViews(b)];
    if (startsWith(b, [0x89, 0x50, 0x4e, 0x47])) return [latin1.decode(b)];
    if (/\.(rtf)$/i.test(name) || startsWith(b, [0x7b, 0x5c, 0x72, 0x74, 0x66])) {
      const s = latin1.decode(b);
      return [s, rtfText(s)];
    }
    return textViews(b);
  } catch (e) {
    extractWarnings.push(`extract failed for ${name}: ${(e as Error).message}`);
    return [latin1.decode(b)];
  }
}
