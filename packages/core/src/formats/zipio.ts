// The one ZIP reader and writer, for ZIP archives and Office packages alike: zip-bomb limits, CRC
// check on every inflated entry, and a writer that keeps entry order, times, attributes, extra
// fields and unchanged entries' compressed bytes exactly.

import { deflateSync, inflateSync } from 'fflate';
import { SkipFileError } from '../types.ts';
import { fromUtf8, utf8 } from './encoding.ts';

/** Limits against zip bombs. */
export const ZIP_LIMITS = {
  /** Sum of the uncompressed sizes of all entries. */
  maxTotal: 1024 * 1024 * 1024,
  maxEntries: 20_000,
  /**
   * An archive that expands to more than ratioMinTotal and to more than maxRatio times its compressed
   * size counts as a bomb. Per archive, not per entry: one EMF drawing packs 600 to 1 and is harmless
   * in a 3 MB slide deck.
   */
  maxRatio: 200,
  ratioMinTotal: 100 * 1024 * 1024,
};

export interface ZipEntry {
  name: string;
  rawName: Uint8Array;
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  usize: number;
  internalAttr: number;
  externalAttr: number;
  localOffset: number;
  centralExtra: Uint8Array;
  localExtra: Uint8Array;
  comment: Uint8Array;
  /** Compressed data as stored. */
  data: Uint8Array;
  /** The stored name was replaced by the one in its Unicode Path field: the archive must be written anew. */
  renamed?: true;
}

export interface ZipArchive {
  entries: ZipEntry[];
  comment: Uint8Array;
}

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) + u32(b, o + 4) * 0x100000000;

const corrupt = (msg: string): never => {
  throw new SkipFileError('zip-corrupt', `Corrupt ZIP: ${msg}`);
};

// CP437, the default code page of ZIP names without the UTF-8 flag (0x80-0xFF).
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function decodeName(raw: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag || raw.every((b) => b < 0x80)) return fromUtf8(raw);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    let s = '';
    for (const b of raw) s += b < 0x80 ? String.fromCharCode(b) : CP437[b - 0x80]!;
    return s;
  }
}

/** The name in a valid Unicode Path extra field (0x7075, version 1, CRC of the stored name). */
function unicodePath(extra: Uint8Array, rawName: Uint8Array): string | undefined {
  for (let i = 0; i + 4 <= extra.length; i += 4 + u16(extra, i + 2)) {
    const len = u16(extra, i + 2);
    if (u16(extra, i) !== 0x7075 || len < 5 || i + 4 + len > extra.length || extra[i + 4] !== 1) continue;
    if (u32(extra, i + 5) !== crc32(rawName)) return undefined;
    return fromUtf8(extra.subarray(i + 9, i + 4 + len));
  }
  return undefined;
}

