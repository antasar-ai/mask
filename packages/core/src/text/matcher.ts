// One Aho-Corasick automaton over every variant in the register.
// Text is folded first (NFC, lowercase, soft hyphens and zero-width characters removed,
// whitespace runs collapsed) with an offset map back to the original, so "MÜLLER", "Max\nMüller",
// macOS NFD file names and "Mül­ler" all match. A word boundary is any non-letter, and an escape (\n, \t).

export interface Pattern<T> {
  text: string;
  /** Only for ambiguous words (Mark, Koch): the hit must be written as the pattern or in capitals. */
  caseSensitive: boolean;
  value: T;
}

export interface Hit<T> {
  /** Offsets into the original text. */
  start: number;
  end: number;
  pattern: Pattern<T>;
}

export interface Folded {
  text: string;
  /** For each folded UTF-16 unit: start and end offset of its source in the original. */
  from: Int32Array;
  to: Int32Array;
}

// Dropped: soft hyphen and zero-width characters (U+FEFF too, although \s counts it as a space).
// Spaces: \s plus no-break, figure and narrow spaces.
const isDrop = (c: number) => c === 0xad || c === 0x200b || c === 0x200c || c === 0x200d || c === 0x2060 || c === 0xfeff;
const isSpace = (c: number) =>
  c === 0x20 ||
  (c >= 0x09 && c <= 0x0d) ||
  (c >= 0x80 &&
    (c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000));
const MARK = /\p{M}/u;
const LETTER = /[\p{L}\p{M}]/u;
// per UTF-16 unit: 0 not yet known, 1 letter or mark, 2 neither
const letterCache = new Uint8Array(65536);

/** A letter or combining mark (one UTF-16 unit, as the folded text is indexed). */
function isLetterUnit(c: number): boolean {
  if (c < 0x80) return (c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a;
  let k = letterCache[c]!;
  if (!k) letterCache[c] = k = LETTER.test(String.fromCharCode(c)) ? 1 : 2;
  return k === 1;
}

/** No combining mark starts below U+0300. */
const isMarkAt = (text: string, j: number) => text.charCodeAt(j) >= 0x300 && MARK.test(String.fromCodePoint(text.codePointAt(j)!));

function lowerChar(ch: string): string {
  const l = ch.toLowerCase();
  return l.length === ch.length ? l : ch;
}

// lowercase of one BMP unit that is not a surrogate (0: not yet known)
const lowerCache = new Uint16Array(65536);
function lowerUnit(c: number): number {
  let l = lowerCache[c]!;
  if (!l) lowerCache[c] = l = lowerChar(String.fromCharCode(c)).charCodeAt(0);
  return l;
}

let lastText: string | undefined;
let lastFolded: Folded | undefined;

function grown16(a: Uint16Array<ArrayBuffer>, cap: number): Uint16Array<ArrayBuffer> {
  const b = new Uint16Array(cap);
  b.set(a);
  return b;
}

function grown32(a: Int32Array<ArrayBuffer>, cap: number): Int32Array<ArrayBuffer> {
  const b = new Int32Array(cap);
  b.set(a);
  return b;
}

export function fold(text: string): Folded {
  // the raw sweep and the masker fold the same text more than once
  if (text === lastText) return lastFolded!;
  const n = text.length;
  let cap = n + 16;
  let units = new Uint16Array(cap);
  let from = new Int32Array(cap);
  let to = new Int32Array(cap);
  let len = 0;
  let i = 0;
  while (i < n) {
    if (len + 4 > cap) {
      cap *= 2;
      units = grown16(units, cap);
      from = grown32(from, cap);
      to = grown32(to, cap);
    }
    const c = text.charCodeAt(i);
    const next = i + 1 < n ? text.charCodeAt(i + 1) : 0;
    // most text: printable ASCII without a combining mark after it
    if (c > 0x20 && c < 0x7f && next < 0x300) {
      units[len] = c >= 0x41 && c <= 0x5a ? c + 0x20 : c;
      from[len] = i;
      to[len++] = ++i;
      continue;
    }
    if (isSpace(c)) {
      let j = i + 1;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (!isSpace(d) && !isDrop(d)) break;
        j++;
      }
      units[len] = 0x20;
      from[len] = i;
      to[len++] = j;
      i = j;
      continue;
    }
    if (isDrop(c)) {
      i++;
      continue;
    }
    // one BMP unit without a combining mark after it: lowercase on its own
    if ((c < 0xd800 || c > 0xdfff) && !(next >= 0x300 && isMarkAt(text, i + 1))) {
      units[len] = c < 0x80 ? (c >= 0x41 && c <= 0x5a ? c + 0x20 : c) : lowerUnit(c);
      from[len] = i;
      to[len++] = ++i;
      continue;
    }
    const cp = text.codePointAt(i)!;
    let ch = String.fromCodePoint(cp);
    let j = i + ch.length;
    // base character plus combining marks (macOS file names are NFD)
    while (j < n && isMarkAt(text, j)) {
      const mark = String.fromCodePoint(text.codePointAt(j)!);
      ch += mark;
      j += mark.length;
    }
    const composed = ch.length > 1 ? ch.normalize('NFC') : ch;
    for (const cc of composed) {
      const l = lowerChar(cc);
      for (let k = 0; k < l.length; k++) {
        if (len === cap) {
          cap *= 2;
          units = grown16(units, cap);
          from = grown32(from, cap);
          to = grown32(to, cap);
        }
        units[len] = l.charCodeAt(k);
        from[len] = i;
        to[len++] = j;
      }
    }
    i = j;
  }
  let out = '';
  for (let k = 0; k < len; k += 8192) out += String.fromCharCode.apply(null, units.subarray(k, Math.min(len, k + 8192)) as unknown as number[]);
  lastText = text;
  lastFolded = { text: out, from: from.subarray(0, len), to: to.subarray(0, len) };
  return lastFolded;
}

