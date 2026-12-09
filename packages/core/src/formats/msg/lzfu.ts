// Compressed RTF ([MS-OXRTFCP]): the LZ77 variant "LZFu" with a 4096-byte dictionary that starts with a
// fixed RTF prefix, and the uncompressed "MELA" form. The CRC is the plain CRC-32 table without pre- and
// post-inversion, over the bytes after the 16-byte header.

const PREFIX =
  '{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx';

const PREFIX_BYTES = (() => {
  const b = new Uint8Array(PREFIX.length);
  for (let i = 0; i < PREFIX.length; i++) b[i] = PREFIX.charCodeAt(i);
  return b;
})();

export const COMPRESSED = 0x75465a4c; // "LZFu"
export const UNCOMPRESSED = 0x414c454d; // "MELA"

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function rtfCrc(bytes: Uint8Array, from = 0, to = bytes.length): number {
  let crc = 0;
  for (let i = from; i < to; i++) crc = (CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  return crc >>> 0;
}

export interface DecompressedRtf {
  rtf: Uint8Array;
  type: 'LZFu' | 'MELA';
  /** CRC stored in the header and computed over the data; equal for a sound LZFu stream. */
  crcStored: number;
  crcComputed: number;
  rawSize: number;
}

function u32(b: Uint8Array, o: number): number {
  return ((b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0);
}

export class RtfCompressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RtfCompressionError';
  }
}

export function decompressRtf(data: Uint8Array): DecompressedRtf {
  if (data.length < 16) throw new RtfCompressionError('compressed RTF shorter than its header');
  const compSize = u32(data, 0);
  const rawSize = u32(data, 4);
  const type = u32(data, 8);
  const crcStored = u32(data, 12);
  const end = Math.min(data.length, compSize + 4);
  if (type === UNCOMPRESSED) {
    return { rtf: data.slice(16, Math.min(data.length, 16 + rawSize)), type: 'MELA', crcStored, crcComputed: crcStored, rawSize };
  }
  if (type !== COMPRESSED) throw new RtfCompressionError(`unknown compressed RTF type 0x${type.toString(16)}`);
  const crcComputed = rtfCrc(data, 16, end);
  const dict = new Uint8Array(4096);
  dict.set(PREFIX_BYTES);
  let wp = PREFIX_BYTES.length;
  const out = new Uint8Array(Math.max(rawSize, 16) + 32);
  let outBuf = out;
  let n = 0;
  const put = (b: number) => {
    if (n >= outBuf.length) {
      const bigger = new Uint8Array(outBuf.length * 2);
      bigger.set(outBuf);
      outBuf = bigger;
    }
    outBuf[n++] = b;
    dict[wp] = b;
    wp = (wp + 1) & 4095;
  };
  let i = 16;
  outer: while (i < end) {
    const control = data[i++]!;
    for (let bit = 0; bit < 8; bit++) {
      if (i >= end) break outer;
      if (control & (1 << bit)) {
        if (i + 1 >= end) break outer;
        const word = (data[i]! << 8) | data[i + 1]!;
        i += 2;
        const offset = word >> 4;
        const length = (word & 15) + 2;
        if (offset === wp) break outer; // end marker
        for (let k = 0; k < length; k++) put(dict[(offset + k) & 4095]!);
      } else put(data[i++]!);
    }
  }
  return { rtf: outBuf.slice(0, Math.min(n, rawSize || n)), type: 'LZFu', crcStored, crcComputed, rawSize };
}

function header(compSize: number, rawSize: number, type: number, crc: number): Uint8Array {
  const h = new Uint8Array(16);
  const put = (o: number, v: number) => {
    h[o] = v & 0xff;
    h[o + 1] = (v >>> 8) & 0xff;
    h[o + 2] = (v >>> 16) & 0xff;
    h[o + 3] = (v >>> 24) & 0xff;
  };
  put(0, compSize);
  put(4, rawSize);
  put(8, type);
  put(12, crc);
  return h;
}

/** Compresses RTF with LZFu: greedy longest match over the 4 KB window, using hash chains of 3-byte keys. */
export function compressRtf(rtf: Uint8Array): Uint8Array {
  const P = PREFIX_BYTES.length;
  const hist = new Uint8Array(P + rtf.length);
  hist.set(PREFIX_BYTES);
  hist.set(rtf, P);
  const total = hist.length;
  const body: number[] = [];
  const heads = new Map<number, number[]>();
  const key = (p: number) => (hist[p]! << 16) | (hist[p + 1]! << 8) | hist[p + 2]!;
  const remember = (p: number) => {
    if (p + 2 >= total) return;
    const k = key(p);
    let list = heads.get(k);
    if (!list) heads.set(k, (list = []));
    list.push(p);
    if (list.length > 64) list.shift();
  };
  for (let p = 0; p < P; p++) remember(p);
  let cur = P;
  while (cur <= total) {
    const ctrlAt = body.length;
    body.push(0);
    let control = 0;
    let bit = 0;
    for (; bit < 8; bit++) {
      if (cur >= total) {
        // end marker: a reference to the current write position
        const word = ((cur & 4095) << 4) | 0;
        body.push(word >> 8, word & 0xff);
        control |= 1 << bit;
        cur = total + 1;
        break;
      }
      let bestLen = 0;
      let bestPos = 0;
      if (cur + 2 < total) {
        const list = heads.get(key(cur));
        if (list) {
          for (let k = list.length - 1; k >= 0; k--) {
            const cand = list[k]!;
            const dist = cur - cand;
            if (dist <= 0 || dist >= 4096) continue;
            let len = 0;
            while (len < 17 && cur + len < total && hist[cand + len] === hist[cur + len]) len++;
            if (len > bestLen) {
              bestLen = len;
              bestPos = cand;
              if (len === 17) break;
            }
          }
        }
      }
      if (bestLen >= 2) {
        const word = ((bestPos & 4095) << 4) | (bestLen - 2);
        body.push(word >> 8, word & 0xff);
        control |= 1 << bit;
        for (let k = 0; k < bestLen; k++) remember(cur + k);
        cur += bestLen;
      } else {
        body.push(hist[cur]!);
        remember(cur);
        cur++;
      }
    }
    body[ctrlAt] = control;
  }
  const data = new Uint8Array(body);
  const crc = rtfCrc(data);
  const out = new Uint8Array(16 + data.length);
  out.set(header(data.length + 12, rtf.length, COMPRESSED, crc));
  out.set(data, 16);
  return out;
}

/** The uncompressed "MELA" form. */
export function storeRtf(rtf: Uint8Array): Uint8Array {
  const out = new Uint8Array(16 + rtf.length);
  out.set(header(rtf.length + 12, rtf.length, UNCOMPRESSED, 0));
  out.set(rtf, 16);
  return out;
}
