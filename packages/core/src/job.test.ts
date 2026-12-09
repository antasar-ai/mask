import { describe, expect, it } from 'vitest';
import type { NerModel, NerSpan } from './detect/classify.ts';
import { classifyField } from './detect/scan.ts';
import { textFallbackHandler, textFamilyHandlers } from './formats/text-family.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { fromUtf8, utf8 } from './formats/encoding.ts';
import { MaskJob, type JobFile, type JobOptions } from './job.ts';
import { readRestoreFile, Restorer, writeRestoreFile } from './restore.ts';
import { testLexicon } from './testing.ts';

const registry = () => new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]);
const file = (path: string, text: string): JobFile => {
  const bytes = utf8(text);
  return { path, size: bytes.length, read: async () => bytes };
};

async function run(files: JobFile[], opts: Partial<JobOptions> = {}, model?: NerModel) {
  const job = new MaskJob(testLexicon(), registry(), opts);
  for (const f of files) await job.scanFile(f);
  await job.classify(model);
  job.skipQuestions();
  const out = new Map<string, string>();
  for (const f of files) {
    const r = await job.writeFile(f);
    if (r) out.set(r.path, fromUtf8(r.bytes));
  }
  return { job, out };
}

const CSV = `Key,Summary,Assignee,Reporter,Description
PHX-101,Datenmigration vorbereiten,Anna Müller,"Zimmermann, Rolf",Bitte mit Herrn Zimmermann abstimmen. Max Koch prüft die Schnittstelle.
PHX-102,Abnahme planen,Max Koch,Anna Müller,Die Helix Logistik GmbH liefert die Testdaten bis Freitag.
PHX-103,Risiko Budget,Sabine Brandt,Anna Müller,"Kontakt: anna.mueller@helix-logistik.de, Tel. 089 1234567"
`;

const MAIL = `Hallo Anna,

anbei der Statusbericht. Die Abstimmung mit Herrn Zimmermann ist für Montag geplant.
Der Koch in der Kantine hat gekündigt, das ist kein Projektthema.

Viele Grüße
Max Koch
Helix Logistik GmbH | Hauptstraße 12, 80331 München
`;

describe('classifyField', () => {
  it('reads person, org and address columns', () => {
    expect(classifyField('Assignee')).toBe('person');
    expect(classifyField('Verantwortlich')).toBe('person');
    expect(classifyField('fields.assignee.displayName')).toBe('person');
    expect(classifyField('Kunde')).toBe('org');
    expect(classifyField('Straße')).toBe('address');
    expect(classifyField('Summary')).toBeUndefined();
    expect(classifyField('fields.summary')).toBeUndefined();
  });
});

describe('MaskJob without the model', () => {
  it('finds people, companies and contact data and replaces them everywhere', async () => {
    const { job, out } = await run([file('export/jira.csv', CSV), file('mails/status.txt', MAIL)]);
    const csv = out.get('export/jira.csv')!;
    const mail = out.get('mails/status.txt')!;
    for (const leak of ['Müller', 'Zimmermann', 'Rolf', 'Anna', 'Brandt', 'Sabine', 'Helix', 'anna.mueller', '1234567', 'Hauptstraße']) {
      expect(csv + mail, leak).not.toContain(leak);
    }
    // structure stays
    expect(csv.split('\n')[0]).toBe('Key,Summary,Assignee,Reporter,Description');
    expect(csv).toContain('PHX-101');
    expect(csv).toContain('Logistik GmbH');
    expect(mail).toContain('80331 München');
    // the same person gets the same substitute in every file
    const assignee = csv.split('\n')[1]!.split(',')[2]!;
    expect(csv.split('\n')[2]!.split(',')[3]).toBe(assignee);
    // "Der Koch in der Kantine" is a word, not a name
    expect(mail).toContain('Der Koch in der Kantine');
    expect(mail).not.toMatch(/Max Koch/);
    // emails go to .example
    expect(csv).toMatch(/@[a-z-]+\.example/);
    expect(job.summary().written).toBe(2);
  });

  it('keeps words the user marked as never mask', async () => {
    const { out } = await run([file('a.txt', 'Hallo Anna,\nbitte Brandt informieren.\nViele Grüße\nMax Koch')], { neverMask: ['Brandt'] });
    expect(out.get('a.txt')).toContain('Brandt');
    expect(out.get('a.txt')).not.toContain('Anna');
  });

  it('masks custom words and file names', async () => {
    const { out } = await run([file('Phoenix/Statusbericht_Mueller.txt', 'Projekt Phoenix: Herr Müller übernimmt.')], { customWords: ['Phoenix'] });
    const [path, text] = [...out.entries()][0]!;
    expect(path).not.toMatch(/Phoenix|Mueller/);
    expect(text).not.toMatch(/Phoenix|Müller/);
  });

  it('uses placeholders when asked', async () => {
    const { out } = await run([file('a.csv', 'Name,Rolle\nAnna Müller,PL\nRolf Zimmermann,Architekt\n')], { style: 'placeholder' });
    expect(out.get('a.csv')).toMatch(/Person_00\d/);
    expect(out.get('a.csv')).not.toMatch(/Müller|Zimmermann/);
  });

  it('writes a restore file that puts names back', async () => {
    const { job, out } = await run([file('a.csv', CSV)]);
    const bytes = await writeRestoreFile(job.restoreData(), 'geheim');
    await expect(readRestoreFile(bytes, 'falsch')).rejects.toThrow('Wrong password');
    const data = await readRestoreFile(bytes, 'geheim');
    const back = new Restorer(data.entries).restore(out.get('a.csv')!).text;
    expect(back).toContain('Zimmermann');
    expect(back).toContain('Müller');
  });

  it('skips images and reports why', async () => {
    const job = new MaskJob(testLexicon(), registry());
    const r = await job.scanFile({ path: 'scan.png', size: 10, read: async () => new Uint8Array(10) });
    expect(r.status).toBe('skipped');
    expect(r.reason).toBe('image');
  });
});

