// Internet mail (.eml, RFC 5322 / MIME). A byte-preserving MIME walker: every entity is kept as raw text and
// only rebuilt when one of its headers or its body changes, so a mail without edits is returned unchanged.
//
// Policy:
//  - address headers (From, To, Cc, ...): display names, addresses and comments as 'mail-header' segments
//  - Subject, Thread-Topic: 'subject'; Message-ID, In-Reply-To, References, Content-ID: the ids as 'text'
//  - transport and authentication headers (Received, DKIM-Signature, ARC-*, ...): dropped
//  - X- headers: dropped, except the few mail clients read (X-Priority, X-Unsent, ...) and X-Original-To and its kin
//  - other headers: unstructured 'text'
//  - text/plain and text/html bodies in any charset and transfer encoding: 'paragraph' blocks, link targets
//  - attachments: file name as 'file-name', content through ctx.recurse; without a handler images are copied
//    ("not checked"), text-like parts are segmented here, message/rfc822 recurses into this handler, anything
//    else fails the file. TNEF (winmail.dat) fails the file. S/MIME signatures are removed, encryption skips the file.

import type { Edit, FileIssue, FormatHandler, HandlerContext, SegmentContext, VerifyResult } from '../types.ts';
import { SkipFileError, UnsupportedPartError, applyEdits } from '../types.ts';
import { decodeBytes, encodeString, extOf, sameBytes, startsWithBytes } from './encoding.ts';
import {
  binaryToBytes,
  bytesToBinary,
  decodeBase64,
  decodeCharset,
  decodeQP,
  encodeBase64,
  encodeCharset,
  encodeQP,
  isCleanBase64,
  isKnownCharset,
  isValidUtf8,
  normCharset,
} from './msg/charset.ts';
import { rewriteHtml, sniffHtmlCharset } from './html.ts';
import { blankRaster } from './imagemeta.ts';
import {
  type HeaderField,
  binaryRaw,
  encodeParam,
  headerValue,
  paramStyle,
  paramValue,
  parseStructured,
  rebuildStructured,
  rewriteHeaderFields,
  splitHeaders,
} from './msg/mime-headers.ts';
import { applyNodeEdits, nodeEdits, plainTextBlocks, unfoldedLines } from './text-map.ts';

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const MAX_DEPTH = 24;

// ---- entities -----------------------------------------------------------------------------------------------

export interface MimeEntity {
  /** Header text as read, including the line break after the last field. */
  headerText: string;
  fields: HeaderField[];
  eol: string;
  /** The blank line between header and body ('' when there is no body). */
  sep: string;
  body: string;
}

/** Splits a raw entity (binary string) into header fields and body. */
export function parseEntity(raw: string): MimeEntity {
  if (raw.startsWith('\r\n') || raw.startsWith('\n')) {
    const sep = raw.startsWith('\r\n') ? '\r\n' : '\n';
    return { headerText: '', fields: [], eol: sep, sep, body: raw.slice(sep.length) };
  }
  const m = /\r?\n(\r?\n)/.exec(raw);
  if (!m) {
    const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
    const { fields } = splitHeaders(raw, eol);
    return { headerText: raw, fields, eol, sep: '', body: '' };
  }
  const eol = m[0].startsWith('\r\n') ? '\r\n' : '\n';
  const headerText = raw.slice(0, m.index + m[0].length - m[1]!.length);
  const { fields } = splitHeaders(raw.slice(0, m.index), eol);
  return { headerText, fields, eol, sep: m[1]!, body: raw.slice(m.index + m[0].length) };
}

function fieldsText(fields: readonly HeaderField[], eol: string): string {
  return fields.map((f) => f.raw + eol).join('');
}

function findField(fields: readonly HeaderField[], name: string): HeaderField | undefined {
  const l = name.toLowerCase();
  return fields.find((f) => f.name.toLowerCase() === l);
}

interface PartInfo {
  type: string; // lower-case type/subtype
  charset?: string;
  boundary?: string;
  cte: string;
  disposition: string;
  fileName?: string;
  /** The name in Content-Type when the disposition names the file differently. */
  typeName?: string;
}

// spellings some mailers write: "8-bit", "quoted printable"
const CTE_ALIAS: Record<string, string> = { '7-bit': '7bit', '8-bit': '8bit', quotedprintable: 'quoted-printable', 'base-64': 'base64' };

function cteName(v: string): string {
  const c = v.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  return CTE_ALIAS[c] ?? c;
}

