// One Aho-Corasick automaton over every variant in the register.
// Text is folded first (NFC, lowercase, soft hyphens and zero-width characters removed,
// whitespace runs collapsed) with an offset map back to the original, so "MÜLLER", "Max\nMüller",
// macOS NFD file names and "Mül­ler" all match. A word boundary is any non-letter.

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

const DROP = /[­​‌‍⁠﻿]/;
const SPACE = /[\s   ]/;
const MARK = /\p{M}/u;
const LETTER = /[\p{L}\p{M}]/u;

function lowerChar(ch: string): string {
  const l = ch.toLowerCase();
  return l.length === ch.length ? l : ch;
}

export function fold(text: string): Folded {
  const out: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const cp = text.codePointAt(i)!;
    let ch = String.fromCodePoint(cp);
    let j = i + ch.length;
    if (DROP.test(ch)) {
      i = j;
      continue;
    }
    if (SPACE.test(ch)) {
      while (j < n && (SPACE.test(text[j]!) || DROP.test(text[j]!))) j++;
      out.push(' ');
      from.push(i);
      to.push(j);
      i = j;
      continue;
    }
    // base character plus combining marks (macOS file names are NFD)
    while (j < n) {
      const next = String.fromCodePoint(text.codePointAt(j)!);
      if (!MARK.test(next)) break;
      ch += next;
      j += next.length;
    }
    const composed = ch.length > 1 ? ch.normalize('NFC') : ch;
    for (const c of composed) {
      const l = lowerChar(c);
      for (let k = 0; k < l.length; k++) {
        out.push(l[k]!);
        from.push(i);
        to.push(j);
      }
    }
    i = j;
  }
  return { text: out.join(''), from: Int32Array.from(from), to: Int32Array.from(to) };
}

/** Folds a pattern the same way (no offsets needed). */
export function foldPattern(s: string): string {
  return fold(s).text.trim();
}

interface Node {
  next: Map<string, number>;
  fail: number;
  out: number[];
}

export class Matcher<T> {
  private nodes: Node[] = [{ next: new Map(), fail: 0, out: [] }];
  private patterns: Pattern<T>[] = [];
  private keys: string[] = [];

  constructor(patterns: Iterable<Pattern<T>>) {
    const seen = new Set<string>();
    for (const p of patterns) {
      const key = foldPattern(p.text);
      if (!key) continue;
      const dedupe = `${key}\u0000${p.caseSensitive ? p.text : ''}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      this.add(key, p);
    }
    this.build();
  }

  get size(): number {
    return this.patterns.length;
  }

  private add(key: string, p: Pattern<T>) {
    let s = 0;
    for (let k = 0; k < key.length; k++) {
      const ch = key[k]!;
      let nx = this.nodes[s]!.next.get(ch);
      if (nx === undefined) {
        nx = this.nodes.length;
        this.nodes.push({ next: new Map(), fail: 0, out: [] });
        this.nodes[s]!.next.set(ch, nx);
      }
      s = nx;
    }
    this.nodes[s]!.out.push(this.patterns.length);
    this.patterns.push(p);
    this.keys.push(key);
  }

  private build() {
    const queue: number[] = [...this.nodes[0]!.next.values()];
    for (let q = 0; q < queue.length; q++) {
      const s = queue[q]!;
      const node = this.nodes[s]!;
      for (const [ch, nx] of node.next) {
        queue.push(nx);
        let f = node.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) f = this.nodes[f]!.fail;
        const fn = this.nodes[f]!.next.get(ch);
        const target = fn !== undefined && fn !== nx ? fn : 0;
        this.nodes[nx]!.fail = target;
        const inherited = this.nodes[target]!.out;
        if (inherited.length) this.nodes[nx]!.out.push(...inherited);
      }
    }
  }

  /** All hits at word boundaries, before overlap resolution. */
  findAll(text: string, folded: Folded = fold(text)): Hit<T>[] {
    const f = folded.text;
    const hits: Hit<T>[] = [];
    let s = 0;
    for (let i = 0; i < f.length; i++) {
      const ch = f[i]!;
      while (s !== 0 && !this.nodes[s]!.next.has(ch)) s = this.nodes[s]!.fail;
      s = this.nodes[s]!.next.get(ch) ?? 0;
      const outs = this.nodes[s]!.out;
      if (!outs.length) continue;
      const fe = i + 1;
      for (const pi of outs) {
        const key = this.keys[pi]!;
        const fs = fe - key.length;
        if (fs < 0) continue;
        if (fs > 0 && LETTER.test(f[fs - 1]!)) continue;
        if (fe < f.length && LETTER.test(f[fe]!)) continue;
        const start = folded.from[fs]!;
        const end = folded.to[fe - 1]!;
        const p = this.patterns[pi]!;
        if (p.caseSensitive && !caseOk(text.slice(start, end), p.text)) continue;
        hits.push({ start, end, pattern: p });
      }
    }
    return hits;
  }

  /** Leftmost-longest, non-overlapping hits. */
  find(text: string, folded?: Folded): Hit<T>[] {
    const all = this.findAll(text, folded);
    all.sort((a, b) => a.start - b.start || b.end - a.end);
    const out: Hit<T>[] = [];
    let at = 0;
    for (const h of all) {
      if (h.start < at) continue;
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