describe('MaskJob with a model', () => {
  // A fake model that labels one unknown surname.
  const fake: NerModel = {
    id: 'fake',
    async detect(texts) {
      return texts.map((t) => {
        const out: NerSpan[] = [];
        for (const m of t.matchAll(/Quaschning/g)) out.push({ start: m.index, end: m.index + 10, label: 'person', score: 0.92 });
        return out;
      });
    },
  };

  it('masks names that only the model knows', async () => {
    const text = 'Das Review mit Quaschning ist verschoben. Quaschning meldet sich. Die Migration läuft.';
    const { out } = await run([file('a.txt', text)], {}, fake);
    expect(out.get('a.txt')).not.toContain('Quaschning');
    expect(out.get('a.txt')).toContain('Migration');
  });

  it('leaves the name in basic detection without the model', async () => {
    const text = 'Das Review mit Quaschning ist verschoben.';
    const { out } = await run([file('a.txt', text)], { detection: 'basic' }, fake);
    expect(out.get('a.txt')).toContain('Quaschning');
  });
});

describe('trimPersonSpan', () => {
  it('keeps only the name-like words of a model span', async () => {
    const { trimPersonSpan } = await import('./detect/classify.ts');
    const lex = testLexicon();
    expect(trimPersonSpan('Herrn Quaschning ist verschoben', lex)).toBe('Quaschning');
    expect(trimPersonSpan('Max Müller eskaliert', lex)).toBe('Max Müller');
    expect(trimPersonSpan('Dr. Claudia Brenner', lex)).toBe('Claudia Brenner');
    expect(trimPersonSpan('Hr', lex)).toBeUndefined();
    expect(trimPersonSpan('Jan van der Berg', lex)).toBe('Jan van der Berg');
  });
});

describe('surnames with particles', () => {
  it('replaces "van den Berg" although "den Berg" reads as a word, and keeps "den Berg hinauf"', async () => {
    const lex = { ...(await import('./testing.ts')).TEST_LEXICON };
    lex.surnames = [...lex.surnames, { n: 'Berg', w: true }];
    lex.dictionary = [...lex.dictionary, 'berg', 'hinauf', 'geht', 'es', 'den'];
    const { Lexicon } = await import('./lexicon.ts');
    const job = new MaskJob(new Lexicon(lex), registry(), {});
    const text = 'Name,Rolle\nEmilio van den Berg,PL\n';
    const note = 'Morgen geht es den Berg hinauf. Danach informiert van den Berg das Team.';
    for (const f of [file('a.csv', text), file('b.txt', note)]) await job.scanFile(f);
    await job.classify(undefined);
    job.skipQuestions();
    const out = fromUtf8((await job.writeFile(file('b.txt', note)))!.bytes);
    expect(out).toContain('den Berg hinauf');
    expect(out).not.toContain('van den Berg das');
    expect(out).toMatch(/van den \p{Lu}\p{L}+ das Team/u);
  });
});