function partInfo(fields: readonly HeaderField[], defaultType: string): PartInfo {
  const ctF = findField(fields, 'Content-Type');
  const ct = ctF ? parseStructured(headerValue(ctF)) : undefined;
  const cdF = findField(fields, 'Content-Disposition');
  const cd = cdF ? parseStructured(headerValue(cdF)) : undefined;
  const cteF = findField(fields, 'Content-Transfer-Encoding');
  let type = ct?.value || defaultType;
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)) type = /^multipart\//.test(type) ? type : defaultType;
  const info: PartInfo = {
    type,
    cte: cteF ? cteName(headerValue(cteF)) : '7bit',
    disposition: cd?.value ?? '',
  };
  const charset = ct ? paramValue(ct, 'charset') : undefined;
  if (charset) info.charset = normCharset(charset);
  const boundary = ct ? paramValue(ct, 'boundary') : undefined;
  if (boundary) info.boundary = boundary;
  const fn = (cd && paramValue(cd, 'filename', binaryRaw)) || (ct && paramValue(ct, 'name', binaryRaw));
  if (fn) info.fileName = fn;
  const tn = cd && ct && paramValue(ct, 'name', binaryRaw);
  if (tn && tn !== fn) info.typeName = tn;
  return info;
}

// ---- multipart ----------------------------------------------------------------------------------------------

export interface Multipart {
  preamble: string;
  parts: { delim: string; content: string }[];
  tail: string;
  closed: boolean;
}

export function splitMultipart(body: string, boundary: string): Multipart | null {
  const marker = '--' + boundary;
  const starts: { at: number; lineStart: number; lineEnd: number; close: boolean }[] = [];
  let i = 0;
  while (i <= body.length) {
    const k = body.indexOf(marker, i);
    if (k < 0) break;
    if (k === 0 || body[k - 1] === '\n') {
      const after = k + marker.length;
      const close = body.startsWith('--', after);
      let e = after + (close ? 2 : 0);
      while (e < body.length && (body[e] === ' ' || body[e] === '\t')) e++;
      const okEnd = e === body.length || body[e] === '\n' || (body[e] === '\r' && body[e + 1] === '\n');
      if (okEnd) {
        const lineEnd = e === body.length ? e : body[e] === '\r' ? e + 2 : e + 1;
        const lineStart = k === 0 ? 0 : body[k - 2] === '\r' ? k - 2 : k - 1;
        starts.push({ at: k, lineStart, lineEnd, close });
        if (close) break;
      }
    }
    i = k + marker.length;
  }
  if (!starts.length || starts[0]!.close) return null;
  const mp: Multipart = { preamble: body.slice(0, starts[0]!.lineStart), parts: [], tail: '', closed: false };
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k]!;
    if (s.close) {
      mp.closed = true;
      mp.tail = body.slice(s.lineStart);
      break;
    }
    const next = starts[k + 1];
    const contentEnd = next ? next.lineStart : body.length;
    mp.parts.push({ delim: body.slice(s.lineStart, s.lineEnd), content: body.slice(s.lineEnd, contentEnd) });
  }
  return mp;
}

function joinMultipart(mp: Multipart): string {
  return mp.preamble + mp.parts.map((p) => p.delim + p.content).join('') + mp.tail;
}

// ---- transfer encodings -------------------------------------------------------------------------------------

function decodeCte(body: string, cte: string): Uint8Array {
  if (cte === 'base64') return decodeBase64(body);
  if (cte === 'quoted-printable') return decodeQP(body);
  return binaryToBytes(body);
}

/** Encodes bytes for a body. Returns the body and the transfer encoding actually used. */
function encodeCte(bytes: Uint8Array, cte: string, eol: string, text: boolean, originalBody: string): { body: string; cte: string } {
  const trailing = /\r?\n$/.exec(originalBody)?.[0] ?? '';
  if (cte === 'base64') return { body: encodeBase64(bytes, 76, eol) + trailing, cte };
  if (cte === 'quoted-printable') return { body: encodeQP(bytes, eol, !text), cte };
  const s = bytesToBinary(bytes);
  if (cte === '7bit' || cte === '') {
    if (!/[\x80-\xff]/.test(s) && !/[^\r\n]{999}/.test(s)) return { body: s, cte };
    return { body: text ? encodeQP(bytes, eol) : encodeBase64(bytes, 76, eol) + trailing, cte: text ? 'quoted-printable' : 'base64' };
  }
  return { body: s, cte }; // 8bit, binary
}

// ---- the walk -----------------------------------------------------------------------------------------------

interface Walk {
  ctx: HandlerContext;
  /** Signature parts removed etc. (write mode). */
  dropped: string[];
}

