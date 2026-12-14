// Write workers: a job rebuilt from writeSnapshot() must write every file byte for byte as the job
// that scanned the folder, and the restore file must hold the same substitutes.

import { describe, expect, it } from 'vitest';
import { writeDocx } from '../../../tools/fixtures/src/office.ts';
import { writeEml } from '../../../tools/fixtures/src/writers/eml.ts';
import { utf8 } from './formats/encoding.ts';
import { buildXlsx } from './formats/ooxml/fixtures-xlsx.ts';
import { docxHandler } from './formats/docx.ts';
import { emlHandler } from './formats/eml.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { textFallbackHandler, textFamilyHandlers } from './formats/text-family.ts';
import { xlsxHandler } from './formats/xlsx.ts';
import { MaskJob, type JobFile, type JobOptions } from './job.ts';
import { Register } from './register.ts';
import { namesModel, testLexicon, writeBothWays } from './testing.ts';

const file = (path: string, bytes: Uint8Array | string): JobFile => {
  const b = typeof bytes === 'string' ? utf8(bytes) : bytes;
  return { path, size: b.length, read: async () => b };
};

const CSV = `Key,Summary,Assignee,Reporter,Description
PHX-101,Datenmigration vorbereiten,Anna Müller,"Zimmermann, Rolf",Bitte mit Herrn Zimmermann abstimmen. Max Koch prüft die Schnittstelle.
PHX-102,Abnahme planen,Max Koch,Anna Müller,Die Helix Logistik GmbH liefert die Testdaten bis Freitag.
PHX-103,Risiko Budget,Sabine Brandt,Anna Müller,"Kontakt: anna.mueller@helix-logistik.de, Tel. 089 1234567"
`;

const JSON_ISSUES = JSON.stringify({
  issues: [
    { key: 'PHX-7', fields: { summary: 'Phoenix Rollout', assignee: { displayName: 'Petra Lehmann', emailAddress: 'petra.lehmann@helix-logistik.de' } } },
    { key: 'PHX-8', fields: { summary: 'Schnittstelle testen', reporter: { displayName: 'Thomas Krause' } } },
  ],
});

async function corpus(): Promise<JobFile[]> {
  const docx = await writeDocx({
    title: 'Statusbericht Phoenix',
    creator: 'Julia Hoffmann',
    lastModifiedBy: 'Stefan Wagner',
    header: 'Helix Logistik GmbH',
    blocks: [
      { kind: 'h', text: 'Status Projekt Phoenix' },
      { kind: 'p', text: 'Frau Hoffmann und Herr Zimmermann haben die Abnahme mit Klaus Becker besprochen.', comment: { author: 'Katrin Fischer', initials: 'KF', text: 'Bitte mit Rolf Zimmermann klären.' } },
      { kind: 'table', rows: [['Name', 'Rolle'], ['Julia Hoffmann', 'Projektleitung'], ['Michael Weber', 'Test']] },
      { kind: 'tracked', before: 'Freigabe durch ', insAuthor: 'Laura Schmidt', ins: 'Laura Schmidt', delAuthor: 'Laura Schmidt', del: 'Anna Müller', after: ' am Montag.' },
    ],
  });
  const eml = writeEml({
    from: { name: 'Jürgen Müller', email: 'juergen.mueller@helix-logistik.de' },
    to: [{ name: 'Sabine Brandt', email: 'sabine.brandt@helix-logistik.de' }],
    subject: 'AW: Phoenix – Termin mit Herrn Zimmermann',
    date: new Date('2026-03-04T10:00:00Z'),
    bodyText: 'Hallo Sabine,\n\nder Termin mit Rolf Zimmermann steht.\n\nViele Grüße\nJürgen Müller\nHelix Logistik GmbH',
  });
  return [
    file('Projekt/Statusbericht Hoffmann.docx', docx),
    file('Projekt/Team.xlsx', buildXlsx()),
    file('Mails/Termin.eml', eml),
    file('export/jira.csv', CSV),
    file('export/issues.json', JSON_ISSUES),
    // both names mask to the same file name: the second one written gets "(2)"
    file('Notizen/Protokoll Müller.txt', 'Protokoll: Anna Müller, Max Koch, Rolf Zimmermann.'),
    file('Notizen/Protokoll Mueller.txt', 'Protokoll: Anna Müller und Sabine Brandt.'),
    file('Notizen/Foto.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
  ];
}

const handlers = () => new HandlerRegistry([docxHandler, xlsxHandler, emlHandler, ...textFamilyHandlers, textFallbackHandler]);

describe('Register.peopleCount', () => {
  it('counts a double surname once', () => {
    const reg = new Register(testLexicon());
    reg.addName('Ada', 'Okonkwo-Brandtner', 'model', 0.95);
    for (const part of ['Okonkwo', 'Brandtner']) reg.addName(undefined, part, 'model', 0.95);
    expect(reg.peopleCount()).toBe(1);
  });
});

describe('Register.fromSnapshot', () => {
  it('keeps the gender hints, so every write worker picks the same first names', () => {
    const reg = new Register(testLexicon());
    reg.hintGender('Kim', 'f');
    expect(Register.fromSnapshot(testLexicon(), reg.snapshot()).genderHints).toEqual(new Map([['kim', -1]]));
  });
});

describe('MaskJob.fromSnapshot', () => {
  for (const style of ['realistic', 'placeholder'] as const) {
    it(`writes the same bytes and the same restore entries as the scanning job (${style})`, async () => {
      const files = await corpus();
      // the small test lexicon does not know example.com; the real never-mask list does
      const options: Partial<JobOptions> = { style, seed: 'parity', customWords: ['Phoenix'], neverMask: ['example'] };
      const people = ['Anna Müller', 'Zimmermann, Rolf', 'Rolf Zimmermann', 'Zimmermann', 'Max Koch', 'Sabine Brandt', 'Sabine', 'Petra Lehmann', 'Thomas Krause', 'Julia Hoffmann', 'Hoffmann', 'Stefan Wagner', 'Klaus Becker', 'Katrin Fischer', 'Michael Weber', 'Laura Schmidt', 'Jürgen Müller', 'Müller', 'Mueller'];
      const model = namesModel(people, ['Helix Logistik GmbH']);
      const { one, coordinator, helper, single, parallel } = await writeBothWays(() => new MaskJob(testLexicon(), handlers(), options), files, (j) => {
        j.addName('Lehmann');
        j.skipQuestions();
      }, model);

      expect(single.filter(Boolean).length).toBeGreaterThanOrEqual(7);
      expect(parallel.map((r) => r?.path)).toEqual(single.map((r) => r?.path));
      for (let i = 0; i < files.length; i++) expect(parallel[i]?.bytes, files[i]!.path).toEqual(single[i]?.bytes);
      expect(single.some((r) => r?.path.includes('(2)'))).toBe(true);
      // something was masked in every written file
      expect([...one.files.values()].filter((f) => f.status === 'written').every((f) => (f.replacements ?? 0) > 0)).toBe(true);

      expect([...coordinator.files.values()]).toEqual([...one.files.values()]);
      expect(coordinator.summary()).toEqual(one.summary());
      const entries = one.restoreData().entries;
      expect(entries.length).toBeGreaterThan(10);
      expect(coordinator.restoreData().entries).toEqual(entries);
      expect(helper.restoreData().entries).toEqual(entries);
    });
  }
});
