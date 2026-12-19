// Enterprise noise: words, numbers and addresses every company folder is full of that look like names, IDs, phones,
// secrets or streets to a rule. With the real word lists and a model that marks only the real companies and people,
// none of them is replaced, no file is held, and the real ones still go. The files are fixtures/traps/noise.txt and
// accounts.csv; probes/precision.ts and probes/traps.ts run them with the real model.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEXICON_FILES, parseLexiconFiles, type LexiconFiles } from './data.ts';
import type { NerLabel, NerModel, NerSpan } from './detect/classify.ts';
import { parseUsername } from './detect/names.ts';
import { fromUtf8, utf8 } from './formats/encoding.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { textFallbackHandler, textFamilyHandlers } from './formats/text-family.ts';
import { MaskJob, type JobFile, type JobOptions } from './job.ts';
import { Lexicon } from './lexicon.ts';
import { namesModel } from './testing.ts';

const DATA = join(import.meta.dirname, '../data');
const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(DATA, f), 'utf8')])) as LexiconFiles));
const file = (path: string, text: string): JobFile => {
  const b = utf8(text);
  return { path, size: b.length, read: async () => b };
};

/** A model that marks each match of a pattern (all of it) with its label. */
const answers = (list: [RegExp, NerLabel][]): NerModel => ({
  id: 'noise',
  async detect(texts) {
    return texts.map((t) => list.flatMap(([re, label]) => [...t.matchAll(re)].map((m): NerSpan => ({ start: m.index, end: m.index + m[0].length, label, score: 0.95 }))));
  },
});

async function mask(files: JobFile[], model: NerModel, opts: Partial<JobOptions> = {}) {
  const job = new MaskJob(lex, new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]), { seed: 'noise', ...opts });
  for (const f of files) await job.scanFile(f);
  await job.classify(model);
  const out = new Map<string, string>();
  for (const f of files) {
    const r = await job.writeFile(f);
    if (r) out.set(f.path, fromUtf8(r.bytes));
  }
  return { job, out };
}

const TRAPS = join(import.meta.dirname, '../../../fixtures/traps');
const trap = (name: string) => file(name, readFileSync(join(TRAPS, name), 'utf8'));
const MODEL = answers([
  [/Deutsche Post AG|Helix Systemhaus GmbH|Nordic Solutions GmbH|Nordic Solutions/g, 'org'],
  [/Anna Weißhaupt/g, 'person'],
]);