const IMAGE_NOT_CHECKED = 'image-not-checked';
/** A PNG, JPEG or GIF written into HTML as a data: link. */
const INLINE_RASTER = /data:image\/(png|jpe?g|gif);base64,[A-Za-z0-9+/=\r\n]*/gi;
const BLANK_INLINE: Record<string, string> = Object.fromEntries((['png', 'jpg', 'jpeg', 'gif'] as const).map((t) => [t, encodeBase64(blankRaster(t)!, 0, '')]));

function issue(w: Walk, level: FileIssue['level'], code: string, message: string, part?: string) {
  const i: FileIssue = { level, code, message };
  if (part) i.part = part;
  w.ctx.issue(i);
}

const MIME_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/zip': 'zip',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'text/csv': 'csv',
  'application/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/calendar': 'ics',
  'text/vcard': 'vcf',
  'text/x-vcard': 'vcf',
  'message/rfc822': 'eml',
  'application/vnd.ms-outlook': 'msg',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
};

const LINE_TYPES = new Set(['text/calendar', 'text/x-vcalendar', 'text/vcard', 'text/x-vcard', 'text/directory', 'application/ics']);
const LINE_EXT = new Set(['ics', 'vcs', 'vcf']);
const CSV_EXT = new Set(['csv', 'tsv', 'tab']);
const TEXT_EXT = new Set(['txt', 'text', 'log', 'md', 'csv', 'tsv', 'ics', 'vcs', 'vcf', 'json', 'xml', 'html', 'htm', 'eml']);

/**
 * Processes one entity (a message or a body part). Returns the new raw text, or null when nothing changed.
 * `loc` is the prefix for segment locations, unique per entity. `removable`: a part of a multipart, which
 * can go as a whole when it is an attachment that cannot be checked.
 */
