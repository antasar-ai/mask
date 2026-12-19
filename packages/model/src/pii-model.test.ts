import { describe, expect, it } from 'vitest';
import { decodeWords, tokenStarts } from './pii-model.ts';

describe('tokenStarts', () => {
  it('skips the ▁ the tokenizer puts after newlines and places byte-spelled characters', () => {
    const text = 'Frau Quaschning,\n\nSehr „gut“ 😀';
    const tokens = ['▁Frau', '▁Qu', 'asch', 'ning', ',', '\n\n', '▁Sehr', '▁', '<0xE2>', '<0x80>', '<0x9E>', 'gut', '<0xE2>', '<0x80>', '<0x9C>', '▁', '<0xF0>', '<0x9F>', '<0x98>', '<0x80>'];
    const s = [...tokenStarts(text, tokens)];
    expect(s.map((x) => (x < 0 ? '' : text.slice(x, x + 2)))).toEqual(['Fr', 'Qu', 'as', 'ni', ',\n', '', 'Se', '', '„g', '', '', 'gu', '“ ', '', '', '', '😀', '', '', '']);
  });
});

describe('decodeWords', () => {
  const TYPES = ['ORGANIZATION_NAME', 'PERSON_NAME', 'PHONE_NUMBER'];
  /** One token at the start of each word, with these probabilities (org, person, phone, O) and B- share. */
  const decode = (text: string, words: [org: number, person: number, phone: number, o: number, b: number][], minSoft = 0.05) => {
    const T = TYPES.length + 1;
    const acc = new Float32Array(text.length * T);
    const cnt = new Uint16Array(text.length);
    const bmass = new Float32Array(text.length);
    [...text.matchAll(/[^\s/]+/g)].forEach((m, i) => {
      const [org, person, phone, o, b] = words[i]!;
      acc.set([org, person, phone, o], m.index * T);
      cnt[m.index] = 1;
      bmass[m.index] = b;
    });
    return decodeWords(text, acc, cnt, bmass, TYPES, minSoft);
  };

  it('keeps whitespace scores out of names and averages words across overlapping windows', () => {
    const text = 'Hi\n\n    Lisa Weber';
    const offsets = tokenStarts(text, ['▁Hi', '\n\n', '▁▁▁▁', 'Li', 'sa', '▁Weber']);
    // Li occurs in two windows, sa in one. Lisa averages 0.8 and Weber 1.
    const scores = new Float32Array([0, 1, 0, 1, 0, 1, 1.6, 0.4, 0.8, 0.2, 1, 0]);
    const counts = new Uint16Array([1, 1, 1, 2, 1, 1]);
    const spans = decodeWords(text, scores, counts, new Float32Array(6), ['PERSON_NAME'], 0.05, offsets);
    expect(spans).toEqual([{ start: 8, end: 18, label: 'person', score: expect.closeTo(0.9, 5) }]);
  });

  it('scores a span by the probability of its type, so a threshold means what it says', () => {
    // person wins by a little over O: the score is 0.4, not the 0.65 of everything that is not O
    expect(decode('Okonkwo', [[0.25, 0.4, 0, 0.35, 0.4]])).toEqual([{ start: 0, end: 7, label: 'person', score: expect.closeTo(0.4, 5) }]);
  });

  it('keeps a word O wins as a soft span only when its type has at least minSoft', () => {
    expect(decode('Rolle', [[0.05, 0.2, 0, 0.75, 0.2]])).toEqual([{ start: 0, end: 5, label: 'person', score: expect.closeTo(0.2, 5), soft: true }]);
    expect(decode('Rolle', [[0.05, 0.2, 0, 0.75, 0.2]], 0.25)).toEqual([]);
  });

  it('reads Müller/Schmidt as two people, and 089/1234567 as one phone number', () => {
    const people = decode('Müller/Schmidt', [[0, 0.9, 0, 0.1, 0.9], [0, 0.9, 0, 0.1, 0.2]]);
    expect(people.map((s) => 'Müller/Schmidt'.slice(s.start, s.end))).toEqual(['Müller', 'Schmidt']);
    const phone = decode('089/1234567', [[0, 0, 0.9, 0.1, 0.9], [0, 0, 0.9, 0.1, 0.1]]);
    expect(phone.map((s) => '089/1234567'.slice(s.start, s.end))).toEqual(['089/1234567']);
  });
});
