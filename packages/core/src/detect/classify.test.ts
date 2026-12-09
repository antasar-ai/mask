import { describe, expect, it } from 'vitest';
import { Register } from '../register.ts';
import { testLexicon } from '../testing.ts';
import { classifyFullText, type NerModel } from './classify.ts';
import { Scanner } from './scan.ts';

describe('classify', () => {
  it('hands the model at most 2,000 texts per call and reports progress over all of them', async () => {
    const scanner = new Scanner(new Register(testLexicon()), 10_000_000);
    for (let i = 0; i < 4500; i++) scanner.texts.push({ text: `Text ${i}`, path: 'a.txt', kind: 'paragraph' });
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
});
