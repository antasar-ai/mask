// The picture Office shows for an embedded object is a drawing of the object as it was, its text included:
// EMF and WMF keep text as text records. The object itself is masked (or removed); its picture is replaced
// by an empty drawing of the same size, which Office draws anew when the object is opened.

import { gzipSync } from 'fflate';
import { extOf } from '../encoding.ts';
import type { OoxmlPackage } from './package.ts';

const OBJECTS = new Set(['o:OLEObject', 'w:objectEmbed', 'w:objectLink', 'p:oleObj', 'x:oleObject']);
// a PowerPoint or Excel object holds its picture; a Word object sits next to it, inside w:object
const HOLDS_PICTURE = new Set(['p:oleObj', 'x:oleObject']);
const DRAWINGS = new Set(['emf', 'wmf', 'emz', 'wmz']);

/** The EMF and WMF pictures that show embedded objects, from the parts given. */
export function objectPictures(pkg: OoxmlPackage, parts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const name of parts) {
    if (!pkg.has(name)) continue;
    // parsed only when it points to a drawing at all
    const rels = pkg.rels(name).filter((r) => !r.external && r.resolved && DRAWINGS.has(extOf(r.resolved)) && pkg.has(r.resolved));
    if (!rels.length) continue;
    const px = pkg.xml(name);
    const ids = new Set<string>();
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if ((t.type !== 'open' && t.type !== 'selfclose') || !OBJECTS.has(px.canon[i]!)) continue;
      const box = HOLDS_PICTURE.has(px.canon[i]!) ? i : px.parent[i]!;
      if (box < 0) continue;
      const end = px.tokens[box]!.type === 'open' ? px.match[box]! : box;
      for (let k = box; k <= end; k++) {
        const tk = px.tokens[k]!;
        if (tk.type !== 'open' && tk.type !== 'selfclose') continue;
        for (const a of px.attrs(k)) if (a.canon === 'r:id' || a.canon === 'r:embed') ids.add(a.value);
      }
    }
    for (const r of rels) if (ids.has(r.id)) out.add(pkg.actual(r.resolved!)!);
  }
  return [...out];
}

/** An empty drawing in the picture's format, with its frame where the header can be read. */
export function blankPicture(bytes: Uint8Array, ext: string): Uint8Array {
  // compressed ones get a plain frame: their header would have to be unpacked first
  if (ext === 'emz') return gzipSync(blankEmf(new Uint8Array(0)));
  if (ext === 'wmz') return gzipSync(blankWmf(new Uint8Array(0)));
  return ext === 'emf' ? blankEmf(bytes) : blankWmf(bytes);
}

const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0, true);

/** EMR_HEADER without description, then EMR_EOF. */
function blankEmf(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(88 + 20);
  const dv = new DataView(out.buffer);
  if (src.length >= 88 && u32(src, 0) === 1 && u32(src, 40) === 0x464d4520) {
    out.set(src.subarray(8, 40), 8); // bounds and frame
    out.set(src.subarray(72, 88), 72); // device size in pixels and millimetres
  } else {
    [0, 0, 0, 0, 0, 0, 2540, 2540].forEach((v, k) => dv.setInt32(8 + k * 4, v, true));
    [1024, 768, 270, 203].forEach((v, k) => dv.setInt32(72 + k * 4, v, true));
  }
  dv.setUint32(0, 1, true);
  dv.setUint32(4, 88, true);
  dv.setUint32(40, 0x464d4520, true); // " EMF"
  dv.setUint32(44, 0x10000, true);
  dv.setUint32(48, out.length, true);
  dv.setUint32(52, 2, true);
  dv.setUint16(56, 1, true); // handle 0 is reserved
  dv.setUint32(88, 14, true);
  dv.setUint32(92, 20, true);
  dv.setUint32(100, 16, true);
  dv.setUint32(104, 20, true);
  return out;
}

/** The placeable header if there is one (it holds the frame), META_HEADER, then META_EOF. */
function blankWmf(src: Uint8Array): Uint8Array {
  const placeable = src.length >= 22 && u32(src, 0) === 0x9ac6cdd7 ? 22 : 0;
  const out = new Uint8Array(placeable + 18 + 6);
  out.set(src.subarray(0, placeable));
  const dv = new DataView(out.buffer, placeable);
  dv.setUint16(0, 1, true);
  dv.setUint16(2, 9, true);
  dv.setUint16(4, 0x300, true);
  dv.setUint32(6, 12, true); // in 16-bit words
  dv.setUint32(12, 3, true);
  dv.setUint32(18, 3, true);
  return out;
}