async function processEntity(raw: string, loc: string, w: Walk, depth: number, defaultType = 'text/plain', removable = false): Promise<string | null> {
  if (depth > MAX_DEPTH) throw new SkipFileError('nested too deeply', 'MIME parts are nested too deeply');
  const ctx = w.ctx;
  const ent = parseEntity(raw);
  const info = partInfo(ent.fields, defaultType);
  const write = ctx.mode === 'write';

  // headers in reading order (Content-Type and Content-Disposition are handled below, for file names)
  const hr = rewriteHeaderFields(ent.fields, {
    loc,
    rewrite: ctx.rewrite,
    mode: ctx.mode,
    eol: ent.eol,
    codec: binaryRaw,
    skip: new Set(['content']),
    onDrop: () => {},
  });
  let fields = hr.fields;
  let headersChanged = hr.changed;

  // file name; a different name in Content-Type is masked on its own
  const names: [string, string, string][] = [];
  if (info.fileName) names.push([info.fileName, 'filename', info.typeName === undefined ? '' : 'content-disposition']);
  if (info.typeName) names.push([info.typeName, 'typename', 'content-type']);
  for (const [text, at, only] of names) {
    const edits = ctx.rewrite({ text, loc: `${loc}${at}`, ctx: { kind: 'file-name', record: loc || 'message' } });
    if (write) {
      const newName = applyEdits(text, edits);
      fields = fields.map((f) => {
        const l = f.name.toLowerCase();
        if (l !== 'content-type' && l !== 'content-disposition') return f;
        if (only && l !== only) return f;
        const ps = parseStructured(headerValue(f));
        const pname = l === 'content-type' ? 'name' : 'filename';
        const style = paramStyle(ps, pname);
        if (!style) return f;
        // Older readers may prefer a second fallback filename. Never leave a
        // different, unchecked spelling beside the encoded name we inspected.
        const params = ps.params.filter((p) => p.name === pname);
        if (!edits?.length && !params.some((p) => p.section === undefined && params.length > 1)) return f;
        headersChanged = true;
        return rebuildStructured(f, ps, new Map([[pname, encodeParam(pname, newName, style)]]), ent.eol);
      });
    }
  }

  const type = info.type;
  const name = info.fileName ?? '';
  const ext = extOf(name);
  const partLabel = name || loc || 'body';
  const isAttachment = info.disposition === 'attachment' || !!info.fileName;
  const remove = () => {
    issue(w, 'warn', 'attachment-removed', 'An attachment was removed: it cannot be checked', partLabel);
    return write ? '' : null;
  };
  if (!['', '7bit', '8bit', 'binary', 'base64', 'quoted-printable'].includes(info.cte) ||
      (info.cte === 'base64' && !isCleanBase64(ent.body))) {
    if (removable && isAttachment) return remove();
    throw new SkipFileError('corrupt', 'Unsupported or damaged mail transfer encoding');
  }

  let newBody: string | null = null;
  const setCte = (cte: string) => {
    if (cte === info.cte) return;
    const f = findField(fields, 'Content-Transfer-Encoding');
    const nf: HeaderField = { name: 'Content-Transfer-Encoding', raw: `Content-Transfer-Encoding: ${cte}` };
    fields = f ? fields.map((x) => (x === f ? nf : x)) : [...fields, nf];
    headersChanged = true;
  };
  const setCharset = (charset: string) => {
    const f = findField(fields, 'Content-Type');
    if (!f) {
      fields = [...fields, { name: 'Content-Type', raw: `Content-Type: ${type}; charset=${charset}` }];
    } else {
      const ps = parseStructured(headerValue(f));
      const has = ps.params.some((p) => p.name === 'charset');
      const nf = has
        ? rebuildStructured(f, ps, new Map([['charset', `charset=${charset}`]]), ent.eol)
        : { name: f.name, raw: f.raw + `;${ent.eol}\tcharset=${charset}` };
      fields = fields.map((x) => (x === f ? nf : x));
    }
    headersChanged = true;
  };

  if (ext === 'antasar') {
    if (removable) return remove();
    throw new SkipFileError('unsupported', 'A recovery key cannot be included in a masked copy');
  }
  if (type === 'multipart/encrypted' || /^application\/(x-)?pkcs7-mime$/.test(type) || type === 'application/pgp-encrypted') {
    throw new SkipFileError('encrypted', 'The mail is encrypted or opaque-signed');
  }

  if (type.startsWith('multipart/')) {
    const mp = info.boundary ? splitMultipart(ent.body, info.boundary) : null;
    // A missing close delimiter ends the last part at the end of the mail, as mail programs read it.
    // Never pass undecoded MIME through the plain text handler. A multipart with no body at all (the returned
    // headers in a bounce) has nothing in it.
    if (!mp || !mp.parts.length) {
      if (ent.body.trim()) throw new SkipFileError('corrupt', 'Missing or incomplete mail boundary');
    } else if (type === 'multipart/signed') {
      return unwrapSigned(ent, fields, mp, loc, w, depth);
    } else {
      const childDefault = type === 'multipart/digest' ? 'message/rfc822' : 'text/plain';
      let any = false;
      // preamble and epilogue are rarely shown, but can hold text
      const pre = rewriteLoose(mp.preamble, `${loc}preamble`, w);
      if (pre !== null) {
        mp.preamble = pre;
        any = true;
      }
      const kept: Multipart['parts'] = [];
      for (let k = 0; k < mp.parts.length; k++) {
        const p = mp.parts[k]!;
        const r = await processEntity(p.content, `${loc}${k + 1}/`, w, depth + 1, childDefault, true);
        if (r !== null && r !== p.content) {
          p.content = r;
          any = true;
        }
        if (r !== '') kept.push(p);
      }
      if (kept.length !== mp.parts.length) {
        // Drop the entire MIME part, including its delimiter, without leaving a phantom attachment.
        const first = mp.parts[0]!.delim;
        if (!kept.length) kept.push({ delim: first, content: 'Content-Type: text/plain' + ent.eol + ent.eol });
        kept[0]!.delim = first;
        mp.parts = kept;
      }
      if (mp.closed) {
        const delimEnd = mp.tail.indexOf('\n', mp.tail.indexOf('--')) + 1; // the tail starts with the line break before the close delimiter
        if (delimEnd > 0) {
          const epi = rewriteLoose(mp.tail.slice(delimEnd), `${loc}epilogue`, w);
          if (epi !== null) {
            mp.tail = mp.tail.slice(0, delimEnd) + epi;
            any = true;
          }
        }
      }
      if (any) newBody = joinMultipart(mp);
    }
  } else if (type === 'message/rfc822' || type === 'message/global') {
    const bytes = decodeCte(ent.body, info.cte);
    const inner = bytesToBinary(bytes);
    let r: string | null;
    try {
      r = await processEntity(inner, `${loc}msg/`, w, depth + 1);
    } catch (e) {
      // an attached mail that is encrypted or damaged goes, the mail around it stays
      if (removable && (e instanceof SkipFileError || e instanceof UnsupportedPartError)) return remove();
      throw e;
    }
    if (r !== null && write) {
      // a message part may not be quoted-printable or base64 (RFC 2046); 8bit carries the new letters
      const plain = info.cte === '7bit' || info.cte === '';
      const enc = plain ? { body: r, cte: /[\x80-\xff]/.test(r) ? '8bit' : info.cte } : encodeCte(binaryToBytes(r), info.cte, ent.eol, true, ent.body);
      setCte(enc.cte);
      newBody = enc.body;
    }
  } else if (type === 'text/rfc822-headers') {
    const r = await processEntity(ent.body + (ent.body.endsWith('\n') ? '' : ent.eol), `${loc}headers/`, w, depth + 1);
    if (r !== null && write) newBody = r;
  } else if (type === 'application/ms-tnef' || type === 'application/vnd.ms-tnef' || name.toLowerCase() === 'winmail.dat') {
    issue(w, 'fail', 'tnef', 'TNEF attachment (winmail.dat) cannot be masked', partLabel);
  } else if (/^application\/(x-)?pkcs7-signature$/.test(type) || type === 'application/pgp-signature') {
    // a detached signature outside multipart/signed: drop its content
    if (write) {
      w.dropped.push(partLabel);
      return '';
    }
  } else {
    const isBodyText = (type === 'text/plain' || type === 'text/html' || type === 'text/enriched') && !isAttachment;
    if (isBodyText) {
      newBody = rewriteTextBody(ent.body, info, `${loc}${type === 'text/html' ? 'html' : 'body'}`, w, type, setCharset, setCte);
    } else if (LINE_TYPES.has(type) && !isAttachment) {
      newBody = rewriteTextBody(ent.body, info, `${loc}text`, w, type, setCharset, setCte);
    } else if (type.startsWith('message/') && type !== 'message/delivery-status' && type !== 'message/disposition-notification') {
      if (removable) return remove();
      issue(w, 'fail', 'unsupported-part', `Unsupported mail part ${type}`, partLabel);
    } else if (type === 'message/delivery-status' || type === 'message/disposition-notification') {
      newBody = rewriteTextBody(ent.body, info, `${loc}text`, w, 'text/plain', setCharset, setCte);
    } else if (!CSV_EXT.has(ext) && (type === 'text/plain' || type === 'text/html') && info.charset && isKnownCharset(info.charset) && !/^(?:utf-8|us-ascii|windows-1252|iso-8859-1)$/.test(info.charset)) {
      // a text attachment in another code page (iso-8859-2): the file handlers would read it as windows-1252
      newBody = rewriteTextBody(ent.body, info, `${loc}text`, w, type, setCharset, setCte);
    } else {
      // An export may have a generic or missing filename. Keep its display name in
      // both MIME headers, but use the declared type to choose a structured reader.
      const suffix = MIME_EXT[type];
      const table = CSV_EXT.has(ext) || (suffix && CSV_EXT.has(suffix));
      const generic = !ext || ext === 'bin' || ext === 'dat' || ext === 'txt';
      const recName = name && (!generic || !suffix) ? name : `${name || 'attachment'}.${suffix ?? 'bin'}`;
      const bytes = decodeCte(ent.body, info.cte);
      let result: Uint8Array | null;
      try {
        // The CSV reader expects UTF-8, Windows-1252 or UTF-16. Transcode a declared
        // legacy charset before parsing and restore it after quoting the changed cells.
        const cs = table && info.charset && !/^utf-(8|16(le|be)?)$/.test(info.charset) ? info.charset : undefined;
        if (cs && !isKnownCharset(cs)) throw new SkipFileError('unsupported', 'Unknown attachment charset');
        let input = bytes;
        if (cs) {
          try {
            input = new TextEncoder().encode(new TextDecoder(cs, { fatal: true }).decode(bytes));
          } catch {
            throw new SkipFileError('unsupported', 'Attachment text does not match its charset');
          }
        }
        result = await ctx.recurse(recName, input, removable);
        if (result && cs) {
          if (result === input) result = bytes;
          else {
            const encoded = encodeCharset(new TextDecoder().decode(result), cs);
            if (encoded) result = encoded;
            else setCharset('utf-8');
          }
        }
      } catch (e) {
        // An attachment that does not open, or that a reader fails on, is removed: the mail is saved without it.
        if (!removable) throw e;
        return remove();
      }
      if (result) {
        if (write && !sameBytes(result, bytes)) {
          // Treat attachments as binary even under text/*: quoted-printable must
          // preserve embedded CR/LF bytes and not normalise them to the mail's EOL.
          const enc = encodeCte(result, info.cte, ent.eol, false, ent.body);
          setCte(enc.cte);
          newBody = enc.body;
        }
      } else if (table || (ctx.blankImages && type.startsWith('image/'))) {
        if (removable) return remove();
        throw new SkipFileError('unsupported', 'Cannot safely read this mail part');
      } else if (type.startsWith('image/')) {
        issue(w, 'info', IMAGE_NOT_CHECKED, 'Image attachment copied, not checked', recName);
      } else if (type.startsWith('text/') || TEXT_EXT.has(ext) || type === 'application/json' || type === 'application/xml' || LINE_TYPES.has(type)) {
        const t = ext === 'html' || ext === 'htm' ? 'text/html' : LINE_EXT.has(ext) || LINE_TYPES.has(type) ? 'text/calendar' : type === 'text/html' ? 'text/html' : 'text/plain';
        newBody = rewriteTextBody(ent.body, info, `${loc}text`, w, t, setCharset, setCte);
      } else if (removable) {
        return remove();
      } else {
        issue(w, 'fail', 'unsupported-attachment', `No handler for attachment ${recName} (${type})`, recName);
      }
    }
  }

  if (!write) return null;
  if (!headersChanged && newBody === null) return null;
  if (newBody !== null && fields.some((f) => /^content-(length|md5)$/i.test(f.name))) {
    fields = fields.filter((f) => !/^content-(length|md5)$/i.test(f.name));
    headersChanged = true;
  }
  const headerText = headersChanged ? fieldsText(fields, ent.eol) : ent.headerText;
  return headerText + (ent.sep || (newBody !== null && newBody !== '' ? ent.eol : '')) + (newBody ?? ent.body);
}

