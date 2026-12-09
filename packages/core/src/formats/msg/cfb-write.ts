// A small compound file (CFB v3, 512-byte sectors) writer for .msg output. Reading uses the `cfb` library;
// writing is done here so the output holds exactly the streams we name (the library adds a marker stream)
// and the directory is a proper red-black tree in the order the specification defines.

export interface CfbEntry {
  /** Path below the root, '/'-separated, e.g. "__recip_version1.0_#00000000/__substg1.0_3001001F". */
  path: string;
  type: 'storage' | 'stream';
  content?: Uint8Array;
  /** CLSID as 32 hex digits in stored byte order (as the `cfb` library reports it). */
  clsid?: string;
  state?: number;
}

interface Node {
  name: string;
  type: 1 | 2 | 5;
  content: Uint8Array;
  clsid?: string;
  state: number;
  children: Node[];
  id: number;
  left: number;
  right: number;
  child: number;
  color: 0 | 1;
  start: number;
  size: number;
}

const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;
const NOSTREAM = 0xffffffff;
const SECTOR = 512;
const MINI = 64;
const CUTOFF = 4096;

/** Directory order of [MS-CFB] 2.6.4: shorter names first, then by upper-cased code units. */
export function cfbNameCompare(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  const A = a.toUpperCase();
  const B = b.toUpperCase();
  for (let i = 0; i < A.length; i++) {
    const d = A.charCodeAt(i) - B.charCodeAt(i);
    if (d) return d;
  }
  return 0;
}

