// A small ZIP reader and writer for Office packages. Unchanged entries are copied with their
// compressed bytes as read, so a part we do not touch stays byte-identical in the output.

import { deflateSync, inflateSync } from 'fflate';
import { SkipFileError } from '../../types.ts';

export interface ZipEntry {
  /** Entry name as decoded (UTF-8 when flagged, else CP437 treated as Latin-1). */
  name: string;
  nameBytes: Uint8Array;
  method: number;
  flags: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  size: number;
  externalAttrs: number;
  versionMadeBy: number;
  /** Compressed bytes as stored in the input. Undefined once the entry was replaced. */
  raw?: Uint8Array;
  /** Uncompressed bytes, set by inflate() or by a replacement. */
  data?: Uint8Array;
  /** True when data replaced the original content. */
  changed: boolean;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOC = 0x07064b50;

export function isZip(head: Uint8Array): boolean {
  return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
}

/** OLE compound file: password-protected Office files are stored this way. */
export function isCompoundFile(head: Uint8Array): boolean {
  const sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return head.length >= 8 && sig.every((b, i) => head[i] === b);
}

/** Reads the central directory. Throws SkipFileError('corrupt') when the archive cannot be read. */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const corrupt = (why: string) => new SkipFileError('corrupt', `ZIP container is damaged: ${why}`);
  if (bytes.length < 22) throw corrupt('too short');
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw corrupt('no end of central directory');
  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && dv.getUint32(loc, true) === SIG_EOCD64_LOC) {
      const off = Number(dv.getBigUint64(loc + 8, true));
      if (off + 56 <= bytes.length && dv.getUint32(off, true) === SIG_EOCD64) {
        count = Number(dv.getBigUint64(off + 32, true));
        cdSize = Number(dv.getBigUint64(off + 40, true));
        cdOffset = Number(dv.getBigUint64(off + 48, true));
      }
    }
  }
  // Some writers put data before the archive (self-extractors) or get offsets wrong: fall back to the
  // central directory position implied by the EOCD record.
  let shift = 0;
  if (cdOffset + cdSize !== eocd && eocd - cdSize >= 0 && dv.getUint32(eocd - cdSize, true) === SIG_CENTRAL) {
    shift = eocd - cdSize - cdOffset;
  }
  const entries: ZipEntry[] = [];
  let p = cdOffset + shift;
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== SIG_CENTRAL) throw corrupt('bad central directory');
    const versionMadeBy = dv.getUint16(p + 4, true);
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const time = dv.getUint16(p + 12, true);
    const date = dv.getUint16(p + 14, true);
    const crc = dv.getUint32(p + 16, true);
    let compressedSize = dv.getUint32(p + 20, true);
    let size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const externalAttrs = dv.getUint32(p + 38, true);
    let localOffset = dv.getUint32(p + 42, true);
    const nameBytes = bytes.slice(p + 46, p + 46 + nameLen);
    // Zip64 extra field
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = dv.getUint16(e, true);
      const len = dv.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff && q + 8 <= e + 4 + len) {
          size = Number(dv.getBigUint64(q, true));
          q += 8;
        }
        if (compressedSize === 0xffffffff && q + 8 <= e + 4 + len) {
          compressedSize = Number(dv.getBigUint64(q, true));
          q += 8;
        }
        if (localOffset === 0xffffffff && q + 8 <= e + 4 + len) localOffset = Number(dv.getBigUint64(q, true));
      }
      e += 4 + len;
    }
    p = eEnd + commentLen;
    const name = decodeName(nameBytes, (flags & 0x800) !== 0);
    if (flags & 0x1) throw new SkipFileError('encrypted', `The ZIP entry ${name} is encrypted`);
    const lo = localOffset + shift;
    if (lo + 30 > bytes.length || dv.getUint32(lo, true) !== SIG_LOCAL) throw corrupt(`bad local header for ${name}`);
    const dataStart = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
    if (dataStart + compressedSize > bytes.length) throw corrupt(`truncated entry ${name}`);
    entries.push({
      name,
      nameBytes,
      method,
      flags,
      time,
      date,
      crc,
      compressedSize,
      size,
      externalAttrs,
      versionMadeBy,
      raw: bytes.subarray(dataStart, dataStart + compressedSize),
      changed: false,
    });
  }
  return entries;
}

function decodeName(b: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) return new TextDecoder('utf-8').decode(b);
  let ascii = true;
  for (const c of b) if (c >= 0x80) ascii = false;
  if (ascii) return String.fromCharCode(...b);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('windows-1252').decode(b);
  }
}

/** Uncompressed content of an entry. */
export function inflateEntry(e: ZipEntry): Uint8Array {
  if (e.data) return e.data;
  const raw = e.raw!;
  if (e.method === 0) e.data = raw;
  else if (e.method === 8) {
    try {
      e.data = inflateSync(raw, e.size > 0 ? { out: new Uint8Array(e.size) } : undefined);
    } catch (err) {
      throw new SkipFileError('corrupt', `Cannot decompress ${e.name}: ${(err as Error).message}`);
    }
  } else throw new SkipFileError('corrupt', `Unsupported compression method ${e.method} in ${e.name}`);
  return e.data;
}

