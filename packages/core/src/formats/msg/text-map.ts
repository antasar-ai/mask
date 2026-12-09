// Maps the characters of one segment back to the text nodes they came from (HTML text tokens, RTF text runs,
// lines of a plain-text body). Edits on the segment become edits on the nodes: the replacement goes into the
// first node an edit touches, the covered text of later nodes is removed, and markup between nodes stays.

import type { Edit } from '../../types.ts';

export class TextMap {
  text = '';
  /** Per segment char: node index (-1 for virtual chars such as a <br> line break), and its range in the node. */
  node: number[] = [];
  start: number[] = [];
  end: number[] = [];

  /** Chars that stand 1:1 for node text [from, from + chars.length). */
  add(node: number, from: number, chars: string): void {
    for (let i = 0; i < chars.length; i++) {
      this.text += chars[i];
      this.node.push(node);
      this.start.push(from + i);
      this.end.push(from + i + 1);
    }
  }

  /** One segment char standing for node text [from, to), e.g. a collapsed whitespace run or CRLF. */
  addCollapsed(node: number, from: number, to: number, ch: string): void {
    this.text += ch;
    this.node.push(node);
    this.start.push(from);
    this.end.push(to);
  }

  /** A char that exists in the segment only (line break from markup). Edits never remove it. */
  addVirtual(chars: string): void {
    for (const ch of chars.split('')) {
      this.text += ch;
      this.node.push(-1);
      this.start.push(0);
      this.end.push(0);
    }
  }

  get length(): number {
    return this.text.length;
  }

  lastChar(): string {
    return this.text[this.text.length - 1] ?? '';
  }

  /** A copy restricted to [from, to). */
  slice(from: number, to: number): TextMap {
    const m = new TextMap();
    m.text = this.text.slice(from, to);
    m.node = this.node.slice(from, to);
    m.start = this.start.slice(from, to);
    m.end = this.end.slice(from, to);
    return m;
  }

  /** The map without leading and trailing whitespace. */
  trim(): TextMap {
    let a = 0;
    let b = this.text.length;
    while (a < b && /\s/.test(this.text[a]!)) a++;
    while (b > a && /\s/.test(this.text[b - 1]!)) b--;
    return a === 0 && b === this.text.length ? this : this.slice(a, b);
  }

  /** Splits at runs of two or more line breaks (blank lines). */
  splitBlocks(): TextMap[] {
    const out: TextMap[] = [];
    const re = /\n[ \t ]*(?:\n[ \t ]*)+/g;
    let at = 0;
    for (const m of this.text.matchAll(re)) {
      out.push(this.slice(at, m.index));
      at = m.index + m[0].length;
    }
    out.push(this.slice(at, this.text.length));
    return out.map((b) => b.trim()).filter((b) => /\S/.test(b.text));
  }
}

/** Converts segment edits to per-node edits in node coordinates, sorted per node. */
export function nodeEdits(map: TextMap, edits: readonly Edit[]): Map<number, Edit[]> {
  const out = new Map<number, Edit[]>();
  const push = (node: number, e: Edit) => {
    let list = out.get(node);
    if (!list) out.set(node, (list = []));
    list.push(e);
  };
  for (const e of edits) {
    // contiguous covered range per node, in segment order
    const ranges: { node: number; start: number; end: number }[] = [];
    for (let i = e.start; i < e.end; i++) {
      const n = map.node[i]!;
      if (n < 0) continue;
      const last = ranges[ranges.length - 1];
      if (last && last.node === n) last.end = Math.max(last.end, map.end[i]!);
      else ranges.push({ node: n, start: map.start[i]!, end: map.end[i]! });
    }
    if (ranges.length === 0) {
      // pure insertion, or an edit over virtual chars only: insert next to the nearest real char
      let j = e.start;
      while (j < map.length && map.node[j]! < 0) j++;
      if (j < map.length) push(map.node[j]!, { start: map.start[j]!, end: map.start[j]!, text: e.text });
      else {
        j = e.start - 1;
        while (j >= 0 && map.node[j]! < 0) j--;
        if (j >= 0) push(map.node[j]!, { start: map.end[j]!, end: map.end[j]!, text: e.text });
      }
      continue;
    }
    ranges.forEach((r, k) => push(r.node, { start: r.start, end: r.end, text: k === 0 ? e.text : '' }));
  }
  for (const list of out.values()) list.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

/** Plain text split into blocks separated by blank lines; line breaks inside a block become '\n'. */
export function plainTextBlocks(text: string, node = 0): TextMap[] {
  const all = new TextMap();
  const re = /\r\n|\n|\r/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    all.add(node, at, text.slice(at, m.index));
    all.addCollapsed(node, m.index, m.index + m[0].length, '\n');
    at = m.index + m[0].length;
  }
  all.add(node, at, text.slice(at));
  return all.splitBlocks();
}

/**
 * Line-oriented text (iCalendar, vCard, CSV): one segment per logical line. Folded continuation lines
 * (CRLF followed by a space or tab) are joined, so folding inside a name does not split it.
 */
export function unfoldedLines(text: string, node = 0, fold = true): TextMap[] {
  const out: TextMap[] = [];
  let cur = new TextMap();
  const re = /\r\n|\n|\r/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    cur.add(node, at, text.slice(at, m.index));
    const next = m.index + m[0].length;
    if (fold && (text[next] === ' ' || text[next] === '\t')) {
      at = next + 1; // the fold and its leading whitespace char are not part of the value
      continue;
    }
    out.push(cur);
    cur = new TextMap();
    at = next;
  }
  cur.add(node, at, text.slice(at));
  out.push(cur);
  return out.map((b) => b.trim()).filter((b) => /\S/.test(b.text));
}

/** Applies sorted, non-overlapping edits given in node coordinates to a node's text. */
export function applyNodeEdits(text: string, edits: readonly Edit[] | undefined): string {
  if (!edits || edits.length === 0) return text;
  let out = '';
  let at = 0;
  for (const e of edits) {
    const s = Math.max(e.start, at);
    out += text.slice(at, s) + e.text;
    at = Math.max(at, e.end);
  }
  return out + text.slice(at);
}