export function writeCfb(entries: readonly CfbEntry[], rootClsid?: string): Uint8Array {
  const root: Node = mkNode('Root Entry', 5, new Uint8Array(0), rootClsid);
  const byPath = new Map<string, Node>([['', root]]);
  const ensure = (path: string): Node => {
    const hit = byPath.get(path);
    if (hit) return hit;
    const slash = path.lastIndexOf('/');
    const parent = ensure(slash < 0 ? '' : path.slice(0, slash));
    const node = mkNode(path.slice(slash + 1), 1, new Uint8Array(0));
    parent.children.push(node);
    byPath.set(path, node);
    return node;
  };
  for (const e of entries) {
    const path = e.path.replace(/^\/+|\/+$/g, '');
    if (!path) continue;
    if (e.type === 'storage') {
      const n = ensure(path);
      if (e.clsid) n.clsid = e.clsid;
      if (e.state) n.state = e.state;
    } else {
      const slash = path.lastIndexOf('/');
      const parent = ensure(slash < 0 ? '' : path.slice(0, slash));
      const name = path.slice(slash + 1);
      const existing = parent.children.find((c) => c.name === name);
      if (existing) existing.content = e.content ?? new Uint8Array(0);
      else {
        const n = mkNode(name, 2, e.content ?? new Uint8Array(0));
        parent.children.push(n);
        byPath.set(path, n);
      }
    }
  }
  for (const n of byPath.values()) if (n.name.length > 31) throw new Error(`CFB name too long: ${n.name}`);

  // directory ids in depth-first order
  const dir: Node[] = [];
  const number = (n: Node) => {
    n.id = dir.length;
    dir.push(n);
    for (const c of n.children) number(c);
  };
  number(root);
  for (const n of dir) {
    if (!n.children.length) continue;
    const sorted = [...n.children].sort((a, b) => cfbNameCompare(a.name, b.name));
    let maxDepth = 0;
    const depthOf = new Map<Node, number>();
    const build = (lo: number, hi: number, d: number): number => {
      if (lo > hi) return NOSTREAM;
      const mid = (lo + hi) >> 1;
      const node = sorted[mid]!;
      depthOf.set(node, d);
      maxDepth = Math.max(maxDepth, d);
      node.left = build(lo, mid - 1, d + 1);
      node.right = build(mid + 1, hi, d + 1);
      return node.id;
    };
    n.child = build(0, sorted.length - 1, 0);
    const perfect = sorted.length === 2 ** (maxDepth + 1) - 1;
    for (const c of sorted) c.color = !perfect && depthOf.get(c) === maxDepth && maxDepth > 0 ? 0 : 1;
  }

  // stream placement
  const streams = dir.filter((n) => n.type === 2);
  const big = streams.filter((s) => s.content.length >= CUTOFF);
  const small = streams.filter((s) => s.content.length > 0 && s.content.length < CUTOFF);
  let miniSectors = 0;
  for (const s of small) {
    s.start = miniSectors;
    s.size = s.content.length;
    miniSectors += Math.ceil(s.content.length / MINI);
  }
  for (const s of streams) if (s.content.length === 0) {
    s.start = ENDOFCHAIN;
    s.size = 0;
  }
  const miniStreamBytes = miniSectors * MINI;
  const bigSectors = big.reduce((k, s) => k + Math.ceil(s.content.length / SECTOR), 0);
  const miniContainerSectors = Math.ceil(miniStreamBytes / SECTOR);
  const dirSectors = Math.ceil(dir.length / 4);
  const miniFatSectors = Math.ceil((miniSectors * 4) / SECTOR);
  const base = bigSectors + miniContainerSectors + dirSectors + miniFatSectors;
  let fatSectors = 1;
  let difatSectors = 0;
  for (;;) {
    difatSectors = fatSectors > 109 ? Math.ceil((fatSectors - 109) / 127) : 0;
    const total = base + fatSectors + difatSectors;
    if (fatSectors * 128 >= total) break;
    fatSectors++;
  }
  const totalSectors = base + fatSectors + difatSectors;
  const fat = new Uint32Array(fatSectors * 128).fill(FREESECT);
  let sec = 0;
  const chain = (count: number): number => {
    if (count === 0) return ENDOFCHAIN;
    const first = sec;
    for (let k = 0; k < count; k++) fat[sec + k] = k === count - 1 ? ENDOFCHAIN : sec + k + 1;
    sec += count;
    return first;
  };
  for (const s of big) {
    s.start = chain(Math.ceil(s.content.length / SECTOR));
    s.size = s.content.length;
  }
  root.start = miniContainerSectors ? chain(miniContainerSectors) : ENDOFCHAIN;
  root.size = miniStreamBytes;
  const dirStart = chain(dirSectors);
  const miniFatStart = miniFatSectors ? chain(miniFatSectors) : ENDOFCHAIN;
  const fatStart = sec;
  for (let k = 0; k < fatSectors; k++) fat[sec++] = FATSECT;
  const difatStart = difatSectors ? sec : ENDOFCHAIN;
  for (let k = 0; k < difatSectors; k++) fat[sec++] = DIFSECT;

  const out = new Uint8Array(SECTOR * (1 + totalSectors));
  const dv = new DataView(out.buffer);
  const at = (sector: number) => SECTOR * (1 + sector);

  // header
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  dv.setUint16(0x18, 0x003e, true);
  dv.setUint16(0x1a, 0x0003, true);
  dv.setUint16(0x1c, 0xfffe, true);
  dv.setUint16(0x1e, 9, true);
  dv.setUint16(0x20, 6, true);
  dv.setUint32(0x28, 0, true);
  dv.setUint32(0x2c, fatSectors, true);
  dv.setUint32(0x30, dirStart, true);
  dv.setUint32(0x34, 0, true);
  dv.setUint32(0x38, CUTOFF, true);
  dv.setUint32(0x3c, miniFatStart, true);
  dv.setUint32(0x40, miniFatSectors, true);
  dv.setUint32(0x44, difatStart, true);
  dv.setUint32(0x48, difatSectors, true);
  for (let k = 0; k < 109; k++) dv.setUint32(0x4c + k * 4, k < fatSectors ? fatStart + k : FREESECT, true);
  // DIFAT sectors
  for (let d = 0; d < difatSectors; d++) {
    const o = at(difatStart + d);
    for (let k = 0; k < 127; k++) {
      const idx = 109 + d * 127 + k;
      dv.setUint32(o + k * 4, idx < fatSectors ? fatStart + idx : FREESECT, true);
    }
    dv.setUint32(o + 127 * 4, d === difatSectors - 1 ? ENDOFCHAIN : difatStart + d + 1, true);
  }
  // FAT
  for (let k = 0; k < fat.length; k++) dv.setUint32(at(fatStart) + k * 4, fat[k]!, true);
  // big streams
  for (const s of big) out.set(s.content, at(s.start));
  // mini stream and mini FAT
  if (miniContainerSectors) {
    const mbase = at(root.start);
    const miniFat = new Uint32Array(miniFatSectors * 128).fill(FREESECT);
    for (const s of small) {
      out.set(s.content, mbase + s.start * MINI);
      const count = Math.ceil(s.content.length / MINI);
      for (let k = 0; k < count; k++) miniFat[s.start + k] = k === count - 1 ? ENDOFCHAIN : s.start + k + 1;
    }
    for (let k = 0; k < miniFat.length; k++) dv.setUint32(at(miniFatStart) + k * 4, miniFat[k]!, true);
  }
  // directory
  const dbase = at(dirStart);
  for (let k = 0; k < dirSectors * 4; k++) {
    const o = dbase + k * 128;
    const n = dir[k];
    if (!n) {
      dv.setUint32(o + 0x44, NOSTREAM, true);
      dv.setUint32(o + 0x48, NOSTREAM, true);
      dv.setUint32(o + 0x4c, NOSTREAM, true);
      continue;
    }
    for (let c = 0; c < n.name.length; c++) dv.setUint16(o + c * 2, n.name.charCodeAt(c), true);
    dv.setUint16(o + 0x40, (n.name.length + 1) * 2, true);
    out[o + 0x42] = n.type;
    out[o + 0x43] = n.id === 0 ? 1 : n.color;
    dv.setUint32(o + 0x44, n.id === 0 ? NOSTREAM : n.left, true);
    dv.setUint32(o + 0x48, n.id === 0 ? NOSTREAM : n.right, true);
    dv.setUint32(o + 0x4c, n.type === 2 ? NOSTREAM : n.child, true);
    if (n.clsid && /^[0-9a-fA-F]{32}$/.test(n.clsid)) {
      for (let c = 0; c < 16; c++) out[o + 0x50 + c] = parseInt(n.clsid.slice(c * 2, c * 2 + 2), 16);
    }
    dv.setUint32(o + 0x60, n.state >>> 0, true);
    dv.setUint32(o + 0x74, n.type === 1 ? 0 : n.start, true);
    dv.setUint32(o + 0x78, n.type === 1 ? 0 : n.size, true);
  }
  return out;
}

function mkNode(name: string, type: 1 | 2 | 5, content: Uint8Array, clsid?: string): Node {
  const n: Node = { name, type, content, state: 0, children: [], id: 0, left: NOSTREAM, right: NOSTREAM, child: NOSTREAM, color: 1, start: 0, size: 0 };
  if (clsid) n.clsid = clsid;
  return n;
}