/** Replaces a multipart/signed entity by its signed content: the signature (with certificates) is dropped. */
async function unwrapSigned(ent: MimeEntity, fields: HeaderField[], mp: Multipart, loc: string, w: Walk, depth: number): Promise<string | null> {
  const first = mp.parts[0]!;
  const r = await processEntity(first.content, `${loc}1/`, w, depth + 1);
  // the signature part is not scanned: it is removed
  if (w.ctx.mode !== 'write') return null;
  w.dropped.push(loc || 'message');
  issue(w, 'info', 'signature-removed', 'Digital signature removed (it would be invalid after masking)', loc || undefined);
  const child = parseEntity(r ?? first.content);
  const isContent = (f: HeaderField) => /^content-/i.test(f.name) || f.name.toLowerCase() === 'mime-version';
  const outer = fields.filter((f) => !/^content-(type|transfer-encoding|disposition|description)$/i.test(f.name));
  const inner = child.fields.filter((f) => isContent(f) && f.name.toLowerCase() !== 'mime-version');
  const all = [...outer, ...inner];
  return fieldsText(all, ent.eol) + (child.sep || ent.eol) + child.body + (child.body.endsWith('\n') ? '' : ent.eol);
}

/**
 * Segments a text body (plain, HTML, line-based) and writes it back in its charset and transfer encoding.
 * Returns the new body or null.
 */
