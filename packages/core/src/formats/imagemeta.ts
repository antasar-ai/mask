// Photo details in pictures that are copied unchecked: EXIF (camera owner, author, GPS), XMP (dc:creator),
// IPTC and comments. The pixels stay as they are; only metadata blocks go. A file that does not parse is
// returned unchanged.

import { decodeBase64 } from './msg/charset.ts';
import { concatBytes, sameBytes } from './encoding.ts';

/** The pictures stripImageMetadata strips. */
export const PHOTO_EXT: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png']);

// One white pixel of the declared type. Preserve the Office frame, mail CID
// and attachment references without carrying any of the original image bytes.
const blanks = {
  png: decodeBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQAAAAA3bvkkAAAACklEQVQI12NoAAAAggCB3UNq9AAAAABJRU5ErkJggg=="),
  jpg: decodeBase64("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=="),
  gif: decodeBase64("R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw=="),
};

export function blankRaster(ext: string): Uint8Array | undefined {
  if (ext === 'gif' || ext === 'png') return blanks[ext];
  return PHOTO_EXT.has(ext) ? blanks.jpg : undefined;
}

/** JPEG and PNG without their metadata; the same array when there was none. */
export function stripImageMetadata(bytes: Uint8Array, ext: string): Uint8Array {
  try {
    if (PHOTO_EXT.has(ext) && ext !== 'png' && bytes[0] === 0xff && bytes[1] === 0xd8) return stripJpeg(bytes);
    if (ext === 'png' && isPng(bytes)) return stripPng(bytes);
  } catch {
    // a truncated or odd file: copy it as it was
  }
  return bytes;
}

// APP1 (EXIF, XMP), APP12 (Ducky comments), APP13 (IPTC, Photoshop), COM. APP0 (JFIF), APP2 (ICC profile)
// and APP14 (Adobe colour transform) stay: without them colours or CMYK decoding change.
const JPEG_DROP = new Set([0xe1, 0xec, 0xed, 0xfe]);

function stripJpeg(b: Uint8Array): Uint8Array {
  const keep: Uint8Array[] = [b.subarray(0, 2)];
  let dropped = false;
  let p = 2;
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) return b;
    const marker = b[p + 1]!;
    if (marker === 0xff) {
      p++; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      // start of scan: the image data and the rest of the file stay as they are
      keep.push(b.subarray(p));
      break;
    }
    const len = (b[p + 2]! << 8) | b[p + 3]!;
    if (len < 2 || p + 2 + len > b.length) return b;
    const seg = b.subarray(p, p + 2 + len);
    // a photo taken upright keeps its orientation, or it shows rotated
    const o = marker === 0xe1 ? exifOrientation(seg.subarray(4)) : undefined;
    const minimal = o && o !== 1 ? orientationApp1(o) : undefined;
    if (!JPEG_DROP.has(marker) || (minimal && sameBytes(seg, minimal))) keep.push(seg);
    else {
      dropped = true;
      if (minimal) keep.push(minimal);
    }
    p += 2 + len;
  }
  return dropped ? concatBytes(keep) : b;
}

/** The Orientation tag (0x0112) of an EXIF block, if any. */
function exifOrientation(d: Uint8Array): number | undefined {
  if (d.length < 14 || String.fromCharCode(...d.subarray(0, 4)) !== 'Exif') return undefined;
  const t = d.subarray(6);
  const le = t[0] === 0x49 && t[1] === 0x49;
  const u16 = (o: number) => (le ? t[o]! | (t[o + 1]! << 8) : (t[o]! << 8) | t[o + 1]!);
  const u32 = (o: number) => (le ? (t[o]! | (t[o + 1]! << 8) | (t[o + 2]! << 16)) + t[o + 3]! * 2 ** 24 : t[o]! * 2 ** 24 + ((t[o + 1]! << 16) | (t[o + 2]! << 8) | t[o + 3]!));
  const ifd = u32(4);
  if (ifd + 2 > t.length) return undefined;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > t.length) return undefined;
    if (u16(e) === 0x0112) return u16(e + 8);
  }
  return undefined;
}

/** A minimal EXIF block holding only the orientation. */
function orientationApp1(o: number): Uint8Array {
  // Exif\0\0, big-endian TIFF header, IFD0 at 8 with one entry: 0x0112 SHORT 1 = o, no next IFD
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0];
  return new Uint8Array([0xff, 0xe1, 0, body.length + 2, ...body]);
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (b: Uint8Array) => PNG_SIG.every((v, i) => b[i] === v);
// text chunks (author, comment, software), EXIF and the modification time
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);

function stripPng(b: Uint8Array): Uint8Array {
  const keep: Uint8Array[] = [b.subarray(0, 8)];
  let dropped = false;
  let p = 8;
  while (p + 12 <= b.length) {
    const len = ((b[p]! << 24) >>> 0) + ((b[p + 1]! << 16) | (b[p + 2]! << 8) | b[p + 3]!);
    const end = p + 12 + len;
    if (end > b.length) return b;
    const type = String.fromCharCode(b[p + 4]!, b[p + 5]!, b[p + 6]!, b[p + 7]!);
    if (PNG_DROP.has(type)) dropped = true;
    else keep.push(b.subarray(p, end));
    p = end;
    if (type === 'IEND') break;
  }
  return dropped ? concatBytes(keep) : b;
}
