import { describe, expect, it } from 'vitest';
import { Register } from '../register.ts';
import { testLexicon } from '../testing.ts';
import { classifyFullText, type NerModel } from './classify.ts';
import { Scanner } from './scan.ts';

describe('classify', () => {
  it('hands the model at most 2,000 texts per call and reports progress over all of them', async () => {
    const scanner = new Scanner(new Register(testLexicon()), 10_000_000);
    for (let i = 0; i < 4500; i++) scanner.texts.push({ text: `Text ${i}`, path: `f${i}.txt`, kind: 'paragraph' });
    const calls: number[] = [];
    const progress: number[] = [];
    const model: NerModel = {
      id: 'counting',
      detect: async (texts, onProgress) => {
        calls.push(texts.length);
        onProgress?.(texts.length, texts.length);
        return texts.map(() => []);
      },
    };
    await classifyFullText(scanner, model, 0.5, (done, total) => progress.push(done / total));
    expect(calls).toEqual([2000, 2000, 500]);
    expect(progress[progress.length - 1]).toBe(1);
  });

  it('reads the pieces of one file as one text and puts each span back into its piece', async () => {
    const scanner = new Scanner(new Register(testLexicon()), 10_000_000);
    for (const text of ['Erreichtes', '- Okonkwo hat die Matrix abgestimmt.']) scanner.texts.push({ text, path: 'a.txt', kind: 'paragraph' });
    scanner.texts.push({ text: 'Okonkwo', path: 'b.txt', kind: 'paragraph' });
    const seen: string[] = [];
    const model: NerModel = {
      id: 'one-name',
      detect: async (texts) =>
        texts.map((t) => {
          seen.push(t);
          const at = t.indexOf('Okonkwo');
          // a span across the two pieces is dropped
          return [{ start: at, end: at + 7, label: 'person' as const, score: 0.99 }, { start: 5, end: 14, label: 'person' as const, score: 0.99 }];
        }),
    };
    await classifyFullText(scanner, model, 0.5);
    expect(seen).toEqual(['Erreichtes\n\n- Okonkwo hat die Matrix abgestimmt.', 'Okonkwo']);
    expect([...scanner.reg.last.keys()]).toEqual(['okonkwo']);
    expect(scanner.reg.last.get('okonkwo')!.contexts.map((c) => c.text.slice(c.at, c.at + 7))).toEqual(['Okonkwo', 'Okonkwo']);
  });
});