/** Folds a pattern the same way (no offsets needed). */
export function foldPattern(s: string): string {
  return fold(s).text.trim();
}

const NO_OUT: readonly number[] = [];

export class Matcher<T> {
  private patterns: Pattern<T>[] = [];
  private keys: string[] = [];
  // the trie while it is built; afterwards flat arrays
  private trie: Map<number, number>[] = [new Map()];
  /** Root transitions for every UTF-16 unit (0: stay at the root). */
  private root = new Int32Array(0);
  /** Edges of node s: edgeChar/edgeTo[edgeStart[s] .. edgeStart[s + 1]), sorted by unit. */
  private edgeStart = new Int32Array(1);
  private edgeChar = new Uint16Array(0);
  private edgeTo = new Int32Array(0);
  private fail = new Int32Array(1);
  private out: (readonly number[])[] = [];

  constructor(patterns: Iterable<Pattern<T>>) {
    const seen = new Set<string>();
    const outs: number[][] = [[]];
    for (const p of patterns) {
      const key = foldPattern(p.text);
      if (!key) continue;
      const dedupe = `${key}\u0000${p.caseSensitive ? p.text : ''}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      let s = 0;
      for (let k = 0; k < key.length; k++) {
        const ch = key.charCodeAt(k);
        let nx = this.trie[s]!.get(ch);
        if (nx === undefined) {
          nx = this.trie.length;
          this.trie.push(new Map());
          outs.push([]);
          this.trie[s]!.set(ch, nx);
        }
        s = nx;
      }
      outs[s]!.push(this.patterns.length);
      this.patterns.push(p);
      this.keys.push(key);
    }
    this.build(outs);
  }

  get size(): number {
    return this.patterns.length;
  }

  private build(outs: number[][]) {
    const trie = this.trie;
    const count = trie.length;
    const fail = new Int32Array(count);
    const queue: number[] = [...trie[0]!.values()];
    for (let q = 0; q < queue.length; q++) {
      const s = queue[q]!;
      for (const [ch, nx] of trie[s]!) {
        queue.push(nx);
        let f = fail[s]!;
        while (f !== 0 && !trie[f]!.has(ch)) f = fail[f]!;
        const fn = trie[f]!.get(ch);
        const target = fn !== undefined && fn !== nx ? fn : 0;
        fail[nx] = target;
        const inherited = outs[target]!;
        if (inherited.length) outs[nx]!.push(...inherited);
      }
    }
    let edges = 0;
    for (const m of trie) edges += m.size;
    const edgeStart = new Int32Array(count + 1);
    const edgeChar = new Uint16Array(edges);
    const edgeTo = new Int32Array(edges);
    let e = 0;
    for (let s = 0; s < count; s++) {
      edgeStart[s] = e;
      for (const [ch, nx] of [...trie[s]!].sort((a, b) => a[0] - b[0])) {
        edgeChar[e] = ch;
        edgeTo[e++] = nx;
      }
    }
    edgeStart[count] = e;
    const root = new Int32Array(65536);
    for (const [ch, nx] of trie[0]!) root[ch] = nx;
    this.root = root;
    this.edgeStart = edgeStart;
    this.edgeChar = edgeChar;
    this.edgeTo = edgeTo;
    this.fail = fail;
    this.out = outs.map((o) => (o.length ? o : NO_OUT));
    this.trie = [];
  }

  /** Transition from a node other than the root, or -1. */
  private step(s: number, ch: number): number {
    let lo = this.edgeStart[s]!;
    let hi = this.edgeStart[s + 1]! - 1;
    const chars = this.edgeChar;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = chars[mid]!;
      if (c === ch) return this.edgeTo[mid]!;
      if (c < ch) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** All hits at word boundaries, before overlap resolution. */
  findAll(text: string, folded: Folded = fold(text)): Hit<T>[] {
    const f = folded.text;
    const n = f.length;
    const hits: Hit<T>[] = [];
    const root = this.root;
    const fail = this.fail;
    const out = this.out;
    let s = 0;
    for (let i = 0; i < n; i++) {
      if (s === 0) {
        // at the root: skip ahead to the next unit that starts a pattern
        let nx = root[f.charCodeAt(i)]!;
        while (nx === 0 && ++i < n) nx = root[f.charCodeAt(i)]!;
        if (nx === 0) break;
        s = nx;
      } else {
        const ch = f.charCodeAt(i);
        let nx = -1;
        while (s !== 0) {
          nx = this.step(s, ch);
          if (nx >= 0) break;
          s = fail[s]!;
        }
        s = nx >= 0 ? nx : root[ch]!;
      }
      const outs = out[s]!;
      if (!outs.length) continue;
      const fe = i + 1;
      for (const pi of outs) {
        const fs = fe - this.keys[pi]!.length;
        if (fs < 0) continue;
        // "\nMathilda" in a JSON string or a CSV cell: the escape's letter is no part of the word
        if (fs > 0 && isLetterUnit(f.charCodeAt(fs - 1)) && !(fs > 1 && f.charCodeAt(fs - 2) === 0x5c && /[ntr]/.test(f.charAt(fs - 1)))) continue;
        if (fe < n && isLetterUnit(f.charCodeAt(fe))) continue;
        const start = folded.from[fs]!;
        const end = folded.to[fe - 1]!;
        const p = this.patterns[pi]!;
        if (p.caseSensitive && !caseOk(text.slice(start, end), p.text)) continue;
        hits.push({ start, end, pattern: p });
      }
    }
    return hits;
  }

  /**
   * Leftmost-longest, non-overlapping hits among those `accept` takes (asked in order of start): a longer hit that is
   * not taken ("@Kwame" where only the model's marks count) does not hide a shorter one in it (Kwame).
   */
  find(text: string, folded?: Folded, accept?: (h: Hit<T>) => boolean): Hit<T>[] {
    const all = this.findAll(text, folded);
    all.sort((a, b) => a.start - b.start || b.end - a.end);
    const out: Hit<T>[] = [];
    let at = 0;
    for (const h of all) {
      if (h.start < at || (accept && !accept(h))) continue;
      out.push(h);
      at = h.end;
    }
    return out;
  }
}

function caseOk(found: string, pattern: string): boolean {
  const f = found.replace(/[­​‌‍⁠﻿]/g, '').normalize('NFC');
  const p = pattern.normalize('NFC');
  return f === p || f === p.toUpperCase();
}
