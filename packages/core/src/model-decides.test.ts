// The model decides who is a person or a company. Rules on running text (a known first name before a capitalised
// word, "Last, First", a sign-off) and legal forms only propose: what the model reads as no name stays. The fake
// model answers as the real one (bardsai EU PII v3, int8) did when the job read these files; probes/traps.ts runs
// them with the real model.
// Once someone is known (Mark Young, from the mail header), their surname is replaced wherever it reads as a name,
// "Young teams" too: the model misses such a surname on its own ("Freund ist informiert"), so it cannot decide
// there. The leak benchmark showed that: 194 leaks at scale 8 when it did, 1 when it did not.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEXICON_FILES, parseLexiconFiles, type LexiconFiles } from './data.ts';
import type { NerLabel, NerModel, NerSpan } from './detect/classify.ts';
import { emlHandler } from './formats/eml.ts';
import { fromUtf8 } from './formats/encoding.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { textFallbackHandler, textFamilyHandlers } from './formats/text-family.ts';
import { MaskJob, type JobFile } from './job.ts';
import { Lexicon } from './lexicon.ts';

const DATA = join(import.meta.dirname, '../data');
const lexicon = () => new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(DATA, f), 'utf8')])) as LexiconFiles));
const TRAPS = join(import.meta.dirname, '../../../fixtures/traps');
const trap = (name: string): JobFile => {
  const bytes = new Uint8Array(readFileSync(join(TRAPS, name)));
  return { path: name, size: bytes.length, read: async () => bytes };
};

/** What the real model marks in these files: each match of a pattern is one span (group 1 if there is one). */
const ANSWERS: [RegExp, NerLabel, number, boolean?][] = [
  [/Sabine Becker|Frau (Becker)/g, 'person', 0.99],
  [/(?:Dr\. )?(Thomas Schmidt)|(Thomas) gibt/g, 'person', 0.95],
  [/Jonas Koch|(Jonas) prüft/g, 'person', 0.99],
  [/Herrn (Koch)/g, 'person', 0.96],
  [/Der (Koch) in/g, 'person', 0.93],
  [/Leyla Öztürk|(Leyla) mit/g, 'person', 0.91],
  [/Herr (Weiß)/g, 'person', 0.99],
  [/Peter Bauer/g, 'person', 0.97],
  [/(Bauer) & Partner/g, 'person', 0.41, true],
  [/Brandt Logistik GmbH/g, 'org', 0.98],
  [/^(Mark)$/gm, 'person', 0.5, true],
  [/Mark Young/g, 'person', 1],
  [/Grace Lin|Hi (Grace)/g, 'person', 1],
  [/as (Grant) mentioned/g, 'person', 1],
  [/Will Turner/g, 'person', 0.97],
  [/like (Will)|for (Will)$/gm, 'person', 0.86],
  [/with (Rose)/g, 'person', 1],
  [/(Jordan) (?:sent|office)/g, 'org', 1],
  [/owned by (Northwind)/g, 'org', 1],
];

const oracle: NerModel = {
  id: 'oracle',
  async detect(texts) {
    return texts.map((t) => {
      const out: NerSpan[] = [];
      for (const [re, label, score, soft] of ANSWERS) {
        for (const m of t.matchAll(re)) {
          const k = m.slice(1).findIndex((g) => g !== undefined) + 1;
          const start = m.index + (k ? m[0].indexOf(m[k]!) : 0);
          out.push({ start, end: start + (k ? m[k]! : m[0]).length, label, score, ...(soft ? { soft } : {}) });
        }
      }
      return out;
    });
  },
};

async function mask(model: NerModel | undefined) {
  const files = ['status.txt', 'mail.eml', 'tickets.csv'].map(trap);
  const job = new MaskJob(lexicon(), new HandlerRegistry([emlHandler, ...textFamilyHandlers, textFallbackHandler]), { seed: 'traps', markStandIns: false, detection: model ? 'thorough' : 'basic' });
  for (const f of files) await job.scanFile(f);
  await job.classify(model);
  job.skipQuestions();
  const out = new Map<string, string>();
  for (const f of files) {
    const r = await job.writeFile(f);
    out.set(f.path, r ? fromUtf8(r.bytes) : `skipped: ${job.files.get(f.path)?.detail}`);
  }
  return out;
}

describe('the model decides', () => {
  it('keeps the ordinary words that rules on the word lists read as names', async () => {
    const out = await mask(oracle);
    const status = out.get('status.txt')!;
    const mail = out.get('mail.eml')!;
    const tickets = out.get('tickets.csv')!;
    // "Kunde" is on the surname list; the model reads "Brandt Logistik GmbH" as the company
    expect(status).toContain('Kunde meldet:');
    expect(tickets).toMatch(/Kunde \S+ Logistik GmbH betroffen/);
    // "Best," closes the mail: no surname of Mark
    expect(mail).toMatch(/^Best,$/m);
    // a surname that is also a word, which the model reads as no person anywhere
    expect(status).toContain('die Rolle des Release-Managers');
    expect(status).toContain('Klein, aber wichtig');
    expect(tickets).toContain("Rolle 'Approver' fehlt");
    expect(tickets).toContain('Lange Wartezeit');
  });

  it('masks what the model is sure of, whole, and what a strong cue names', async () => {
    const out = await mask(oracle);
    const all = [...out.values()].join('\n');
    // "Turner" is a German noun too, "Northwind" reads as two words, "Jordan" is a country: the model is sure
    for (const name of ['Turner', 'Northwind', 'Jordan', 'Becker', 'Öztürk', 'Brandt', 'Weiß', 'Grace', 'Grant mentioned', 'with Rose', 'Peter Bauer', 'Herrn Koch']) expect(all, name).not.toContain(name);
    expect(out.get('mail.eml')).toContain('please grant');
  });


  it('still masks by the lists alone when no model runs', async () => {
    const out = await mask(undefined);
    const status = out.get('status.txt')!;
    for (const name of ['Becker', 'Öztürk', 'Brandt']) expect(status, name).not.toContain(name);
    expect(status).toContain('Der Koch in der Kantine');
  });
});