/** Removes extra fields by header id. */
export function stripExtra(extra: Uint8Array, ids: readonly number[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let i = 0;
  while (i + 4 <= extra.length) {
    const id = u16(extra, i);
    const len = u16(extra, i + 2);
    if (!ids.includes(id)) parts.push(extra.subarray(i, i + 4 + len));
    i += 4 + len;
  }
  return concat(parts);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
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

export function readZip(b: Uint8Array): ZipArchive {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) corrupt('no end of central directory');
  let count = u16(b, eocd + 10);
  let cdSize = u32(b, eocd + 12);
  let cdOffset = u32(b, eocd + 16);
  const comment = b.slice(eocd + 22, eocd + 22 + u16(b, eocd + 20));
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || u32(b, loc) !== 0x07064b50) corrupt('ZIP64 locator missing');
    const z = u64(b, loc + 8);
    if (u32(b, z) !== 0x06064b50) corrupt('ZIP64 end record missing');
    count = u64(b, z + 32);
    cdSize = u64(b, z + 40);
    cdOffset = u64(b, z + 48);
  }
  if (count > ZIP_LIMITS.maxEntries) throw new SkipFileError('zip-too-large', `ZIP with ${count} entries`);
  // Some writers put data before the archive (self-extractors) or get offsets wrong: fall back to the
  // central directory position implied by the end record.
  let shift = 0;
  if (cdOffset + cdSize !== eocd && eocd - cdSize >= 0 && u32(b, eocd - cdSize) === 0x02014b50) shift = eocd - cdSize - cdOffset;
  if (cdOffset + shift + cdSize > b.length) corrupt('central directory out of range');
  const entries: ZipEntry[] = [];
  let p = cdOffset + shift;
  let total = 0;
  let packed = 0;
  for (let k = 0; k < count; k++) {
    if (u32(b, p) !== 0x02014b50) corrupt('bad central directory entry');
    const nameLen = u16(b, p + 28);
    const extraLen = u16(b, p + 30);
    const commentLen = u16(b, p + 32);
    let flags = u16(b, p + 8);
    let rawName: Uint8Array = b.slice(p + 46, p + 46 + nameLen);
    let centralExtra: Uint8Array = b.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    let usize = u32(b, p + 24);
    let csize = u32(b, p + 20);
    let localOffset = u32(b, p + 42);
    if (p + 46 > b.length) corrupt('central directory out of range');
    // ZIP64 extended information: only the fields that overflowed are present, in this order.
    for (let i = 0; i + 4 <= centralExtra.length; ) {
      const id = u16(centralExtra, i);
      const len = u16(centralExtra, i + 2);
      if (id === 0x0001) {
        let o = i + 4;
        if (usize === 0xffffffff) (usize = u64(centralExtra, o)), (o += 8);
        if (csize === 0xffffffff) (csize = u64(centralExtra, o)), (o += 8);
        if (localOffset === 0xffffffff) localOffset = u64(centralExtra, o);
      }
      i += 4 + len;
    }
    localOffset += shift;
    const method = u16(b, p + 10);
    let name = decodeName(rawName, (flags & 0x800) !== 0);
    // Info-ZIP Unicode Path: the name 7-Zip, Python and POI show. One that differs from the stored name
    // becomes the stored name, so no reader sees a part under a name we did not check.
    const unicode = unicodePath(centralExtra, rawName);
    const renamed = unicode !== undefined && unicode !== name;
    if (renamed) {
      name = unicode;
      rawName = utf8(unicode);
      flags |= 0x800;
      centralExtra = stripExtra(centralExtra, [0x7075]);
    }
    if (flags & 0x1 || method === 99) throw new SkipFileError('zip-password', `ZIP entry ${name} is encrypted`);
    total += usize;
    packed += csize;
    if (total > ZIP_LIMITS.maxTotal) throw new SkipFileError('zip-too-large', 'ZIP expands to more than 1 GB');
    if (localOffset + 30 > b.length || u32(b, localOffset) !== 0x04034b50) corrupt(`bad local header for ${name}`);
    const lNameLen = u16(b, localOffset + 26);
    const lExtraLen = u16(b, localOffset + 28);
    const dataAt = localOffset + 30 + lNameLen + lExtraLen;
    if (dataAt + csize > b.length) corrupt(`data of ${name} out of range`);
    entries.push({
      name,
      rawName,
      versionMadeBy: u16(b, p + 4),
      versionNeeded: u16(b, p + 6),
      flags,
      method,
      time: u16(b, p + 12),
      date: u16(b, p + 14),
      crc: u32(b, p + 16),
      csize,
      usize,
      internalAttr: u16(b, p + 36),
      externalAttr: u32(b, p + 38),
      localOffset,
      centralExtra,
      localExtra: renamed ? stripExtra(b.slice(localOffset + 30 + lNameLen, dataAt), [0x7075]) : b.slice(localOffset + 30 + lNameLen, dataAt),
      comment: b.slice(p + 46 + nameLen + extraLen, p + 46 + nameLen + extraLen + commentLen),
      data: b.subarray(dataAt, dataAt + csize),
      ...(renamed ? { renamed: true as const } : {}),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const ratio = total / Math.max(packed, 1);
  if (total > ZIP_LIMITS.ratioMinTotal && ratio > ZIP_LIMITS.maxRatio) {
    throw new SkipFileError('zip-too-large', `ZIP expands ${Math.round(ratio)} times: a suspicious compression ratio`);
  }
  return { entries, comment };
}

/** The uncompressed content of an entry, checked against its size and CRC. */
export function entryBytes(e: ZipEntry): Uint8Array {
  let out: Uint8Array;
  if (e.usize === 0 && e.method !== 0) out = new Uint8Array(0);
  else if (e.method === 0) out = e.data;
  else if (e.method === 8) {
    try {
      out = inflateSync(e.data, { out: new Uint8Array(e.usize) });
    } catch (err) {
      return corrupt(`${e.name}: ${(err as Error).message}`);
    }
  } else throw new SkipFileError('zip-unsupported', `ZIP entry ${e.name} uses compression method ${e.method}`);
  if (out.length !== e.usize) corrupt(`${e.name} has the wrong size`);
  if (crc32(out) !== e.crc) corrupt(`${e.name} fails its checksum`);
  return out;
}

let CRC_TABLE: Uint32Array | undefined;
export function crc32(data: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The entry with new uncompressed content: compressed like the original (stored stays stored). */
export function withContent(e: ZipEntry, content: Uint8Array): ZipEntry {
  const method = e.method === 0 ? 0 : 8;
  const data = method === 0 ? content : deflateSync(content, { level: 6 });
  return { ...e, method, data, csize: data.length, usize: content.length, crc: crc32(content), versionNeeded: Math.max(e.versionNeeded, method === 8 ? 20 : 10) };
}

export function isZip(head: Uint8Array): boolean {
  return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
}

/** OLE compound file: password-protected Office files are stored this way. */
export function isCompoundFile(head: Uint8Array): boolean {
  const sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return head.length >= 8 && sig.every((x, i) => head[i] === x);
}

/** Writes entries in the given order. Entries keep their metadata; data must be the compressed bytes.
 * ZIP64 extra fields are dropped; archives that would need them are refused. */
export function writeZip(archive: ZipArchive): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of archive.entries) {
    const e = { ...entry, centralExtra: stripExtra(entry.centralExtra, [0x0001]), localExtra: stripExtra(entry.localExtra, [0x0001]) };
    if (e.csize > 0xfffffffe || e.usize > 0xfffffffe || offset > 0xfffffffe) throw new SkipFileError('zip-too-large', 'ZIP output over 4 GB');
    const flags = e.flags & ~0x8; // sizes go into the local header, no data descriptor
    const local = new Uint8Array(30 + e.rawName.length + e.localExtra.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, e.versionNeeded, true);
    dv.setUint16(6, flags, true);
    dv.setUint16(8, e.method, true);
    dv.setUint16(10, e.time, true);
    dv.setUint16(12, e.date, true);
    dv.setUint32(14, e.crc, true);
    dv.setUint32(18, e.csize, true);
    dv.setUint32(22, e.usize, true);
    dv.setUint16(26, e.rawName.length, true);
    dv.setUint16(28, e.localExtra.length, true);
    local.set(e.rawName, 30);
    local.set(e.localExtra, 30 + e.rawName.length);
    const cen = new Uint8Array(46 + e.rawName.length + e.centralExtra.length + e.comment.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, e.versionMadeBy, true);
    cv.setUint16(6, e.versionNeeded, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, e.method, true);
    cv.setUint16(12, e.time, true);
    cv.setUint16(14, e.date, true);
    cv.setUint32(16, e.crc, true);
    cv.setUint32(20, e.csize, true);
    cv.setUint32(24, e.usize, true);
    cv.setUint16(28, e.rawName.length, true);
    cv.setUint16(30, e.centralExtra.length, true);
    cv.setUint16(32, e.comment.length, true);
    cv.setUint16(36, e.internalAttr, true);
    cv.setUint32(38, e.externalAttr, true);
    cv.setUint32(42, offset, true);
    cen.set(e.rawName, 46);
    cen.set(e.centralExtra, 46 + e.rawName.length);
    cen.set(e.comment, 46 + e.rawName.length + e.centralExtra.length);
    parts.push(local, e.data);
    central.push(cen);
    offset += local.length + e.data.length;
  }
  const cd = concat(central);
  const end = new Uint8Array(22 + archive.comment.length);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, archive.entries.length, true);
  ev.setUint16(10, archive.entries.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, archive.comment.length, true);
  end.set(archive.comment, 22);
  return concat([...parts, cd, end]);
}

