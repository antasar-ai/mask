import { describe, expect, it } from 'vitest';
import { HandlerRegistry } from '../formats/registry.ts';
import { textFamilyHandlers } from '../formats/text-family.ts';
import { MaskJob, type JobFile } from '../job.ts';
import { Register } from '../register.ts';
import { namesModel, testLexicon } from '../testing.ts';
import { classifyFullText, FullTextRead, type NerModel } from './classify.ts';
import { Scanner } from './scan.ts';
import { parsePersonName } from './names.ts';

describe('classify', () => {
  it('uses field labels for context without registering them or losing the value', async () => {
    const scanner = new Scanner(new Register(testLexicon()));
    scanner.segment({ text: 'Anna Schmidt', loc: '1', ctx: { kind: 'cell', field: 'Contact' } }, 'a.csv');
    scanner.segment({ text: 'Pending', loc: '2', ctx: { kind: 'cell', field: 'Acme' } }, 'a.csv');
    await classifyFullText(scanner, namesModel(['Contact: Anna Schmidt'], ['Acme']), 0.3);
    expect([...scanner.reg.pairs.keys()]).toEqual(['anna|schmidt']);
    expect(scanner.reg.orgs.size).toBe(0);
    expect([...scanner.marks.get('a.csv')!.values()]).toEqual([[{ start: 0, end: 12, label: 'person' }]]);
  });

  it('maps names across a long document cut once and preserves the following cell', async () => {
    const name = 'Anna Schmidt';
    const reader = new FullTextRead({
      id: 'exact',
      detect: async (texts) => texts.map((text) => Array.from(text.matchAll(/Anna Schmidt/g), (m) => ({
        label: 'person', score: 1, start: m.index, end: m.index + name.length,
      }))),
    });
    reader.add(' '.repeat(99600) + name + ' '.repeat(384) + name + ' paid', 'log.txt');
    reader.add(name, 'log.txt');
    const found = await reader.finish();
    expect(found.map((spans) => spans.map((s) => [s.start, s.end]))).toEqual([[[99600, 99612], [99996, 100008]], [[0, 12]]]);
  });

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

  it('reads a piece repeated in one file once, and the same piece in another file again, in that file', async () => {
    const scanner = new Scanner(new Register(testLexicon()), 10_000_000);
    for (const path of ['a.txt', 'a.txt', 'b.txt']) scanner.texts.push({ text: 'Abgestimmt mit Okonkwo', path, kind: 'paragraph' });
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
    expect(seen).toEqual(['Abgestimmt mit Okonkwo', 'Abgestimmt mit Okonkwo']);
    expect([...scanner.reg.last.get('okonkwo')!.files]).toEqual(['a.txt', 'b.txt']);
    // progress in characters, evenly within a call
    expect(progress).toEqual([[22, 44], [44, 44]]);
  });

  it('joins a soft span to the sure one next to it, but keeps two sure people apart', async () => {
    const scanner = new Scanner(new Register(testLexicon()), 10_000_000);
    const text = 'Anna Okonkwo, Rolf Zimmermann Sabine Krause';
    scanner.texts.push({ text, path: 'a.txt', kind: 'paragraph', key: 'k', at: 0 });
    const span = (w: string, score: number, soft?: boolean) => ({ start: text.indexOf(w), end: text.indexOf(w) + w.length, label: 'person' as const, score, ...(soft ? { soft } : {}) });
    // the model split "Anna Okonkwo" into a soft "Anna" and a sure "Okonkwo"; the two people after it it read as two
    const model: NerModel = { id: 'split', detect: async () => [[span('Anna', 0.2, true), span('Okonkwo', 0.9), span('Rolf Zimmermann', 0.95), span('Sabine Krause', 0.95)]] };
    await classifyFullText(scanner, model, 0.5);
    expect([...scanner.reg.pairs.values()].map((p) => `${p.first} ${p.last}`)).toEqual(['Anna Okonkwo', 'Rolf Zimmermann', 'Sabine Krause']);
  });

  it('masks a file as the model read it there, whatever file came first', async () => {
    // the model reads "Koch" as a surname under "Last name", as the job under "Job"
    const model: NerModel = {
      id: 'context',
      detect: async (texts) => texts.map((t) => (t.includes('Last name') ? [{ start: t.indexOf('Koch'), end: t.indexOf('Koch') + 4, label: 'person' as const, score: 0.99 }] : [])),
    };
    const run = async (order: string[]) => {
      // Koch is a word too: replaced only where the model marks it
      const job = new MaskJob(testLexicon(), new HandlerRegistry([...textFamilyHandlers]), { seed: 's', markStandIns: false });
      const file = (path: string): JobFile => {
        const bytes = new TextEncoder().encode(`${path === 'names.txt' ? 'Last name' : 'Job'}\n\nKoch\n`);
        return { path, size: bytes.length, read: async () => bytes };
      };
      for (const p of order) await job.scanFile(file(p));
      await job.classify(model);
      return Object.fromEntries(await Promise.all(['names.txt', 'job.txt'].map(async (p) => [p, new TextDecoder().decode((await job.writeFile(file(p)))!.bytes)])));
    };
    const one = await run(['names.txt', 'job.txt']);
    expect(await run(['job.txt', 'names.txt'])).toEqual(one);
    expect(one['job.txt']).toContain('Koch');
    expect(one['names.txt']).not.toContain('Koch');
  });
});
