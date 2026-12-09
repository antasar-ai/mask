// The property stream of an Outlook .msg storage ([MS-OXMSG] 2.4): a header (32 bytes for the top-level
// message, 24 for an embedded message, 8 for recipients and attachments) and 16-byte entries.

export const PT_SHORT = 0x0002;
export const PT_LONG = 0x0003;
export const PT_BOOLEAN = 0x000b;
export const PT_OBJECT = 0x000d;
export const PT_STRING8 = 0x001e;
export const PT_UNICODE = 0x001f;
export const PT_CLSID = 0x0048;
export const PT_BINARY = 0x0102;
export const MV_FLAG = 0x1000;

export interface PropEntry {
  tag: number;
  flags: number;
  /** The 8-byte value field: inline value for fixed-size types, size (+ reserved) for variable-size types. */
  value: Uint8Array;
}

export interface PropStream {
  header: Uint8Array;
  entries: PropEntry[];
}

export function propType(tag: number): number {
  return tag & 0xffff;
}

export function propId(tag: number): number {
  return (tag >>> 16) & 0xffff;
}

/** Types stored in their own stream rather than inline. */
export function isVariable(type: number): boolean {
  return (type & MV_FLAG) !== 0 || type === PT_OBJECT || type === PT_STRING8 || type === PT_UNICODE || type === PT_CLSID || type === PT_BINARY || type === 0x00fb || type === 0x00fd || type === 0x00fe;
}

export function tagHex(tag: number): string {
  return (tag >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function streamName(tag: number): string {
  return `__substg1.0_${tagHex(tag)}`;
}

export function parseProps(bytes: Uint8Array, headerSize: number): PropStream {
  const header = bytes.slice(0, Math.min(headerSize, bytes.length));
  const entries: PropEntry[] = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let o = headerSize; o + 16 <= bytes.length; o += 16) {
    entries.push({ tag: dv.getUint32(o, true), flags: dv.getUint32(o + 4, true), value: bytes.slice(o + 8, o + 16) });
  }
  return { header, entries };
}

export function serializeProps(ps: PropStream): Uint8Array {
  const out = new Uint8Array(ps.header.length + ps.entries.length * 16);
  out.set(ps.header);
  const dv = new DataView(out.buffer);
  ps.entries.forEach((e, k) => {
    const o = ps.header.length + k * 16;
    dv.setUint32(o, e.tag >>> 0, true);
    dv.setUint32(o + 4, e.flags >>> 0, true);
    out.set(e.value.subarray(0, 8), o + 8);
  });
  return out;
}

/** Picks the header size that fits the stream length, preferring the expected one. */
export function headerSizeFor(len: number, expected: number): number {
  if ((len - expected) % 16 === 0 && len >= expected) return expected;
  for (const h of [32, 24, 8]) if (len >= h && (len - h) % 16 === 0) return h;
  return expected;
}

export function u32(b: Uint8Array, o = 0): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

export function setU32(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

export function findEntry(ps: PropStream, tag: number): PropEntry | undefined {
  return ps.entries.find((e) => e.tag === tag);
}

export function findById(ps: PropStream, id: number): PropEntry | undefined {
  return ps.entries.find((e) => propId(e.tag) === id);
}

export function longValue(ps: PropStream, tag: number): number | undefined {
  const e = findEntry(ps, tag);
  return e ? u32(e.value) : undefined;
}

export function boolValue(ps: PropStream, tag: number): boolean | undefined {
  const e = findEntry(ps, tag);
  return e ? (e.value[0]! | e.value[1]!) !== 0 : undefined;
}
