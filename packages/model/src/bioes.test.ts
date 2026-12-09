import { describe, expect, it } from 'vitest';
import { parseLabels, softmaxRows, spansFromPath, transitions, viterbi } from './bioes.ts';
import { tokenOffsets } from './offsets.ts';

const id2label: Record<string, string> = { '0': 'O' };
['account_number', 'private_address', 'private_date', 'private_email', 'private_person', 'private_phone', 'private_url', 'secret'].forEach((t, i) => {
  ['B', 'I', 'E', 'S'].forEach((tag, j) => (id2label[String(1 + i * 4 + j)] = `${tag}-${t}`));
});
const labels = parseLabels(id2label);
const n = labels.length;
const id = (l: string) => Number(Object.entries(id2label).find(([, v]) => v === l)![0]);

function logits(rows: [string, number][][]): Float32Array {
  const out = new Float32Array(rows.length * n).fill(-5);
  rows.forEach((r, t) => r.forEach(([l, v]) => (out[t * n + id(l)] = v)));
  return out;
}

describe('viterbi', () => {
  it('never returns an invalid BIOES path', () => {
    // argmax alone would give I-person at token 0 and E-phone at token 2
    const lg = logits([[['I-private_person', 3], ['B-private_person', 2.5]], [['E-private_person', 3]], [['E-private_phone', 2], ['O', 1.9]]]);
    const { logp } = softmaxRows(lg, 3, n);
    const path = [...viterbi(logp, 3, labels, transitions(labels))].map((k) => id2label[k]);
    expect(path).toEqual(['B-private_person', 'E-private_person', 'O']);
  });

  it('turns the path into spans with scores, and marks soft spans off the path', () => {
    const lg = logits([[['S-private_person', 4]], [['O', 4]], [['O', 1], ['S-private_person', 0.6]]]);
    const { logp, probs } = softmaxRows(lg, 3, n);
    const path = viterbi(logp, 3, labels, transitions(labels));
    const spans = spansFromPath(path, probs, labels, 0.05);
    expect(spans[0]).toMatchObject({ start: 0, end: 1, soft: false });
    expect(spans[0]!.score).toBeGreaterThan(0.9);
    expect(spans[1]).toMatchObject({ start: 2, end: 3, soft: true });
  });
});

describe('tokenOffsets', () => {
  it('maps byte-level tokens to character offsets, umlauts included', () => {
    // "Hä llo" in GPT-2 byte alphabet: H, Ã¤ (two bytes of ä), Ġllo
    const text = 'Hä llo';
    const { start, end } = tokenOffsets(text, ['H', 'Ã¤', 'Ġllo']);
    expect([...start]).toEqual([0, 1, 2]);
    expect([...end]).toEqual([1, 2, 6]);
  });

  it('widens a token that ends inside a character', () => {
    const { start, end } = tokenOffsets('ä', ['Ã', '¤']);
    expect([...start]).toEqual([0, 0]);
    expect([...end]).toEqual([1, 1]);
  });
});