function rewriteTextBody(
  body: string,
  info: PartInfo,
  loc: string,
  w: Walk,
  type: string,
  setCharset: (cs: string) => void,
  setCte: (cte: string) => void,
): string | null {
  const bytes = decodeCte(body, info.cte);
  const write = w.ctx.mode === 'write';
  // charset: declared, else <meta> for HTML, else BOM / UTF-8 sniffing
  let charset = info.charset && isKnownCharset(info.charset) ? info.charset : undefined;
  // "utf-8" on bytes that are no UTF-8 (a Windows-1252 text sent as UTF-8): read as the final check reads them
  if (charset === 'utf-8' && !isValidUtf8(bytes)) charset = undefined;
  if (!charset && type === 'text/html') {
    const meta = sniffHtmlCharset(bytesToBinary(bytes.subarray(0, 4096)));
    if (meta && isKnownCharset(meta)) charset = normCharset(meta);
  }
  let text: string;
  let bom: { enc: Parameters<typeof encodeString>[1]; on: boolean } | undefined;
  if (charset) text = decodeCharset(bytes, charset);
  else {
    const d = decodeBytes(bytes);
    text = d.text;
    bom = { enc: d.encoding, on: d.bom };
  }
  const limits: SegmentContext['limits'] | undefined =
    charset === 'windows-1252' || charset === 'iso-8859-1' || charset === 'iso-8859-15' ? { charset: 'cp1252' } : undefined;

  let newText: string | undefined;
  if (type === 'text/html') {
    let html = text;
    if (/data:image\//i.test(text)) {
      // with images removed, a PNG, JPEG or GIF written into the HTML is blanked like an attached one;
      // any other picture there (SVG, WebP) is reported, and the file left out
      if (w.ctx.blankImages) html = text.replace(INLINE_RASTER, (_m, sub: string) => `data:image/${sub};base64,${BLANK_INLINE[sub.toLowerCase()]}`);
      if (!w.ctx.blankImages || /data:image\//i.test(html.replace(INLINE_RASTER, ''))) issue(w, 'info', IMAGE_NOT_CHECKED, 'Inline images in the email were not checked', loc);
      else issue(w, 'info', 'image-blanked', 'Inline images in the email were replaced with blank images', loc);
    }
    const cs = charset ?? (bom ? bom.enc : 'utf-8');
    newText = rewriteHtml(html, {
      loc,
      rewrite: w.ctx.rewrite,
      canEncode: (ch) => encodeCharset(ch, cs) !== null,
    }) ?? (html === text ? undefined : html);
  } else {
    const blocks = type === 'text/calendar' ? unfoldedLines(text) : plainTextBlocks(text);
    const all: Edit[] = [];
    blocks.forEach((b, k) => {
      const ctx: SegmentContext = { kind: 'paragraph' };
      if (limits) ctx.limits = limits;
      const edits = w.ctx.rewrite({ text: b.text, loc: `${loc}#p${k}`, ctx });
      if (edits?.length) for (const e of nodeEdits(b, edits).get(0) ?? []) all.push(e);
    });
    if (all.length) newText = applyNodeEdits(text, all.sort((a, b) => a.start - b.start));
  }
  if (!write || newText === undefined || newText === text) return null;

  let out: Uint8Array | null;
  if (charset) {
    out = encodeCharset(newText, charset);
    if (!out) {
      // the declared charset cannot hold the new text: switch the part to UTF-8
      out = new TextEncoder().encode(type === 'text/html' ? newText.replace(/(<meta[^>]+charset\s*=\s*["']?)[A-Za-z0-9_.:-]+/i, '$1utf-8') : newText);
      setCharset('utf-8');
    }
  } else if (bom) {
    out = encodeString(newText, bom.enc, bom.on);
    // "unknown-8bit", "x-unknown": the part is written in what it was read as, and says so
    if (info.charset && bom.enc !== 'utf-16le' && bom.enc !== 'utf-16be') setCharset(bom.enc);
    if (bom.enc === 'windows-1252' && new TextDecoder('windows-1252').decode(out) !== newText) {
      out = new TextEncoder().encode(newText);
      setCharset('utf-8');
    } else if (bom.enc === 'utf-8' && !bom.on && /[^\x00-\x7f]/.test(newText) && !/[^\x00-\x7f]/.test(text)) {
      setCharset('utf-8'); // was undeclared ASCII
    }
  } else out = new TextEncoder().encode(newText);
  const enc = encodeCte(out, info.cte, /\r\n/.test(body) ? '\r\n' : '\n', true, body);
  setCte(enc.cte);
  return enc.body;
}

// ---- verify -------------------------------------------------------------------------------------------------

function verifyEntity(raw: string, path: string, problems: string[], depth: number, defaultType = 'text/plain'): void {
  if (depth > MAX_DEPTH) {
    problems.push(`${path}: nested too deeply`);
    return;
  }
  const ent = parseEntity(raw);
  const info = partInfo(ent.fields, defaultType);
  if (info.type.startsWith('multipart/')) {
    if (!ent.body.trim()) return;
    if (!info.boundary) {
      problems.push(`${path || 'message'}: multipart without boundary`);
      return;
    }
    const mp = splitMultipart(ent.body, info.boundary);
    if (!mp || mp.parts.length === 0) {
      problems.push(`${path || 'message'}: boundary not found`);
      return;
    }
    const childDefault = info.type === 'multipart/digest' ? 'message/rfc822' : 'text/plain';
    mp.parts.forEach((p, k) => verifyEntity(p.content, `${path}${k + 1}/`, problems, depth + 1, childDefault));
    return;
  }
  if (info.cte === 'base64' && !isCleanBase64(ent.body)) problems.push(`${path || 'body'}: invalid base64`);
  if (info.type === 'message/rfc822' || info.type === 'message/global') {
    verifyEntity(bytesToBinary(decodeCte(ent.body, info.cte)), `${path}msg/`, problems, depth + 1);
    return;
  }
  // A charset the browser does not know ("unknown-8bit"), or UTF-8 bytes that are none, stay as the mail had
  // them: a part the masker changes is written in the charset it was read in, and says so (rewriteTextBody).
}

// ---- handler ------------------------------------------------------------------------------------------------

/** Text outside the parts of a multipart (preamble, epilogue), raw bytes as a binary string. */
function rewriteLoose(raw: string, loc: string, w: Walk): string | null {
  if (!/[A-Za-z\x80-\xff]{2}/.test(raw)) return null;
  const bytes = binaryToBytes(raw);
  const charset = isValidUtf8(bytes) ? 'utf-8' : 'windows-1252';
  const text = decodeCharset(bytes, charset);
  const all: Edit[] = [];
  plainTextBlocks(text).forEach((b, k) => {
    const edits = w.ctx.rewrite({ text: b.text, loc: `${loc}#p${k}`, ctx: { kind: 'text', field: loc.endsWith('preamble') ? 'preamble' : loc.endsWith('/from') ? 'mbox-from' : 'epilogue' } });
    if (edits?.length) for (const e of nodeEdits(b, edits).get(0) ?? []) all.push(e);
  });
  if (!all.length || w.ctx.mode !== 'write') return null;
  const next = applyNodeEdits(text, all.sort((a, b) => a.start - b.start));
  if (next === text) return null;
  return bytesToBinary(encodeCharset(next, charset) ?? new TextEncoder().encode(next));
}

function looksLikeMail(head: Uint8Array): boolean {
  const s = bytesToBinary(head.subarray(0, 4096));
  if (!/^(From [^\r\n]*\r?\n)?[A-Za-z0-9-]+:[^\r\n]*\r?\n/.test(s)) return false;
  const names = s.match(/^(from|to|subject|date|received|message-id|mime-version|return-path|delivered-to|content-type|x-[a-z-]+):/gim);
  return !!names && new Set(names.map((n) => n.toLowerCase())).size >= 2;
}

async function processMessage(raw: string, loc: string, w: Walk): Promise<string | null> {
  if (!/^[\s\S]{0,4096}?:/.test(raw) && !raw.startsWith('\n') && !raw.startsWith('\r\n')) throw new SkipFileError('not a mail', 'No mail headers found');
  return processEntity(raw, loc, w, 0);
}

/**
 * One mail, an Apple Mail .emlx (byte count, mail, property list) or an mbox (mails after "From " lines).
 * The "From " line carries the sender's address, so it is masked as text.
 */
async function processMailFile(raw: string, w: Walk): Promise<string | null> {
  const emlx = /^(\d+)[ \t]*\r?\n/.exec(raw);
  if (emlx) {
    const start = emlx[0].length;
    const end = start + Number(emlx[1]);
    if (end > raw.length) throw new SkipFileError('corrupt', 'The mail is shorter than its .emlx length');
    const msg = raw.slice(start, end);
    const out = await processMessage(msg, '', w);
    if (out === null || out === msg) return null;
    return `${out.length}${raw.slice(emlx[1]!.length, start)}${out}${raw.slice(end)}`;
  }
  if (!raw.startsWith('From ')) return processMessage(raw, '', w);
  const starts = [0];
  for (const m of raw.matchAll(/\r?\n\r?\nFrom [^\r\n]*\r?\n/g)) starts.push(m.index + m[0].indexOf('From '));
  let changed = false;
  const parts: string[] = [];
  for (let k = 0; k < starts.length; k++) {
    const chunk = raw.slice(starts[k], starts[k + 1] ?? raw.length);
    const eol = chunk.indexOf('\n') + 1;
    const fromLine = rewriteLoose(chunk.slice(0, eol), `m${k}/from`, w);
    // the blank line before the next "From " line separates the mails and stays outside them
    const gap = k + 1 < starts.length ? /\r?\n$/.exec(chunk)![0] : '';
    const msg = chunk.slice(eol, chunk.length - gap.length);
    const out = await processMessage(msg, starts.length > 1 ? `m${k}/` : '', w);
    if (fromLine !== null || (out !== null && out !== msg)) changed = true;
    parts.push((fromLine ?? chunk.slice(0, eol)) + (out ?? msg) + gap);
  }
  return changed ? parts.join('') : null;
}

export const emlHandler: FormatHandler = {
  id: 'eml',
  accepts(name, head) {
    if (startsWithBytes(head, CFB_MAGIC)) return false;
    const ext = extOf(name);
    if (ext === 'eml' || ext === 'mbox' || ext === 'emlx' || ext === 'mht' || ext === 'mhtml') return true;
    if (ext === '' || ext === 'msg' || ext === 'mime') return looksLikeMail(head);
    return false;
  },
  async process(input, ctx) {
    const raw = bytesToBinary(input);
    const w: Walk = { ctx, dropped: [] };
    const out = await processMailFile(raw, w);
    if (ctx.mode !== 'write' || out === null || out === raw) return input;
    return binaryToBytes(out);
  },
  async verify(output) {
    const problems: string[] = [];
    const all = bytesToBinary(output);
    const emlx = /^(\d+)[ \t]*\r?\n/.exec(all);
    const mails = emlx
      ? [all.slice(emlx[0].length, emlx[0].length + Number(emlx[1]))]
      : all.startsWith('From ')
        ? all.split(/\r?\n\r?\n(?=From [^\r\n]*\r?\n)/).map((m) => m.slice(m.indexOf('\n') + 1))
        : [all];
    for (const raw of mails) {
      const ent = parseEntity(raw);
      if (!ent.fields.some((f) => f.name)) problems.push('no header fields');
      verifyEntity(raw, '', problems, 0);
    }
    const r: VerifyResult = { ok: problems.length === 0, problems };
    return r;
  },
};