export function replaceEntry(e: ZipEntry, data: Uint8Array): void {
  e.data = data;
  e.changed = true;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Writes the entries in the given order. Unchanged entries keep their compressed bytes. */
export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  interface Out {
    e: ZipEntry;
    body: Uint8Array;
    crc: number;
    size: number;
    method: number;
    flags: number;
    offset: number;
  }
  const outs: Out[] = [];
  let offset = 0;
  for (const e of entries) {
    let body: Uint8Array;
    let crc: number;
    let size: number;
    let method = e.method;
    if (!e.changed && e.raw) {
      body = e.raw;
      crc = e.crc;
      size = e.size;
    } else {
      const data = e.data ?? new Uint8Array(0);
      crc = crc32(data);
      size = data.length;
      if (method === 0) body = data;
      else {
        method = 8;
        body = deflateSync(data, { level: 6 });
      }
    }
    // Sizes go into the local header, so no data descriptor; keep the UTF-8 flag and deflate options.
    const flags = e.flags & 0x0806;
    if (body.length >= 0xffffffff || size >= 0xffffffff || offset >= 0xffffffff) {
      throw new SkipFileError('too-large', 'Office packages above 4 GB are not supported');
    }
    outs.push({ e, body, crc, size, method, flags, offset });
    offset += 30 + e.nameBytes.length + body.length;
  }
  const cdStart = offset;
  let cdSize = 0;
  for (const o of outs) cdSize += 46 + o.e.nameBytes.length;
  const total = cdStart + cdSize + 22;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let p = 0;
  for (const o of outs) {
    const version = o.method === 8 ? 20 : 10;
    dv.setUint32(p, SIG_LOCAL, true);
    dv.setUint16(p + 4, version, true);
    dv.setUint16(p + 6, o.flags, true);
    dv.setUint16(p + 8, o.method, true);
    dv.setUint16(p + 10, o.e.time, true);
    dv.setUint16(p + 12, o.e.date, true);
    dv.setUint32(p + 14, o.crc, true);
    dv.setUint32(p + 18, o.body.length, true);
    dv.setUint32(p + 22, o.size, true);
    dv.setUint16(p + 26, o.e.nameBytes.length, true);
    dv.setUint16(p + 28, 0, true);
    out.set(o.e.nameBytes, p + 30);
    out.set(o.body, p + 30 + o.e.nameBytes.length);
    p += 30 + o.e.nameBytes.length + o.body.length;
  }
  for (const o of outs) {
    const version = o.method === 8 ? 20 : 10;
    dv.setUint32(p, SIG_CENTRAL, true);
    dv.setUint16(p + 4, (o.e.versionMadeBy & 0xff00) | Math.max(version, o.e.versionMadeBy & 0xff), true);
    dv.setUint16(p + 6, version, true);
    dv.setUint16(p + 8, o.flags, true);
    dv.setUint16(p + 10, o.method, true);
    dv.setUint16(p + 12, o.e.time, true);
    dv.setUint16(p + 14, o.e.date, true);
    dv.setUint32(p + 16, o.crc, true);
    dv.setUint32(p + 20, o.body.length, true);
    dv.setUint32(p + 24, o.size, true);
    dv.setUint16(p + 28, o.e.nameBytes.length, true);
    dv.setUint16(p + 30, 0, true);
    dv.setUint16(p + 32, 0, true);
    dv.setUint16(p + 34, 0, true);
    dv.setUint16(p + 36, 0, true);
    dv.setUint32(p + 38, o.e.externalAttrs, true);
    dv.setUint32(p + 42, o.offset, true);
    out.set(o.e.nameBytes, p + 46);
    p += 46 + o.e.nameBytes.length;
  }
  if (outs.length > 0xffff) throw new SkipFileError('too-large', 'Too many parts in the package');
  dv.setUint32(p, SIG_EOCD, true);
  dv.setUint16(p + 4, 0, true);
  dv.setUint16(p + 6, 0, true);
  dv.setUint16(p + 8, outs.length, true);
  dv.setUint16(p + 10, outs.length, true);
  dv.setUint32(p + 12, cdSize, true);
  dv.setUint32(p + 16, cdStart, true);
  dv.setUint16(p + 20, 0, true);
  return out;
}

/** Builds a new entry for tests and generated parts. */
export function newEntry(name: string, data: Uint8Array, method = 8): ZipEntry {
  const nameBytes = new TextEncoder().encode(name);
  const ascii = nameBytes.length === name.length;
  return {
    name,
    nameBytes,
    method,
    flags: ascii ? 0 : 0x800,
    time: 0,
    date: (2020 - 1980) << 9 | (1 << 5) | 1,
    crc: 0,
    compressedSize: 0,
    size: data.length,
    externalAttrs: 0,
    versionMadeBy: 20,
    data,
    changed: true,
  };
}