describe('enterprise noise', () => {
  it('keeps a lowercase surname in a model span local and leaves trailing prose alone', async () => {
    const { out } = await mask([
      file('a.txt', 'Ewa krajewska. Anna wartet.'),
      file('b.txt', 'krajewska'),
    ], namesModel(['Ewa krajewska', 'Anna wartet']));
    expect(out.get('a.txt')).not.toContain('krajewska');
    expect(out.get('a.txt')).toContain('wartet.');
    expect(out.get('b.txt')).toBe('krajewska');
  });

  it('keeps a weak company prediction local until a longer company name confirms it', async () => {
    const model: NerModel = {
      id: 'weak',
      detect: async (texts) => texts.map((text) => {
        const start = text.toLowerCase().indexOf('novera');
        if (start < 0 || text.includes('Budget')) return [];
        const full = text.includes('Novera Handel GmbH');
        const name = full ? 'Novera Handel GmbH' : 'Novera';
        return [{ start, end: start + name.length, label: 'org', score: full ? 0.95 : 0.38 }];
      }),
    };
    const files = [file('a.txt', 'Supplier: Novera'), file('b.txt', 'Budget Novera'), file('d.txt', 'Supplier: novera')];
    const { out } = await mask(files, model);
    expect(out.get('a.txt')).not.toContain('Novera');
    expect(out.get('b.txt')).toBe('Budget Novera');
    expect(out.get('d.txt')).not.toContain('novera');
    const confirmed = await mask([...files, file('c.txt', 'Novera Handel GmbH')], model);
    expect(confirmed.out.get('b.txt')).not.toContain('Novera');
  });

  it('masks a rare company name even where the model missed it', async () => {
    const { out } = await mask([file('a.txt', 'Supplier: Zeta'), file('b.txt', 'Zeta')], answers([[/(?<=Supplier: )Zeta/g, 'org']]));
    expect(out.get('a.txt')).not.toContain('Zeta');
    expect(out.get('b.txt')).not.toContain('Zeta');
  });

  it.each(['Controlling', 'Controlling GmbH'])('limits the common word in %s to company contexts', async (org) => {
    const { out } = await mask([
      file('a.txt', 'Supplier: ' + org),
      file('b.txt', 'Controlling approves the budget.'),
    ], answers([[/(?<=Supplier: )Controlling(?: GmbH)?/g, 'org']]));
    expect(out.get('a.txt')).not.toContain('Controlling');
    expect(out.get('b.txt')).toBe('Controlling approves the budget.');
  });

  it('replaces none of it, holds no file, and still masks the real companies and people', async () => {
    const { job, out } = await mask([trap('noise.txt'), trap('accounts.csv')], MODEL, { neverMask: ['Nordic Solutions GmbH'] });
    for (const f of job.files.values()) expect(f.status, `${f.path}: ${f.detail}`).toBe('written');
    const notes = out.get('noise.txt')!;
    for (const kept of [
      'Die Post kommt morgen, bitte post it.',
      'das Systemhaus prüft die Medizintechnik.',
      'Firewall 2 und Kopfzeile 1 am Arbeitsplatz 4 prüfen.',
      'Passwort: KeePass, Token: OAuth2, Spin: 2026, Login: offen.',
      'Zeitstempel 1734608400000, Kostenstelle 0000012345.',
      'Nordic Solutions GmbH bleibt, Nordic Solutions auch.',
    ]) expect(notes).toContain(kept);
    for (const gone of ['Deutsche Post AG', 'Helix', 'Weißhaupt', 'company.de']) expect(notes).not.toContain(gone);
    // a note in a cell stays; a password, a staff number and a login go
    const cells = out.get('accounts.csv')!;
    expect(cells.split('\n')[1]).toBe('offen,unbekannt,[[secret]]');
    expect(cells.split('\n')[2]).toBe('[[id]],[[id]],[[secret]]');
    // no person from the words of an address, and no global stand-in for a word
    for (const w of ['invoicing', 'ops', 'dev', 'job', 'portal', 'offen', 'keepass']) expect(job.reg.first.has(w) || job.reg.last.has(w), w).toBe(false);
    expect(job.reg.maskedLiterals(job.options.groups).map((l) => l.text).sort()).toEqual(['PN-556849', 'Sommer2024!', 'anna.weisshaupt']);
  });

  it('reads no name from a mailbox that is made of words', () => {
    for (const local of ['e-invoicing', 'e.learning', 'dev-ops', 'job-portal']) expect(parseUsername(local, lex), local).toBeUndefined();
    expect(parseUsername('max.mueller', lex)).toEqual({ first: 'Max', last: 'Mueller' });
    expect(parseUsername('juergen.weisshaupt', lex)).toEqual({ first: 'Juergen', last: 'Weisshaupt' });
    expect(parseUsername('m.mueller', lex)).toEqual({ last: 'Mueller' });
  });

  it('masks a compound noun the model alone read as a name only where it marked it', async () => {
    const text = 'Stammdatenpflege übernimmt das.\n\nDie Stammdatenpflege ist offen. Jürgen Weißhaupt leitet, Weißhaupt prüft.\n';
    const { job, out } = await mask([file('a.txt', text)], answers([[/^Stammdatenpflege|Jürgen Weißhaupt/gm, 'person']]));
    const o = out.get('a.txt')!;
    expect(job.files.get('a.txt')!.status).toBe('written');
    expect(o).not.toMatch(/^Stammdatenpflege übernimmt/);
    expect(o).toContain('Die Stammdatenpflege ist offen.');
    // a surname that reads as a compound (Weiß + Haupt) is a name once a full name shows it
    expect(o).not.toContain('Weißhaupt');
  });

  it('replaces a street named like a word only with its number', async () => {
    const text = 'Lieferung an Markt 5, 12345 Neustadt. Der Markt wächst.\n';
    const { out } = await mask([file('a.txt', text)], answers([[/Markt 5, 12345 Neustadt/g, 'address']]));
    const o = out.get('a.txt')!;
    expect(o).not.toContain('Markt 5');
    expect(o).toMatch(/\[\[\S+ 5\]\], 12345 Neustadt/);
    expect(o).toContain('Der Markt wächst.');
  });
});
