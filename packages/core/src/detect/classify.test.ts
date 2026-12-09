import { describe, expect, it } from 'vitest';
import { Register } from '../register.ts';
import { testLexicon } from '../testing.ts';
import { classifyFullText, type NerModel } from './classify.ts';
import { Scanner } from './scan.ts';
import { parsePersonName } from './names.ts';

describe('classify', () => {
  it('reads a sentence in an author field as no name, a name with a particle as one', () => {
    const lex = testLexicon();
    expect(parsePersonName('This is the Author', lex)).toBeUndefined();
    expect(parsePersonName('Project Owner', lex)).toBeUndefined();
    expect(parsePersonName('SERVER', lex)).toBeUndefined();
    expect(parsePersonName('Koch', lex)?.last).toBe('Koch');
    expect(parsePersonName('Ludwig van Beethoven', lex)?.first).toBe('Ludwig');
  });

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

  it('reads a repeated piece once and gives every copy its spans', async () => {
    const scanner = new Scanner(new Register(testLexicon()), 10_000_000);
    for (const path of ['a.txt', 'b.txt']) scanner.texts.push({ text: 'Abgestimmt mit Okonkwo', path, kind: 'paragraph' });
    const seen: string[] = [];
    const progress: [number, number][] = [];
    const model: NerModel = {
      id: 'one-name',
      detect: async (texts, onProgress) => {
        onProgress?.(1, 2);
        onProgress?.(2, 2);
        return texts.map((t) => {
          seen.push(t);
          return [{ start: t.indexOf('Okonkwo'), end: t.indexOf('Okonkwo') + 7, label: 'person' as const, score: 0.99 }];
        });
      },
    };
    await classifyFullText(scanner, model, 0.5, (d, t) => progress.push([d, t]));
    expect(seen).toEqual(['Abgestimmt mit Okonkwo']);
    expect([...scanner.reg.last.get('okonkwo')!.files]).toEqual(['a.txt', 'b.txt']);
    // progress in characters, evenly within a call
    expect(progress).toEqual([[11, 22], [22, 22]]);
  });
});
