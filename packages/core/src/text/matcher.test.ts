import { describe, expect, it } from 'vitest';
import { fold, Matcher, type Pattern } from './matcher.ts';

// The fold and the automaton as they were before the typed-array rewrite: the reference for equal results.
function referenceFold(text: string) {
  const DROP = /[­​‌‍⁠﻿]/;
  const SPACE = /[\s   ]/;
  const MARK = /\p{M}/u;
  const lower = (ch: string) => (ch.toLowerCase().length === ch.length ? ch.toLowerCase() : ch);
  const out: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  while (i < text.length) {
    let ch = String.fromCodePoint(text.codePointAt(i)!);
    let j = i + ch.length;
    if (DROP.test(ch)) {
      i = j;
      continue;
    }
    if (SPACE.test(ch)) {
      while (j < text.length && (SPACE.test(text[j]!) || DROP.test(text[j]!))) j++;
      out.push(' ');
      from.push(i);
      to.push(j);
      i = j;
      continue;
    }
    while (j < text.length) {
      const next = String.fromCodePoint(text.codePointAt(j)!);
      if (!MARK.test(next)) break;
      ch += next;
      j += next.length;
    }
    for (const c of ch.length > 1 ? ch.normalize('NFC') : ch) {
      const l = lower(c);
      for (let k = 0; k < l.length; k++) {
        out.push(l[k]!);
        from.push(i);
        to.push(j);
      }
    }
    i = j;
  }
  return { text: out.join(''), from, to };
}

function referenceFind<T>(patterns: Pattern<T>[], text: string) {
  const LETTER = /[\p{L}\p{M}]/u;
  const f = referenceFold(text);
  const keys = new Map<string, Pattern<T>[]>();
  const seen = new Set<string>();
  const order: { key: string; p: Pattern<T> }[] = [];
  for (const p of patterns) {
    const key = referenceFold(p.text).text.trim();
    if (!key) continue;
    const d = `${key}\u0000${p.caseSensitive ? p.text : ''}`;
    if (seen.has(d)) continue;
    seen.add(d);
    order.push({ key, p });
    keys.set(key, [...(keys.get(key) ?? []), p]);
  }
  const hits: { start: number; end: number; text: string }[] = [];
  for (let fs = 0; fs < f.text.length; fs++) {
    for (const { key, p } of order) {
      if (!f.text.startsWith(key, fs)) continue;
      const fe = fs + key.length;
      if (fs > 0 && LETTER.test(f.text[fs - 1]!)) continue;
      if (fe < f.text.length && LETTER.test(f.text[fe]!)) continue;
      const start = f.from[fs]!;
      const end = f.to[fe - 1]!;
      if (p.caseSensitive) {
        const found = text.slice(start, end).replace(/[­​‌‍⁠﻿]/g, '').normalize('NFC');
        const want = p.text.normalize('NFC');
        if (found !== want && found !== want.toUpperCase()) continue;
      }
      hits.push({ start, end, text: p.text });
    }
  }
  return hits;
}

const ALPHABET = ['a', 'b', 'e', 'M', 'Ü', 'ü', 'ü', 'é', 'ß', 'İ', 'Σ', ' ', '  ', '\n', '\t', ' ', ' ', ' ', '　', '­', '​', '﻿', '-', '.', '1', '\u{1F600}', '\uD800', 'ǅ', '̈́', 'ﬀ'];

function rng(seed: number) {
  return () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
}

describe('fold', () => {
  it('matches the reference on every BMP unit alone and between letters', () => {
    // one expect for all: 400,000 of them take most of a minute
    const wrong: string[] = [];
    for (let c = 0; c < 0x10000; c++) {
      const ch = String.fromCharCode(c);
      for (const t of [ch, `A${ch}b`]) {
        const a = fold(t);
        const b = referenceFold(t);
        if (a.text !== b.text || a.from.join() !== b.from.join() || a.to.join() !== b.to.join()) wrong.push(`U+${c.toString(16)} in ${JSON.stringify(t)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('matches the reference on random mixed text', () => {
    const r = rng(7);
    for (let n = 0; n < 3000; n++) {
      let t = '';
      const len = Math.floor(r() * 40);
      for (let k = 0; k < len; k++) t += ALPHABET[Math.floor(r() * ALPHABET.length)];
      const a = fold(t);
      const b = referenceFold(t);
      expect(a.text).toBe(b.text);
      expect([...a.from]).toEqual(b.from);
      expect([...a.to]).toEqual(b.to);
    }
  });
});

describe('matcher', () => {
  it('finds the same hits as a brute-force search', () => {
    const r = rng(3);
    const word = () => {
      let w = '';
      const len = 1 + Math.floor(r() * 4);
      for (let k = 0; k < len; k++) w += ALPHABET[Math.floor(r() * ALPHABET.length)];
      return w;
    };
    for (let n = 0; n < 300; n++) {
      const patterns: Pattern<number>[] = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, i) => ({ text: word(), caseSensitive: r() < 0.3, value: i }));
      const m = new Matcher(patterns);
      for (let k = 0; k < 10; k++) {
        let t = '';
        const len = Math.floor(r() * 30);
        for (let q = 0; q < len; q++) t += r() < 0.5 ? patterns[Math.floor(r() * patterns.length)]!.text : ALPHABET[Math.floor(r() * ALPHABET.length)];
        const got = m.findAll(t).map((h) => ({ start: h.start, end: h.end, text: h.pattern.text }));
        const want = referenceFind(patterns, t);
        const key = (h: { start: number; end: number; text: string }) => `${h.start}:${h.end}:${h.text}`;
        expect(got.map(key).sort()).toEqual(want.map(key).sort());
      }
    }
  });

  it('keeps leftmost-longest hits', () => {
    const m = new Matcher([
      { text: 'Anna', caseSensitive: false, value: 1 },
      { text: 'Anna Berg', caseSensitive: false, value: 2 },
      { text: 'Berg', caseSensitive: false, value: 3 },
    ]);
    expect(m.find('Mit ANNA  BERG und Berg.').map((h) => h.pattern.value)).toEqual([2, 3]);
  });

  it('lets a shorter hit through where the longer one around it is not taken', () => {
    const m = new Matcher([
      { text: '@Kwame', caseSensitive: true, value: 1 },
      { text: 'Kwame', caseSensitive: false, value: 2 },
    ]);
    expect(m.find('- [ ] @Kwame: Angebot').map((h) => h.pattern.value)).toEqual([1]);
    expect(m.find('- [ ] @Kwame: Angebot', undefined, (h) => h.pattern.value !== 1).map((h) => [h.pattern.value, h.start])).toEqual([[2, 7]]);
  });
});
