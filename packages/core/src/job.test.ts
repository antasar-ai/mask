import { describe, expect, it } from 'vitest';
import type { NerModel, NerSpan } from './detect/classify.ts';
import { readField } from './detect/fields.ts';
import { textFallbackHandler, textFamilyHandlers } from './formats/text-family.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { emlHandler } from './formats/eml.ts';
import { fromUtf8, utf8 } from './formats/encoding.ts';
import { MaskJob, scanContent, type JobFile, type JobOptions } from './job.ts';
import { readRestoreFile, Restorer, restoreFiles, writeRestoreFile } from './restore.ts';
import { namesModel, TEST_LEXICON, testLexicon, writeBothWays } from './testing.ts';
import { Lexicon } from './lexicon.ts';

const registry = () => new HandlerRegistry([emlHandler, ...textFamilyHandlers, textFallbackHandler]);
const file = (path: string, text: string): JobFile => {
  const bytes = utf8(text);
  return { path, size: bytes.length, read: async () => bytes };
};

async function run(files: JobFile[], opts: Partial<JobOptions> = {}, model?: NerModel) {
  const job = new MaskJob(testLexicon(), registry(), opts);
  for (const f of files) await job.scanFile(f);
  await job.classify(model);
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

/** What the model marks in CSV and MAIL ("Zimmermann, Rolf" as one name). */
const PEOPLE = namesModel(['Anna Müller', 'Zimmermann, Rolf', 'Zimmermann', 'Max Koch', 'Sabine Brandt', 'Anna'], ['Helix Logistik GmbH'], ['Hauptstraße 12, 80331 München']);

describe('readField', () => {
  it('reads the cue of a header as written and of a JSON path by its last key', () => {
    expect(readField('Pers.-Nr.').cue).toBe('id');
    expect(readField('employees[].phone').cue).toBe('phone');
    expect(readField('Geb.-Datum').cue).toBe('date');
    expect(readField('Kunde').cue).toBeUndefined();
  });
});

describe('MaskJob', () => {
  it('replaces the people and companies the model marks, and contact data, everywhere', async () => {
    const { job, out } = await run([file('export/jira.csv', CSV), file('mails/status.txt', MAIL)], {}, PEOPLE);
    const csv = out.get('export/jira.csv')!;
    const mail = out.get('mails/status.txt')!;
    for (const leak of ['Müller', 'Zimmermann', 'Rolf', 'Anna', 'Brandt', 'Sabine', 'Helix', 'anna.mueller', '1234567', 'Hauptstraße']) {
      expect(csv + mail, leak).not.toContain(leak);
    }
    // structure stays
    expect(csv.split('\n')[0]).toBe('Key,Summary,Assignee,Reporter,Description');
    expect(csv).toContain('PHX-101');
    // the model marked Helix Logistik GmbH: all of it but the legal form is replaced
    expect(csv).toMatch(/Die \[\[\S+ \S+ GmbH\]\] liefert/);
    expect(mail).toContain('80331 München');
    // the same person gets the same substitute in every file
    const assignee = csv.split('\n')[1]!.split(',')[2]!;
    expect(csv.split('\n')[2]!.split(',')[3]).toBe(assignee);
    expect(mail).not.toMatch(/Max Koch/);
    // emails go to .example
    expect(csv).toMatch(/@[a-z-]+\.example/);
    expect(job.summary().written).toBe(2);
  });

  it('never writes two files to the same place and keeps dates in file names', async () => {
    // Müller and Mueller are one person, so both names get the same substitute
    const team = file('team.csv', 'Name\nAnna Müller\n');
    const { job, out } = await run([team, file('slides/Anna_Müller_03-05-2026.txt', 'a'), file('slides/Anna_Mueller_03-05-2026.txt', 'b')]);
    const paths = [...job.files.values()].filter((f) => f.status === 'written').map((f) => f.outPath!);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(paths.length);
    for (const p of paths.filter((p) => p.startsWith('slides/'))) expect(p).toContain('03-05-2026');
    expect(out.size).toBe(3);
  });

  it('shows the same file name in the preview as it writes when two names collide', async () => {
    const files = [file('team.csv', 'Name\nAnna Müller\n'), file('Anna_Müller.txt', 'a'), file('Anna_Mueller.txt', 'b')];
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    for (const f of files) await job.scanFile(f);
    await job.classify(namesModel(['Anna Müller', 'Anna Mueller']));
    // the second file is looked at first, before anything is written
    const shown = (await job.preview(files[2]!)).outPath;
    const written = new Map<string, string>();
    for (const f of files) written.set(f.path, (await job.writeFile(f))!.path);
    expect(written.get('Anna_Mueller.txt')).toBe(shown);
    expect(shown).toMatch(/ \(2\)\.txt$/);
    expect(written.get('Anna_Müller.txt')).toBe(shown.replace(' (2)', ''));
  });

  it('keeps a never-mask phrase whole even when a part of it is a name', async () => {
    const { out } = await run([file('team.csv', 'Name\nAnna Live\n'), file('plan.txt', 'Der Go-Live ist im Mai. Anna Live plant ihn.\n')], {}, namesModel(['Anna Live']));
    expect(out.get('plan.txt')).toContain('Der Go-Live ist');
    expect(out.get('plan.txt')).not.toContain('Anna Live');
  });

  it('does not read a company the model marks in a person column as a person', async () => {
    const csv = 'Key,Empfänger,Betrag\nPO-1,Pfeiler Handel Ltd.,1200\nPO-2,Anna Müller,300\n';
    const { job, out } = await run([file('po.csv', csv)], {}, namesModel(['Anna Müller'], ['Pfeiler Handel Ltd.']));
    expect(job.reg.last.has('ltd')).toBe(false);
    expect(job.reg.first.has('handel')).toBe(false);
    expect(out.get('po.csv')).toContain('Ltd.');
    expect(out.get('po.csv')).not.toContain('Müller');
  });

  it('reads "de Bruijn" as a surname with a particle, not as a first name "de"', async () => {
    const csv = 'Key,Owner,Summary\nPLM-1,de Bruijn,Angebot de la Rue prüfen\nPLM-2,Shadi de Bruijn,Review\n';
    const { job, out } = await run([file('jira.csv', csv)], {}, namesModel(['Shadi de Bruijn', 'de Bruijn']));
    expect(job.reg.first.has('de')).toBe(false);
    const text = out.get('jira.csv')!;
    expect(text).not.toContain('Bruijn');
    expect(text).toContain('Angebot de la Rue');
  });

  it('catches names in addresses and usernames that dropped special letters', async () => {
    const csv = 'Key,Assignee,Description\nPLM-1,Øystein Reddy,Bitte ystein.reddy@sigma-robotics.de fragen.\nPLM-2,Radomil Çakır,@rcakr bitte testen. Emeran Łukasik prüft.\nPLM-3,Emeran Łukasik,Konfiguration von eukasik angepasst.\n';
    const { out } = await run([file('jira.csv', csv)], {}, namesModel(['Øystein Reddy', 'Radomil Çakır', 'Emeran Łukasik']));
    const text = out.get('jira.csv')!;
    for (const leak of ['ystein', 'Reddy', 'reddy', 'rcakr', 'Çakır', 'Łukasik', 'eukasik', 'ukasik']) expect(text, leak).not.toContain(leak);
    expect(text).toContain('PLM-3');
  });

  it('keeps words the user marked as never mask', async () => {
    const { out } = await run([file('a.txt', 'Hallo Anna,\nbitte Brandt informieren.\nViele Grüße\nMax Koch')], { neverMask: ['Brandt'] }, namesModel(['Anna', 'Brandt', 'Max Koch']));
    expect(out.get('a.txt')).toContain('Brandt');
    expect(out.get('a.txt')).not.toContain('Anna');
  });

  it('masks custom words and file names', async () => {
    const { out } = await run([file('Phoenix/Statusbericht_Mueller.txt', 'Projekt Phoenix: Herr Müller übernimmt.')], { customWords: ['Phoenix'] }, namesModel(['Müller', 'Mueller']));
    const [path, text] = [...out.entries()][0]!;
    expect(path).not.toMatch(/Phoenix|Mueller/);
    expect(text).not.toMatch(/Phoenix|Müller/);
  });

  it('uses placeholders when asked', async () => {
    const { out } = await run([file('a.csv', 'Name,Rolle\nAnna Müller,PL\nRolf Zimmermann,Architekt\n')], { style: 'placeholder' }, namesModel(['Anna Müller', 'Rolf Zimmermann']));
    expect(out.get('a.csv')).toMatch(/Person_00\d/);
    expect(out.get('a.csv')).not.toMatch(/Müller|Zimmermann/);
  });

  it('writes a restore file that puts names back', async () => {
    const { job, out } = await run([file('a.csv', CSV)], {}, PEOPLE);
    const data = readRestoreFile(writeRestoreFile(job.restoreData()));
    const back = new Restorer(data.entries).restore(out.get('a.csv')!).text;
    expect(back).toContain('Zimmermann');
    expect(back).toContain('Müller');
  });

  it('keeps each saved file with its original path and modified date in the restore file', async () => {
    const { job } = await run([file('a.csv', CSV)], {}, PEOPLE);
    const files = restoreFiles([
      { path: 'b/[[Jonas Becker]].txt', original: 'b/Max Müller.txt', modified: Date.UTC(2023, 2, 4, 5, 6, 7) },
      { path: 'a.csv', original: 'a.csv', modified: Number.NaN },
      { path: 'a/x.txt', original: 'a/x.txt', modified: 0 },
    ]);
    const data = readRestoreFile(writeRestoreFile({ ...job.restoreData(), files }));
    expect(data.files).toEqual([
      { path: 'a/x.txt', original: 'a/x.txt', modified: '1970-01-01T00:00:00.000Z' },
      { path: 'b/[[Jonas Becker]].txt', original: 'b/Max Müller.txt', modified: '2023-03-04T05:06:07.000Z' },
    ]);
    // a key without files is still read
    expect(readRestoreFile(writeRestoreFile(job.restoreData())).files).toBeUndefined();
  });

  it('puts initials back too', async () => {
    const csv = 'Name,Kürzel\nAnna Müller,AM\nRolf Zimmermann,RZ\n';
    const text = 'Protokoll: (AM)\nRZ: prüft das Budget.\n';
    const { job, out } = await run([file('team.csv', csv), file('notes.txt', text)], {}, namesModel(['Anna Müller', 'Rolf Zimmermann']));
    expect(out.get('notes.txt')).not.toMatch(/\bAM\b|\bRZ\b/);
    const back = new Restorer(job.restoreData().entries).restore(out.get('notes.txt')!).text;
    expect(back).toBe(text);
  });

  it('skips images and reports why', async () => {
    const job = new MaskJob(testLexicon(), registry());
    const r = await job.scanFile({ path: 'scan.png', size: 10, read: async () => new Uint8Array(10) });
    expect(r.status).toBe('skipped');
    expect(r.reason).toBe('image');
  });

  it('calls a damaged Word file damaged and an unknown file unsupported', async () => {
    const job = new MaskJob(testLexicon(), registry());
    const junk = new Uint8Array(600).fill(7);
    const damaged = await job.scanFile({ path: 'Bericht.docx', size: 600, read: async () => junk });
    expect([damaged.reason, damaged.detail]).toEqual(['error', 'The file is damaged: it does not open as a .docx file']);
    expect((await job.scanFile({ path: 'daten.bin', size: 600, read: async () => junk })).reason).toBe('unsupported');
  });

  it('copies a file it cannot mask as it is, under a masked name, only when asked', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const junk = new Uint8Array(600).fill(7);
    const pic: JobFile = { path: 'Anna Müller/Foto.png', size: png.length, read: async () => png };
    const bin: JobFile = { path: 'daten.bin', size: 600, read: async () => junk };
    const broken: JobFile = { path: 'Bericht.docx', size: 600, read: async () => junk };
    const huge: JobFile = { path: 'film.txt', size: 2 ** 30, read: async () => junk };
    const notes = file('Anna Müller/notes.txt', 'Anna Müller schreibt.');
    const { job } = await run([pic, bin, broken, huge, notes], {}, namesModel(['Anna Müller']));
    expect(await job.copyFile(pic)).toBeNull();
    job.copyUnchanged = true;
    const r = await job.copyFile(pic);
    expect(r!.bytes).toBe(png);
    expect(r!.path).not.toMatch(/Anna|Müller/);
    // the same folder as the masked file next to it
    expect(r!.path.split('/')[0]).toBe(job.files.get('Anna Müller/notes.txt')!.outPath!.split('/')[0]);
    expect(job.files.get(pic.path)).toMatchObject({ status: 'written', handler: 'copy', outPath: r!.path, replacements: 0 });
    expect(job.files.get(pic.path)!.reason).toBeUndefined();
    expect(job.files.get(pic.path)!.issues.find((i) => i.code === 'copied-unchanged')).toMatchObject({ level: 'warn' });
    expect((await job.copyFile(bin))!.bytes).toBe(junk);
    // damaged and too large files stay out, as do files the scan masked
    expect(await job.copyFile(broken)).toBeNull();
    expect(await job.copyFile(huge)).toBeNull();
    expect(await job.copyFile(notes)).toBeNull();
    expect(job.summary()).toMatchObject({ written: 3, skipped: 2 });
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

  it('keeps a word in no list when the model read it and found no name', async () => {
    const silent: NerModel = { id: 'silent', detect: async (texts) => texts.map(() => []) };
    const text = 'Das Review mit Quaschning ist verschoben. Das Monatsabo kostet 20 Euro.';
    const { out } = await run([file('a.txt', text)], {}, silent);
    expect(out.get('a.txt')).toBe(text);
  });

  it('keeps what the model is less sure of than the threshold', async () => {
    const unsure: NerModel = {
      id: 'unsure',
      detect: async (texts) => texts.map((t) => [...t.matchAll(/Monatsabo/g)].map((m) => ({ start: m.index, end: m.index + 9, label: 'person', score: 0.25 }))),
    };
    const text = 'Monatsabo je Benutzer: 20 Euro. Das Kundenportal und das Werkzeugpaket sind fertig.';
    expect((await run([file('a.txt', text)], { threshold: 0.3 }, unsure)).out.get('a.txt')).toBe(text);
    expect((await run([file('a.txt', text)], { threshold: 0.2 }, unsure)).out.get('a.txt')).not.toContain('Monatsabo');
  });

  it('masks no name without the model, but emails and phones still', async () => {
    const text = 'Das Review mit Quaschning ist verschoben. Kontakt: q.service@contoso.de, Tel. 089 1234567';
    const o = (await run([file('a.txt', text)])).out.get('a.txt')!;
    expect(o).toContain('Das Review mit Quaschning ist verschoben.');
    expect(o).not.toMatch(/contoso|1234567/);
  });
});

describe('trimPersonSpan', () => {
  it('keeps only the name-like words of a model span', async () => {
    const { trimPersonSpan } = await import('./detect/classify.ts');
    const lex = testLexicon();
    const name = (s: string) => trimPersonSpan(s, lex)?.name;
    expect(name('Herrn Quaschning ist verschoben')).toBe('Quaschning');
    expect(name('Max Müller eskaliert')).toBe('Max Müller');
    expect(name('lisandro rahimi')).toBe('lisandro rahimi');
    expect(name('Dr. Claudia Brenner')).toBe('Claudia Brenner');
    expect(name('Hr')).toBeUndefined();
    expect(name('Jan van der Berg')).toBe('Jan van der Berg');
    expect(name('Max Müller Tel.')).toBe('Max Müller');
    expect(name("Müller's team")).toBe('Müller');
    // what the model marks as a name stays one: capitals, any number of words; a role after it does not
    expect(name('ANNA SCHMIDT')).toBe('ANNA SCHMIDT');
    expect(name('Emma LEE')).toBe('Emma LEE');
    expect(name('Maria de la Cruz García')).toBe('Maria de la Cruz García');
    expect(name('Karl Theodor von und zu Guttenberg')).toBe('Karl Theodor von und zu Guttenberg');
    expect(name('Max Müller PMO')).toBe('Max Müller');
    // where the name stands in the span: the mark covers it, the possessive included
    expect(trimPersonSpan("Herrn Müller's Team", lex)).toEqual({ name: 'Müller', start: 6, end: 14 });
    expect(name('Tel. 0891234')).toBeUndefined();
  });

  it('widens spans that end inside a word and skips never-mask terms', async () => {
    const { classifyFullText } = await import('./detect/classify.ts');
    const { Scanner } = await import('./detect/scan.ts');
    const { Register } = await import('./register.ts');
    const lex = testLexicon();
    const scanner = new Scanner(new Register(lex));
    const text = 'Abstimmung mit Quaschning zum Go-Live.';
    scanner.texts.push({ text, path: 'a.txt' } as never);
    const at = (w: string) => text.indexOf(w);
    const model = { detect: async () => [[
      { label: 'person', start: at('Quaschning'), end: at('Quaschning') + 5, score: 0.9 },
      { label: 'person', start: at('Live'), end: at('Live') + 4, score: 0.95 },
    ]] } as never;
    await classifyFullText(scanner, model, 0.3);
    const names = [...scanner.reg.last.values()].map((t) => t.text);
    expect(names).toEqual(['Quaschning']);
  });
});

describe('surnames with particles', () => {
  it('masks a surname that can also be a particle without changing ordinary prose', async () => {
    const note = 'Priya Das and Lan Le. Das Team liest Le Monde.';
    const { out, job } = await run([file('a.txt', note)], {}, namesModel(['Priya Das', 'Lan Le']));
    expect(out.get('a.txt')).toMatch(/^\[\[[^\]]+\]\] and \[\[[^\]]+\]\]\. Das Team liest Le Monde\.$/);
    expect([...job.reg.pairs.keys()]).toEqual(['priya|das', 'lan|le']);
  });

  it('replaces "van den Berg" although "den Berg" reads as a word, and keeps "den Berg hinauf"', async () => {
    const lex = { ...(await import('./testing.ts')).TEST_LEXICON };
    lex.surnames = [...lex.surnames, { n: 'Berg', w: true }];
    lex.dictionary = [...lex.dictionary, 'berg', 'hinauf', 'geht', 'es', 'den'];
    const { Lexicon } = await import('./lexicon.ts');
    const job = new MaskJob(new Lexicon(lex), registry(), {});
    // Berg is a word more often than a name here, so it goes only where the model marked it
    const note = 'Morgen geht es den Berg hinauf. Der Berg ist steil. Danach informiert van den Berg das Team.';
    await job.scanFile(file('b.txt', note));
    await job.classify(namesModel(['van den Berg']));
    const out = fromUtf8((await job.writeFile(file('b.txt', note)))!.bytes);
    expect(out).toContain('den Berg hinauf');
    expect(out).not.toContain('van den Berg das');
    // the particles go with the name
    expect(out).toMatch(/informiert \[\[\p{Lu}\p{L}+\]\] das Team/u);
  });
});

describe('adding a missed name in the review', () => {
  it('masks a person the scan did not find, and a word that is not a name', async () => {
    const lex = testLexicon();
    const job = new MaskJob(lex, registry());
    const note = 'Rinaldis Team übernimmt die Datenmigration. Projekt Falkenauge startet.';
    await job.scanFile(file('a.txt', note));
    await job.classify(undefined);
    expect(job.getMasker().maskText(note)).toContain('Rinaldis');
    expect(job.addName('Rinaldis')).toBe('person');
    expect(job.addName('Falkenauge')).toBe('person');
    expect(job.addName('projekt falkenauge')).toBe('word');
    expect(job.addName('SharePoint')).toBe('word');
    expect(job.getMasker().maskText('Ablage in SharePoint')).not.toContain('SharePoint');
    const out = job.getMasker().maskText(note);
    expect(out).not.toContain('Rinaldis');
    expect(out).not.toContain('Falkenauge');
  });
});

describe('register tokens that are not names', () => {
  it('drops ID fragments, or keeps them where the model marked them, and keeps the name of a glued file name', async () => {
    const { Register } = await import('./register.ts');
    const lex = { ...(await import('./testing.ts')).TEST_LEXICON };
    lex.dictionary = [...lex.dictionary, 'protokoll'];
    const { Lexicon } = await import('./lexicon.ts');
    const reg = new Register(new Lexicon(lex));
    expect(reg.addToken('MjNjZDhkM', 'last', 'email', 0.9)).toBeUndefined();
    expect(reg.addToken('KIM', 'last', 'mention', 0.9)).toBeUndefined();
    expect(reg.addToken('MjNjZDhkM', 'last', 'model', 0.9)?.local).toBe(true);
    expect(reg.addToken('KIM', 'last', 'model', 0.9)?.local).toBe(true);
    expect(reg.addToken('ProtokollGlasmeier', 'last', 'model', 0.9)?.text).toBe('Glasmeier');
    expect(reg.addToken('McDonald', 'last', 'model', 0.9)?.text).toBe('McDonald');
    expect(reg.addToken('MÜLLER', 'last', 'model', 0.9)).toBeDefined();
  });
});

describe('model spans on ticket keys', () => {
  it('keeps a ticket reference and applies the registered suffix inside a marked signature', async () => {
    const model = namesModel(['GrüßeFlorian', 'MAX-77']);
    const { job, out } = await run([file('tickets.csv', 'Issue key,Comment\nMAX-77,"25/Jan/26 11:09 AM;ab;Viele GrüßeFlorian"\n')], {}, model);
    expect(job.files.get('tickets.csv')).toMatchObject({ status: 'written' });
    expect(out.get('tickets.csv')).toMatch(/^Issue key,Comment\nMAX-77,"25\/Jan\/26 11:09 AM;\[\[id\]\];Viele Grüße\[\[/);
    expect(out.get('tickets.csv')).not.toContain('Florian');
  });

  it('keeps a Jira key the model calls an account number', async () => {
    const job = new MaskJob(testLexicon(), registry());
    const text = 'PLM-748 wurde von Kunde 4711-883 gemeldet.';
    await job.scanFile(file('a.txt', text));
    const ner = { id: 'fake', detect: async (ts: string[]) => ts.map((t) => [
      { label: 'account' as const, start: t.indexOf('PLM'), end: t.indexOf('PLM') + 7, score: 0.99 },
      { label: 'account' as const, start: t.indexOf('4711'), end: t.indexOf('4711') + 8, score: 0.99 },
    ]) };
    await job.classify(ner as never);
    const out = job.getMasker().maskText(text);
    expect(out).toContain('PLM-748');
    expect(out).not.toContain('4711-883');
  });
});

describe('a file that cannot be read when saving', () => {
  it('is left out, and the other files are written', async () => {
    const job = new MaskJob(testLexicon(), registry());
    const gone = { ...file('a.txt', 'Anna Lehmann'), read: async () => { throw new DOMException('The file changed', 'NotReadableError'); } };
    expect(await job.writeFile(gone)).toBeNull();
    expect(job.files.get('a.txt')).toMatchObject({ status: 'skipped', reason: 'error' });
    expect(await job.writeFile(file('b.txt', 'Hallo'))).not.toBeNull();
  });
});

describe('text budget', () => {
  it('says when the kept text is only part of the folder, and the model reads only that part', async () => {
    const texts = ['Der Termin mit Zorbas ist am Montag.', 'Zorbas kommt später.', 'Bitte Zorbas fragen.', 'Mit Zorbas abgestimmt.', 'Zorbas prüft das.', 'Laut Zorbas geht das.', 'Zorbas ist krank.'];
    const read = async (budget: number) => {
      const job = new MaskJob(testLexicon(), registry(), { fullTextBudget: budget });
      for (const [i, t] of texts.entries()) await job.scanFile(file(`${i}.txt`, t));
      let chars = 0;
      const ner: NerModel = { id: 'fake', detect: async (ts) => ((chars += ts.join('').length), ts.map(() => [])) };
      await job.classify(ner);
      return { partial: job.scanner.partial, chars };
    };
    const whole = await read(10_000);
    const part = await read(30);
    expect([whole.partial, part.partial]).toEqual([false, true]);
    expect(part.chars).toBeLessThan(whole.chars);
  });
});

describe('business context the model must not erase', () => {
  /** Marks each [value, label] only in a text that also contains `where`: what the model saw in one file. */
  const seen = (where: string, spans: [string, NerSpan['label']][]): NerModel => ({
    id: 'seen',
    detect: async (texts) =>
      texts.map((t) => (t.includes(where) ? spans.filter(([v]) => t.includes(v)).map(([v, label]) => ({ label, score: 0.95, start: t.indexOf(v), end: t.indexOf(v) + v.length })) : [])),
  });

  it('keeps a deadline with a two-digit year the model mistakes for a birth date, in every file', async () => {
    const files = [file('a.txt', 'Abgabe bis 16.01.26 bitte.'), file('b.txt', 'Termin 16.01.26')];
    const { out } = await run(files, {}, seen('Abgabe', [['16.01.26', 'date']]));
    expect(out.get('a.txt')).toBe('Abgabe bis 16.01.26 bitte.');
    expect(out.get('b.txt')).toBe('Termin 16.01.26');
  });

  it('keeps the key of a key=value pair the model read as part of the value', async () => {
    const { out } = await run([file('a.txt', 'Export: kundennummer=K-4711 fertig')], {}, seen('Export', [['kundennummer=K-4711', 'account']]));
    expect(out.get('a.txt')).toBe('Export: kundennummer=[[id]] fertig');
  });

  it('replaces a city the model marked as a company only there, not across the folder', async () => {
    const files = [file('a.txt', 'Vertrag mit Berlin unterschrieben.'), file('b.txt', 'Das Werk in Berlin bleibt.')];
    const { out } = await run(files, {}, seen('Vertrag', [['Berlin', 'org']]));
    expect(out.get('a.txt')).not.toContain('Berlin');
    expect(out.get('b.txt')).toBe('Das Werk in Berlin bleibt.');
  });

  it('does not read a postcode and a town as a house number and a street', async () => {
    const files = [file('a.txt', 'Werk Süd\n03553 Oberviechtach'), file('b.txt', 'Lieferung nach Oberviechtach.')];
    const { out } = await run(files, {}, seen('Werk', [['03553 Oberviechtach', 'address']]));
    expect(out.get('b.txt')).toBe('Lieferung nach Oberviechtach.');
  });

  it('keeps an invoice number for context, and masks an account reference that names its holder', async () => {
    const text = 'Rechnungsnr. AB-2024-118734 ist bezahlt. Account reference CL-2019-2538 bitte schließen.';
    const { out } = await run([file('a.txt', text)], {}, seen('Rechnungsnr', [['AB-2024-118734', 'account'], ['CL-2019-2538', 'account']]));
    expect(out.get('a.txt')).toBe('Rechnungsnr. AB-2024-118734 ist bezahlt. Account reference [[id]] bitte schließen.');
  });

  it('leaves initials inside a reference code or after a number', async () => {
    const text = 'Max Müller (MM) prüft.\nBreite: 32 MM\ntracking CP221419682MM\n';
    const { out } = await run([file('a.txt', text)], {}, namesModel(['Max Müller']));
    expect(out.get('a.txt')).toMatch(/^\[\[[^\]]+\]\] \(\[\[[A-Z]{2}\]\]\) prüft\.\nBreite: 32 MM\ntracking CP221419682MM\n$/u);
  });
});

describe('model spans on birth dates', () => {
  it.each([
    ['DOB: ', '2019-01-29'],
    ['geboren am ', '26.03.85'],
    ['Born on ', '04/22/89'],
  ])('respects a predicted birth date in %s%s', async (prefix, date) => {
    const { out } = await run([file('a.txt', prefix + date)], {}, {
      id: 'dob',
      detect: async (texts) => texts.map((t) => {
        const start = t.indexOf(date);
        return start < 0 ? [] : [{ label: 'date', score: 0.91, start, end: start + date.length }];
      }),
    });
    expect(out.get('a.txt')).toBe(prefix + '[[date]]');
  });

  it('replaces a birth date in a sentence everywhere, and keeps a project date the model mistakes for one', async () => {
    const job = new MaskJob(testLexicon(), registry());
    const text = 'Die Kollegin, geb. 12.03.1985, übernimmt ab 16.01.2026.';
    await job.scanFile(file('a.txt', text));
    const span = (t: string, s: string) => ({ label: 'date' as const, start: t.indexOf(s), end: t.indexOf(s) + s.length, score: 0.99 });
    const ner = { id: 'fake', detect: async (ts: string[]) => ts.map((t) => (t.includes('1985') ? [span(t, '12.03.1985'), span(t, '16.01.2026')] : [])) };
    await job.classify(ner as never);
    const m = job.getMasker();
    expect(m.maskText(text)).toBe('Die Kollegin, geb. [date], übernimmt ab 16.01.2026.');
    expect(m.maskText('Geburtstag 12.03.1985')).toBe('Geburtstag [date]');
  });
});

describe('streets the model marks', () => {
  it('uses the predicted street in either order, keeping the number and locality', async () => {
    const addresses = ['14 Rue de Rivoli, 75001 Paris', 'Unter den Linden 42, Berlin', 'ul. Długa 5, 00-238 Warszawa', '18 Willow Crescent, London'];
    const kept = 'KW 47, 10115 Berlin, Zürich 8001';
    const note = [...addresses, kept].join('\n');
    const { out } = await run([file('a.txt', note)], {}, namesModel([], [], [...addresses, ...kept.split(', ')]));
    const masked = out.get('a.txt')!;
    for (const street of ['Rue de Rivoli', 'Unter den Linden', 'Długa', 'Willow Crescent']) expect(masked).not.toContain(street);
    for (const part of ['14 ', '75001 Paris', '42, Berlin', '5, 00-238 Warszawa', '18 ', 'London', kept]) expect(masked).toContain(part);
  });

  it('replaces Limmatquai, Rossauer Lände and Lerchenfelder Gürtel with their numbers', async () => {
    const text = 'Lieferadresse: Limmatquai 114, 8001 Zürich. Büro: Rossauer Lände 3, 1090 Wien. Lager: Lerchenfelder Gürtel 9.';
    const { out } = await run([file('a.txt', text)], {}, namesModel([], [], ['Limmatquai 114, 8001 Zürich', 'Rossauer Lände 3, 1090 Wien', 'Lerchenfelder Gürtel 9']));
    const o = [...out.values()][0]!;
    for (const s of ['Limmatquai', 'Rossauer Lände', 'Lerchenfelder Gürtel']) expect(o).not.toContain(s);
    expect(o).toContain('Zürich');
  });
});

describe('a surname inside a city name', () => {
  it('keeps Limbach-Oberfrohna while Herr Limbach is masked', async () => {
    const { TEST_LEXICON } = await import('./testing.ts');
    const lex = { ...TEST_LEXICON, cities: [...TEST_LEXICON.cities, 'Limbach-Oberfrohna'], surnames: [...TEST_LEXICON.surnames, { n: 'Limbach', w: false }] };
    const { Lexicon } = await import('./lexicon.ts');
    const job = new MaskJob(new Lexicon(lex as never), registry());
    const text = 'Herr Limbach lädt nach Limbach-Oberfrohna ein.';
    await job.scanFile(file('a.txt', text));
    await job.classify(namesModel(['Herr Limbach']));
    const out = fromUtf8((await job.writeFile(file('a.txt', text)))!.bytes);
    expect(out).toContain('Limbach-Oberfrohna');
    expect(out).not.toMatch(/Herr Limbach/);
  });
});

describe('a company named like a person without the umlaut', () => {
  it('masks Muller as the company next to Max Müller and his address', async () => {
    const text = 'Kontakt: Max Müller, Muller IT AG, max.mueller@muller-it.de\n\nMax Müller, Muller, max.mueller@muller-it.de, (0711) 723 105 75\n\nDie Schnittstelle zu Muller fehlt.';
    const { job, out } = await run([file('a.md', text)]);
    const o = [...out.values()][0]!;
    expect(job.files.get('a.md')!.status).toBe('written');
    expect(o).not.toMatch(/Muller|Müller|mueller/);
  });
});

describe('stand-ins marked [[like this]]', () => {
  const text = 'Max Müller prüft das. Müllers Team liefert, Herr Müller meldet sich: max.mueller@contoso-it.de\n';
  const csv = 'Key;Summary;Assignee\nPRJ-1;Müller prüft;Max Müller\n';
  const max = namesModel(['Max Müller', 'Müller', 'Müllers']);

  it('marks everything replaced in text and cells, emails too, and puts the real text back exactly', async () => {
    const { job, out } = await run([file('a.txt', text), file('a.csv', csv)], {}, max);
    const t = out.get('a.txt')!;
    expect(t).toMatch(/^\[\[\p{Lu}\p{L}+ \p{Lu}\p{L}+\]\] prüft das\. \[\[\p{Lu}\p{L}+\]\](?:s|') Team liefert, Herr \[\[\p{Lu}\p{L}+\]\] meldet sich: \[\[[a-z]+\.[a-z]+@[\w-]+\.example\]\]\n$/u);
    expect(out.get('a.csv')).toMatch(/^Key;Summary;Assignee\nPRJ-1;\[\[\p{Lu}\p{L}+\]\] prüft;\[\[\p{Lu}\p{L}+ \p{Lu}\p{L}+\]\]\n$/u);
    const r = new Restorer(job.restoreData().entries);
    expect(r.restore(t).text).toBe(text);
    expect(r.restore(out.get('a.csv')!).text).toBe(csv);
  });

  it('marks phones, IDs and initials as [[phone]], [[id]], [[TK]]; restore keeps the placeholder', async () => {
    const note = 'Max Müller (MM) ist unter +49 30 1234567 erreichbar, IBAN DE89 3704 0044 0532 0130 00.\nMM prüft.\n';
    const { job, out } = await run([file('a.txt', note), file('b.csv', 'Name;Kürzel\nMax Müller;MM\n')], {}, max);
    const t = out.get('a.txt')!;
    expect(t).toMatch(/^\[\[\p{Lu}\p{L}+ \p{Lu}\p{L}+\]\] \(\[\[[A-Z]{2}\]\]\) ist unter \[\[phone\]\] erreichbar, IBAN \[\[iban\]\]\.\n\[\[[A-Z]{2}\]\] prüft\.\n$/u);
    const r = new Restorer(job.restoreData().entries);
    expect(r.restore(t).text).toBe('Max Müller (MM) ist unter [phone] erreichbar, IBAN [iban].\nMM prüft.\n');
    // masking the masked file again changes nothing: no second pair of brackets
    expect(job.getMasker().maskText(t)).toBe(t);
  });

  it('marks placeholders too: [[Person_001]], [[phone]], and puts the names back', async () => {
    const note = 'Max Müller ist unter +49 30 1234567 erreichbar. Herr Müller prüft.\nAnna Weber ist neu.\n';
    const { job, out } = await run([file('a.txt', note)], { style: 'placeholder' }, namesModel(['Max Müller', 'Müller', 'Anna Weber']));
    const t = out.get('a.txt')!;
    expect(t).toMatch(/^\[\[Person_00(\d)\]\] ist unter \[\[phone\]\] erreichbar\. Herr \[\[Person_00\1\]\] prüft\.\n\[\[Person_00(?!\1)(\d)\]\] ist neu\.\n$/u);
    const r = new Restorer(job.restoreData().entries);
    expect(r.restore(t).text).toBe('Max Müller ist unter [phone] erreichbar. Herr Max Müller prüft.\nAnna Weber ist neu.\n');
    expect(job.getMasker().maskText(t)).toBe(t);
  });

  it('marks a host name whole and leaves links unmarked, so they still work', async () => {
    const note = 'Max Müller (max.mueller@contoso-it.de) betreut contoso-it.de. Mehr unter contoso-it.de/team, https://contoso-it.de/login und www.contoso-it.de.\n';
    const { job, out } = await run([file('a.txt', note)], {}, max);
    const t = out.get('a.txt')!;
    expect(t).toMatch(/betreut \[\[([\w-]+)\.de\]\]\. Mehr unter \1\.de\/team, https:\/\/\1\.de\/login und www\.\1\.de\.\n$/u);
    expect(t).not.toContain('contoso');
    expect(new Restorer(job.restoreData().entries).restore(t).text).toBe(note);
  });

  it('puts names back into an AI answer with or without the marks, and leaves unknown marks alone', async () => {
    const { job, out } = await run([file('a.txt', text)], {}, max);
    const full = /\[\[(\p{Lu}\p{L}+ \p{Lu}\p{L}+)\]\]/u.exec(out.get('a.txt')!)![1]!;
    const [first, last] = full.split(' ');
    const r = new Restorer(job.restoreData().entries);
    const gen = (n: string) => (/[sßxz]$/.test(n) ? `${n}'` : `${n}s`);
    const answer = `Laut **[[ ${full} ]]** ist ${last} zuständig; ${gen(first!)} Team und [[${last}]]${gen(last!).slice(last!.length)} Plan. [[Projekt Phoenix]] bleibt.`;
    expect(r.restore(answer).text).toBe("Laut **Max Müller** ist Müller zuständig; Max' Team und Müllers Plan. [[Projekt Phoenix]] bleibt.");
  });

  it('marks nothing twice when a masked file is masked again, and nothing at all when switched off', async () => {
    const once = (await run([file('a.txt', text)], {}, max)).out.get('a.txt')!;
    const twice = (await run([file('a.txt', once)], {}, max)).out.get('a.txt')!;
    expect(twice).not.toMatch(/\[\[\[|\]\]\]/);
    const plain = (await run([file('a.txt', text)], { markStandIns: false }, max)).out.get('a.txt')!;
    expect(plain).not.toContain('[[');
    expect(plain).not.toMatch(/Müller/);
  });
});

describe('stand-ins that make sense', () => {
  const lex = () => new Lexicon({ ...TEST_LEXICON, surnames: [...TEST_LEXICON.surnames, { n: 'Kloß' }] });
  async function mask(text: string, people: string[], opts: Partial<JobOptions> = {}) {
    const job = new MaskJob(lex(), registry(), opts);
    await job.scanFile(file('a.txt', text));
    await job.classify(namesModel(people));
    return { job, out: fromUtf8((await job.writeFile(file('a.txt', text)))!.bytes) };
  }

  it('keeps a list of people a list, and "Last, First" in that order', async () => {
    const { job, out } = await mask('Teilnehmer: Müller, Anna Schmidt, Max Hoffmann, Sabine Lehmann\nProtokoll: Lehmann, Sabine\n', ['Müller', 'Anna Schmidt', 'Max Hoffmann', 'Sabine Lehmann', 'Lehmann, Sabine']);
    expect(out).toMatch(/^Teilnehmer: \[\[\p{L}+\]\], \[\[\p{L}+ \p{L}+\]\], \[\[\p{L}+ \p{L}+\]\], \[\[\p{L}+ \p{L}+\]\]\nProtokoll: \[\[\p{L}+, \p{L}+\]\]\n$/u);
    expect([...job.reg.pairs.values()].map((p) => `${p.first} ${p.last}`)).not.toContain('Anna Müller');
    const sabine = /\[\[(\p{L}+) (\p{L}+)\]\]\nProtokoll/u.exec(out)!;
    expect(out).toContain(`[[${sabine[2]}, ${sabine[1]}]]`);
  });

  it('replaces Al- names whole, and fixes the apostrophe genitive', async () => {
    const { out } = await mask("Anna Al-Müller meldet sich. Herr Al-Müller ist da. Max Kloß ist zurück; Kloß' Vorschlag steht.\n", ['Anna Al-Müller', 'Al-Müller', 'Max Kloß', 'Kloß'], { markStandIns: false });
    expect(out).not.toMatch(/Al-|Müller|Kloß/);
    expect(out).toMatch(/; \p{L}+(?:s|') Vorschlag steht/u);
    expect(out).not.toMatch(/[^sßxz]' Vorschlag/);
  });

  it('leaves reply prefixes and abbreviations alone, and gives initials that fit the stand-in', async () => {
    const { job, out } = await mask('Anna Wagner (AW) und Rolf Brandt (RB) schreiben.\n\nBetreff: AW: Statusbericht\nRB: Passt so.\nVerantwortlich: AW\n', ['Anna Wagner', 'Rolf Brandt'], { markStandIns: false });
    expect(out).toContain('\n\nBetreff: AW: Statusbericht\n');
    expect(out).not.toContain('RB: Passt');
    expect(job.outPath('AW_ Statusbericht Anna Wagner.eml')).toMatch(/^AW_ Statusbericht \p{L}+ \p{L}+\.eml$/u);
    const [, f, l, ini] = /^(\p{L})\p{L}+ (\p{L})\p{L}+ \((\p{Lu}{2})\)/u.exec(out)!;
    expect(ini).toBe(`${f}${l}`);
    expect(out).toMatch(new RegExp(`Verantwortlich: ${ini}\\n$`));
  });

  it('keeps "Best regards", "Best Practices" and a month at the start of a line when Paul Best and Eva May are in the job', async () => {
    const words = new Lexicon({
      ...TEST_LEXICON,
      firstNames: [...TEST_LEXICON.firstNames, { n: 'Paul', g: 'm' }, { n: 'Eva', g: 'f' }],
      surnames: [...TEST_LEXICON.surnames, { n: 'Best', w: true }, { n: 'May', w: true }],
      dictionary: [...TEST_LEXICON.dictionary, 'best', 'may', 'regards', 'practices'],
    });
    const job = new MaskJob(words, registry(), { markStandIns: false });
    // Best and May are words more often than names here: they go only where the model marked them
    const text = 'Paul Best, Eva May\nTeam. Best Practices sind dokumentiert.\nMay 2026 ist der Termin.\nPaul will update the board before May.\nBest Practices gelten weiter.\nBest regards,\nHerr Best\n';
    await job.scanFile(file('a.txt', text));
    await job.classify(namesModel(['Paul Best', 'Eva May', 'Paul', 'Herr Best']));
    const out = fromUtf8((await job.writeFile(file('a.txt', text)))!.bytes);
    expect(out).toContain('Team. Best Practices sind');
    expect(out).toContain('\nMay 2026 ist');
    expect(out).toContain('before May.');
    expect(out).toContain('\nBest regards,\n');
    expect(out).not.toMatch(/Paul|Herr Best|Eva May/);
  });

  it('masks a surname after a section or list number, and keeps "5 Mark" as money', async () => {
    const words = new Lexicon({ ...TEST_LEXICON, surnames: [...TEST_LEXICON.surnames, { n: 'Klinke', w: true }], dictionary: [...TEST_LEXICON.dictionary, 'klinke'] });
    const job = new MaskJob(words, registry(), { markStandIns: false });
    const text = 'Rolf Klinke, Max Koch\n§ 4 KLINKE hat das Risiko gesetzt.\n4. Koch berichtet.\nNr. 7 Klinke prüft.\nDas kostet 5 Mark.\n';
    await job.scanFile(file('a.txt', text));
    await job.classify(namesModel(['Rolf Klinke', 'Max Koch', 'KLINKE', 'Klinke', 'Koch']));
    const out = fromUtf8((await job.writeFile(file('a.txt', text)))!.bytes);
    expect(out).not.toMatch(/klinke|Koch/i);
    expect(out).toContain('kostet 5 Mark.');
  });

  it('masks a dotted mention whole, also when the surname is a word, and a file name like the text', async () => {
    const words = new Lexicon({
      ...TEST_LEXICON,
      firstNames: [...TEST_LEXICON.firstNames, { n: 'Wolf', g: 'm' }],
      surnames: [...TEST_LEXICON.surnames, { n: 'Wolf', w: true }],
      dictionary: [...TEST_LEXICON.dictionary, 'wolf'],
    });
    const job = new MaskJob(words, registry(), { markStandIns: false });
    const text = 'Sabine Wolf kommt.\nFrage an @sabine.wolf, sabine_wolf und sabine-wolf.\n';
    const name = 'Wolf Sabine - Statusbericht.txt';
    await job.scanFile(file(name, text));
    await job.classify(namesModel(['Sabine Wolf', 'Wolf Sabine']));
    const out = fromUtf8((await job.writeFile(file(name, text)))!.bytes);
    expect(out).not.toMatch(/sabine|wolf/i);
    const [, f, l] = /^(\p{L}+) (\p{L}+) kommt/u.exec(out)!;
    expect(job.files.get(name)!.outPath).toBe(`${l} ${f} - Statusbericht.txt`);
    // Wolf is also a first name, but here it is Sabine's surname
    expect(job.getMasker().maskText('Wolf')).toBe(l);
  });

  it('takes the gender of a stand-in from Herr and Frau', async () => {
    // without the hint, Nikola would read as a woman's name and Margit as a man's (by the last letter)
    const { job } = await mask('Nikola Brenner und Margit Ostrander kommen. Herr Brenner fragt, Frau Ostrander antwortet.\n', ['Nikola Brenner', 'Margit Ostrander', 'Brenner', 'Ostrander']);
    const m = job.getMasker();
    const pools = job.reg.lex.data.substitutes.firstNames;
    expect(pools.m).toContain(m.firstMap.get('nikola'));
    expect(pools.f).toContain(m.firstMap.get('margit'));
  });
});

describe('a name that is also a word', () => {
  it('goes only where the model marked it, however often the model marked it elsewhere', async () => {
    const cook = namesModel(['Max Koch']);
    const text = 'Max Koch prüft. Max Koch meldet sich. Der Koch kocht.\n';
    const out = (await run([file('a.txt', text)], { markStandIns: false }, cook)).out.get('a.txt')!;
    expect(out).toMatch(/^\p{L}+ \p{L}+ prüft\. \p{L}+ \p{L}+ meldet sich\. Der Koch kocht\.\n$/u);
    expect(out).not.toContain('Max Koch');
  });
});

describe('email addresses that fit their stand-in', () => {
  it('gives initials and double first names of the stand-in, keeps example domains, and keeps threads', async () => {
    const text = 'Anna Schmidt <a.schmidt@contoso.de>, Max Hoffmann <mhoffmann@contoso.de>, Anna-Lena Krause <anna-lena.krause@contoso.de>, test@example.com\n';
    const model = namesModel(['Anna Schmidt', 'Max Hoffmann', 'Anna-Lena Krause']);
    const { job, out } = await run([file('a.txt', text)], { markStandIns: false }, model);
    const o = out.get('a.txt')!;
    expect(job.files.get('a.txt')!.detail ?? '').toBe('');
    const people = [...o.matchAll(/(\p{L}+(?:-\p{L}+)?) (\p{L}+) <([^>]+)>/gu)].map((m) => ({ first: m[1]!, last: m[2]!, local: m[3]!.split('@')[0]! }));
    expect(people).toHaveLength(3);
    const ascii = (s: string) => s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').normalize('NFD').replace(/\p{M}/gu, '');
    expect(people[0]!.local).toBe(`${ascii(people[0]!.first).charAt(0)}.${ascii(people[0]!.last)}`);
    expect(people[1]!.local).toBe(`${ascii(people[1]!.first).charAt(0)}${ascii(people[1]!.last)}`);
    expect(people[2]!.local).toMatch(new RegExp(`\\.${ascii(people[2]!.last)}$`));
    expect(o).not.toMatch(/\b(?:anna|lena|schmidt|hoffmann|krause)\b/i);
    expect(o).toContain('test@example.com');

    const eml = 'Message-ID: <AB12.anna.schmidt@contoso.de>\r\nIn-Reply-To: <XY99@contoso.de>\r\nFrom: Anna Schmidt <a.schmidt@contoso.de>\r\nSubject: Test\r\n\r\nHallo\r\n';
    const reply = 'Message-ID: <CD34@contoso.de>\r\nIn-Reply-To: <AB12.anna.schmidt@contoso.de>\r\nFrom: Max Hoffmann <mhoffmann@contoso.de>\r\nSubject: AW: Test\r\n\r\nDanke\r\n';
    const two = await run([file('a.eml', eml), file('b.eml', reply)], {}, model);
    const a = two.out.get('a.eml')!;
    const b = two.out.get('b.eml')!;
    const id = /^Message-ID: <([^>]+)>/m.exec(a)![1]!;
    expect(id).toMatch(/^[0-9a-f]{8}@mail\.example$/);
    expect(b).toContain(`In-Reply-To: <${id}>`);
    expect(b).toContain('Subject: AW: Test');
  });
});

describe('the same job however it is spread over threads', () => {
  // enough text for several documents and several model calls, a name the model and the rules both see,
  // repeated pieces, a mail with headers, and a file no handler reads
  const files: JobFile[] = [];
  for (let i = 0; i < 40; i++) {
    const lines = Array.from({ length: 20 + i * 12 }, (_, j) => `Bericht ${i}.${j}: Zorbas Okonkwo hat die Matrix abgestimmt, Frau Weber prüft Ticket INC${100000 + i * 1000 + j}.`);
    files.push(file(`Projekt ${i % 4}/Bericht_${i}_Okonkwo.txt`, lines.join('\n') + '\nStatus: offen\n'));
  }
  files.push(file('Mail/a.eml', 'From: Anna Lehmann <anna.lehmann@contoso-it.de>\nTo: Zorbas Okonkwo <z.okonkwo@contoso-it.de>\nSubject: Matrix\n\nHallo Zorbas,\nbitte prüfen.\nViele Grüße\nAnna\n'));
  files.push(file('bild.bin', '\u0000\u0001'));
  const state = (job: MaskJob) =>
    JSON.stringify({
      reg: job.reg.snapshot(),
      texts: job.scanner.texts,
      partial: job.scanner.partial,
      files: [...job.files.values()],
    }, (_k, v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v] : v));

  it('scans files on any thread in any order and applies them in input order to the same state', async () => {
    for (const budget of [20_000_000, 50_000]) {
      const one = new MaskJob(testLexicon(), registry(), { seed: 't', fullTextBudget: budget });
      for (const f of files) await one.scanFile(f);
      const many = new MaskJob(testLexicon(), registry(), { seed: 't', fullTextBudget: budget });
      // read last file first, as a slow first file on one worker and fast ones on others would
      const scans = new Map<string, Awaited<ReturnType<typeof scanContent>>>();
      for (const f of [...files].reverse()) scans.set(f.path, await scanContent(many.handlers, many.lex, f, true));
      for (const f of files) if (!many.precheck(f.path, f.size)) many.applyScan(f.path, scans.get(f.path)!);
      expect(state(many)).toBe(state(one));
    }
  });

  it('lets the model read while files are scanned, in the same calls as reading at the end', async () => {
    const model = () => {
      const calls: string[][] = [];
      const ner: NerModel = {
        id: 'fake',
        detect: async (texts) => {
          calls.push(texts);
          return texts.map((t) => [...t.matchAll(/Zorbas Okonkwo|Matrix/g)].map((m): NerSpan => ({ label: m[0] === 'Matrix' ? 'org' : 'person', start: m.index, end: m.index + m[0].length, score: 0.95 })));
        },
      };
      return { ner, calls };
    };
    const end = model();
    const atEnd = new MaskJob(testLexicon(), registry(), { seed: 't' });
    for (const f of files) await atEnd.scanFile(f);
    await atEnd.classify(end.ner);
    const during = model();
    const whileScanning = new MaskJob(testLexicon(), registry(), { seed: 't' });
    await whileScanning.scanFile(files[0]!);
    whileScanning.readWhileScanning(during.ner);
    for (const f of files.slice(1)) await whileScanning.scanFile(f);
    // the model has started before the last file is scanned
    expect(during.calls.length).toBeGreaterThan(0);
    await whileScanning.classify(during.ner);
    expect(end.calls.length).toBeGreaterThan(2);
    expect(during.calls).toEqual(end.calls);
    expect(JSON.stringify(whileScanning.reg.snapshot(), (_k, v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v] : v))).toBe(JSON.stringify(atEnd.reg.snapshot(), (_k, v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v] : v)));
    expect(whileScanning.restoreData().entries).toEqual(atEnd.restoreData().entries);
  });
});

describe('the list of replacements', () => {
  it('shows each person as the model marked them, and the switch keeps the whole person', async () => {
    const text = 'Steve Okonkwo prüft das. Okonkwo meldet sich. Ritterwald sagt zu.';
    const { job } = await run([file('a.txt', text)], {}, namesModel(['Steve Okonkwo', 'Okonkwo', 'Ritterwald']));
    const rows = job.entries();
    expect(rows.map((e) => [e.text, e.kind])).toEqual([
      ['Steve Okonkwo', 'person'],
      ['Ritterwald', 'person'],
    ]);
    // Okonkwo alone counts for the person
    expect(rows[0]!.mentions).toBe(2);
    job.answer(rows[0]!.key, 'keep');
    expect(job.getMasker().maskText(text)).toMatch(/^Steve Okonkwo prüft das\. Okonkwo meldet sich\. \p{Lu}\p{Ll}+ sagt zu\.$/u);
    expect(job.entries()[0]).toMatchObject({ text: 'Steve Okonkwo', decision: 'keep', substitute: 'Steve Okonkwo' });
  });
});

describe('a name the model marks is masked whole', () => {
  // what the real model (bardsai EU PII v3, int8) marks as one person, score 1.00, and the masker used to leave whole or in part
  const NAMES = ['ANNA SCHMIDT', 'Anna KIM', 'Emma LEE', 'Maria de la Cruz García', 'Karl Theodor von und zu Guttenberg'];

  it('in capitals, with a surname of three letters, and with any number of words', async () => {
    for (const name of NAMES) {
      const text = `Please contact ${name} for details.`;
      const o = (await run([file('a.txt', text)], { markStandIns: false }, namesModel([name]))).out.get('a.txt')!;
      // the particles and "und" stay; every other word of the name goes
      const left = name.split(' ').filter((w) => !['de', 'la', 'von', 'und', 'zu'].includes(w) && o.includes(w));
      expect(left, `${name} → ${o}`).toEqual([]);
    }
  });

  it('holds a file where a name the model marked stays as it was, and names the words', async () => {
    const text = 'Abgestimmt mit Zorblat Quenk.';
    const job = new MaskJob(testLexicon(), registry(), { markStandIns: false });
    await job.scanFile(file('a.txt', text));
    await job.classify(namesModel([]));
    // the model's mark, as if nothing had registered its words
    const key = job.scanner.texts.find((t) => t.text.includes('Zorblat'))!.key;
    job.scanner.marks.set('a.txt', new Map([[key, [{ start: text.indexOf('Zorblat'), end: text.indexOf('.'), label: 'person' }]]]));
    expect(await job.writeFile(file('a.txt', text))).toBeNull();
    expect(job.files.get('a.txt')).toMatchObject({ status: 'skipped', reason: 'unsafe', held: true });
    expect(job.files.get('a.txt')!.detail).toContain('Zorblat, Quenk');
  });

  // the model marks in a.txt only: what it marked there must not change how b.txt is masked
  const onlyIn = (cue: string, people: string[]): NerModel => {
    const inner = namesModel(people);
    return { id: 'only-in', detect: async (texts) => (await inner.detect(texts)).map((spans, i) => (texts[i]!.includes(cue) ? spans : [])) };
  };

  it('masks a mention of a person everywhere, also where the model marked the mention with its @', async () => {
    const files = [file('a.txt', 'Kwame Tadić leitet das Projekt.\n\n- [ ] @Kwame: Angebot einholen'), file('b.txt', '- [ ] @Kwame: Termin abstimmen')];
    const { out } = await run(files, { markStandIns: false }, onlyIn('leitet', ['Kwame Tadić', '@Kwame']));
    expect(out.get('a.txt')).not.toContain('Kwame');
    expect(out.get('b.txt')).not.toContain('Kwame');
  });

  it('keeps initials the model marked as a person initials, masked where they read as initials', async () => {
    const files = [file('a.txt', 'Sabine Schulz leitet das Projekt.\n\nBudget rot SS Termine rot'), file('b.txt', 'Offen: Testdaten (SS).')];
    const { out } = await run(files, { markStandIns: false }, onlyIn('leitet', ['Sabine Schulz', 'SS']));
    expect(out.get('a.txt')).not.toMatch(/\bSS\b/);
    expect(out.get('b.txt')).not.toMatch(/\bSS\b/);
    // the stand-in for initials is initials
    expect(out.get('b.txt')).toMatch(/\(\p{Lu}{2}\)/u);
  });
});

describe('the review decides about a person, not about the words they share', () => {
  it('keeps Anna Schmidt and still masks Peter Schmidt, and counts each of them', async () => {
    const files = [file('a.txt', 'Please contact Anna Schmidt.'), file('b.txt', 'Please contact Peter Schmidt.')];
    const job = new MaskJob(testLexicon(), registry(), { markStandIns: false });
    for (const f of files) await job.scanFile(f);
    await job.classify(namesModel(['Anna Schmidt', 'Peter Schmidt']));
    const rows = job.entries();
    expect(rows.map((e) => [e.text, e.mentions, e.files])).toEqual([['Anna Schmidt', 1, 1], ['Peter Schmidt', 1, 1]]);
    job.answer(rows.find((e) => e.text === 'Anna Schmidt')!.key, 'keep');
    const out = await Promise.all(files.map(async (f) => fromUtf8((await job.writeFile(f))!.bytes)));
    expect(out[0]).toBe('Please contact Anna Schmidt.');
    expect(out[1]).not.toMatch(/Peter|Schmidt/);
    expect(job.entries().find((e) => e.text === 'Peter Schmidt')).toMatchObject({ decision: 'mask' });
  });
});

describe('mixed folder exports', () => {
  it('keeps short, plus-tagged, role and numeric mailboxes distinct, inert and stable with companies off', async () => {
    const input = "a@northwind.de 47@northwind.de anne+team@northwind.de anne+sales@northwind.de o'neill@northwind.de info@northwind.de";
    const { out, job } = await run([file('mail.txt', input)], { groups: { person: true, org: false, address: true, ids: true, amount: false } });
    const masked = out.get('mail.txt')!;
    expect(masked, JSON.stringify([...job.files.values()])).toBeDefined();
    for (const v of input.split(' ')) expect(masked).not.toContain(v);
    expect(new Set(masked.split(' ')).size).toBe(6);
    expect(masked.match(/\.example/g)).toHaveLength(6);
    expect(new Restorer(job.restoreData().entries).restore(masked).text).toBe(input);
  });

  it('distinguishes people who share a surname and restores each placeholder', async () => {
    const text = 'Anna Schmidt and Peter Schmidt.';
    const { job, out } = await run([file('names.txt', text)], { style: 'placeholder' }, namesModel(['Anna Schmidt', 'Peter Schmidt']));
    const value = out.get('names.txt')!;
    expect(new Set(value.match(/Person_\d+/g)).size).toBe(2);
    expect(new Restorer(job.restoreData().entries).restore(value).text).toBe(text);
  });

  it('masks dotted folder names and replaces the full sharing target including encoded paths and tokens', async () => {
    const url = 'https://acme.sharepoint.com/:x:/r/Staff/Anna%20Schmidt.xlsx?e=secretcode';
    const { job, out } = await run([file('Anna.Schmidt/a.txt', url + ' https://1drv.ms/u/s!private')], {}, namesModel(['Anna Schmidt']));
    expect([...out.keys()][0]).not.toMatch(/Anna|Schmidt/);
    expect([...out.values()][0]).toMatch(/^https:\/\/link\.example\/[a-z]+ https:\/\/link\.example\/[a-z]+$/);
    expect(job.overview()).toContainEqual({ kind: 'links', count: 2 });
  });

  it('masks phones, addresses and names inside escaped links, as Outlook writes them in a plain-text body', async () => {
    const body = [
      'Mit freundlichen Grüßen',
      'Sabine Lange',
      'Tel.: +49 89 1234567 <tel:+49%2089%201234567>',
      'Mobil: +49 171 7654321 <tel:+49%20171%207654321>',
      'E-Mail: sabine.lange@helix-systemtechnik.de <mailto:sabine.lange@helix-systemtechnik.de>',
      'https://eur01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fhelix.de&data=05%7C02%7Csabine.lange%40helix-systemtechnik.de%7C8a1f&reserved=0',
      'https://intranet.example.com/people?q=Sabine%20Lange',
      '',
    ].join('\r\n');
    const qp = body.replace(/=/g, '=3D').replace(/ü/g, '=C3=BC').replace(/ß/g, '=C3=9F');
    const mail = `From: Sabine Lange <sabine.lange@helix-systemtechnik.de>\r\nTo: Max Koch <max.koch@vireo.de>\r\nSubject: Status\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp}`;
    const { job, out } = await run([file('Mail.eml', mail)], {}, namesModel(['Sabine Lange', 'Max Koch']));
    const masked = out.get('Mail.eml');
    expect(masked, JSON.stringify(job.files.get('Mail.eml'))).toBeDefined();
    const text = decodeURIComponent(masked!.replace(/=\r\n/g, '').replace(/=3D/g, '=').replace(/%(?![0-9A-F]{2})/g, '%25'));
    for (const leak of ['1234567', '7654321', 'sabine', 'Sabine', 'Lange']) expect(text, leak).not.toContain(leak);
    expect(text).toContain('<tel:[phone]>');
  });

  it('gives a mail domain named after a person their stand-in when companies are kept', async () => {
    const text = 'Anna Müller <anna@annamueller.com>, www.annamueller.com\nBitte an thomas@thomas-hartmann.com, Thomas Hartmann ist zuständig: t.hartmann@hartmann-consulting.de\n';
    const people = namesModel(['Anna Müller', 'Thomas Hartmann']);
    const { job, out } = await run([file('mail.txt', text)], { groups: { person: true, org: false, address: true, ids: true, amount: false } }, people);
    const masked = out.get('mail.txt');
    expect(masked, JSON.stringify(job.files.get('mail.txt'))).toBeDefined();
    for (const leak of ['anna', 'mueller', 'Müller', 'thomas', 'hartmann', 'Hartmann']) expect(masked!.toLowerCase(), leak).not.toContain(leak.toLowerCase());
    // the company word stays, as companies are kept
    expect(masked).toMatch(/@[a-z]+-consulting\.example/);
    expect(new Restorer(job.restoreData().entries).restore(masked!).text).toContain('anna@annamueller.com');
  });

  it('handles Graph fields, grouped IBANs, international contacts and tabular HTML exports', async () => {
    const { out } = await run([
      file('users.json', JSON.stringify({ businessPhones: ['4255550123'], employeeId: 'E12876', clientSecret: 'donttell', userPrincipalName: 'u@contoso.com' })),
      file('invoice.txt', 'de89\u202f3704 0044 0532 0130 00\n(415) 555-0199'),
      file('contacts.xls', '<html><table><tr><td>jd@contoso.com</td></tr></table></html>'),
    ]);
    expect(out.size).toBe(3);
    expect(JSON.parse(out.get('users.json')!)).toMatchObject({ businessPhones: ['[[phone]]'], employeeId: '[[id]]', clientSecret: '[[secret]]' });
    expect(out.get('invoice.txt')).toBe('[[iban]]\n[[phone]]');
    expect(out.get('contacts.xls')).toContain('<td>');
    expect([...out.values()].join('')).not.toContain('contoso.com');
  });

  it('rewrites RTF escapes and metadata and rejects damaged or opaque inputs', async () => {
    const { out, job } = await run([
      file('memo.rtf', String.raw`{\rtf1\ansi\ansicpg1252{\info{\author Anna Schmidt}}Hallo Max M\'fcller.}`),
      file('private.antasar', 'a private key'), file('damaged.docx', 'unpacked?'), file('broken.json', '{"employeeId":'),
      file('binary.csv', 'name,foo\x00bar'), file('object.rtf', String.raw`{\rtf1{\object hidden}}`),
    ], {}, namesModel(['Anna Schmidt', 'Max Müller']));
    expect([...out.keys()], JSON.stringify([...job.files.values()])).toEqual(['memo.rtf']);
    expect(out.get('memo.rtf')).not.toMatch(/Schmidt|Anna|Max|fcller/);
  });

  it('keeps file and directory names distinct across case and Unicode normalization', async () => {
    const paths = ['A.txt', 'a.txt/list.txt', 'NUL.txt', 'Å.txt', 'A\u030a.txt', 'x'.repeat(240) + '.txt', 'notes. /aux'];
    const { out } = await run(paths.map((s) => file(s, 'note')));
    expect([...out.keys()]).toEqual(['A.txt', 'a.txt (2)/list.txt', '_NUL.txt', 'Å.txt', 'A\u030a (2).txt', 'File.txt', 'notes/_aux']);
  });
});

it('uses known surnames after titles and in person fields without masking the same ordinary word everywhere', async () => {
  const { out } = await run([
    file('directory.csv', 'First Name,Last Name,Region\nAnna,Koch,West\n'),
    file('owners.csv', 'Tags,Number\nReview; Koch; Finance,42\n'),
    file('Koch.txt', 'Herr Koch. Der Koch kocht.\n@Koch: ok. Koch ist ein Beruf.\n'),
  ], {}, namesModel([]));
  expect(out.get('directory.csv')).not.toMatch(/Anna|Koch/);
  expect(out.get('owners.csv')).toContain('Review; Koch; Finance');
  expect(out.get('Koch.txt')).toContain('Der Koch kocht.');
  expect(out.get('Koch.txt')).toContain('Koch ist ein Beruf.');
  expect(out.get('Koch.txt')).not.toMatch(/Herr Koch|@Koch/);
});

it('uses tentative model evidence only for a name confirmed in a different file', async () => {
  const model: NerModel = { id: 'uncertain', detect: async (texts) => texts.map((t) =>
    Array.from(t.matchAll(/Koch|Zorblat/g), (m) => ({
      start: m.index, end: m.index + m[0].length, label: 'person', score: 0.45, soft: true,
    }))) };
  const { out } = await run([file('memo.txt', 'Koch und Zorblat'), file('staff.csv', 'First Name,Last Name\nAnna,Koch\n')], {}, model);
  expect(out.get('memo.txt')).toContain('und Zorblat');
  expect(out.get('memo.txt')).not.toContain('Koch');
});

it('parses number-first addresses only where the model identified an address', async () => {
  const ordinary = 'There were 30 minutes of drive time. We have 2 full court hearings this week.';
  const address = '221B Baker Street, London';
  const { out } = await run([file('memo.txt', ordinary + '\n\n' + address)], {}, {
    id: 'address',
    detect: async (texts) => texts.map((t) => {
      const start = t.indexOf(address);
      return start < 0 ? [] : [{ start, end: start + address.length, label: 'address', score: 0.99 }];
    }),
  });
  expect(out.get('memo.txt')).toContain(ordinary);
  expect(out.get('memo.txt')).not.toContain('Baker Street');
});

it('does not mistake the end of a date and a later title for a US street address', async () => {
  const text = 'Ab 12.03.2027 die Verwaltung. Laut Herrn Prof. Dr. Weber ist sie bereit.';
  const { out } = await run([file('memo.txt', text)]);
  expect(out.get('memo.txt')).toContain('12.03.2027 die Verwaltung. Laut Herrn Prof. Dr.');
});

it('coalesces repeated labelled cells and keeps their counts and replacements', async () => {
  const f = file('export.csv', 'Owner,Company\n' + 'Anna Schmidt,Helix GmbH\n'.repeat(1000));
  const { job, out } = await run([f], {}, namesModel(['Anna Schmidt'], ['Helix GmbH']));
  expect(job.scanner.texts.length).toBeLessThan(10);
  expect(job.reg.pairs.get('anna|schmidt')?.mentions).toBe(1000);
  expect(job.reg.last.get('schmidt')?.mentions).toBe(1000);
  expect(job.reg.orgs.get('helix')?.mentions).toBe(1000);
  expect(out.get('export.csv')).not.toMatch(/Anna|Schmidt|Helix/);
});

it('uses the column role when the model recognizes the same word as both a first and family name', async () => {
  const { out, job } = await run([file('staff.csv', 'First Name,Last Name\nTaylor,Smith\nSam,Taylor\n')], {}, namesModel(['Taylor', 'Smith', 'Sam']));
  const m = job.getMasker();
  expect(m.firstMap.get('taylor')).toBeDefined();
  expect(m.lastMap.get('taylor')).toBeDefined();
  expect(out.get('staff.csv')).toContain('[[' + m.firstMap.get('taylor') + ']],');
  expect(out.get('staff.csv')).toContain(',[[' + m.lastMap.get('taylor') + ']]');
});

it('asks the same model about a local line and keeps its decision specific to that occurrence', async () => {
  const reread: string[] = [];
  const model: NerModel = {
    id: 'context',
    detect: async (texts) => texts.map((t) => {
      if (t.includes('\n')) return [];
      reread.push(t);
      if (t !== 'Koch reviewed the plan.') return [];
      return [{ start: 0, end: 4, label: 'person', score: 0.98 }];
    }),
  };
  const { out } = await run([
    file('staff.csv', 'First Name,Last Name\nAnna,Koch\n'),
    file('memo.txt', 'Koch reviewed the plan.\nKoch ist ein Beruf.'),
  ], {}, model);
  expect(reread).toContain('Koch reviewed the plan.');
  expect(out.get('memo.txt')).toContain('Koch ist ein Beruf.');
  expect(out.get('memo.txt')).not.toContain('Koch reviewed');
});

it('lets the model distinguish a deadline from the same word in a full name nearby', async () => {
  const model: NerModel = {
    id: 'calendar',
    detect: async (texts) => texts.map((t) => t.includes('John May') ? [...t.matchAll(/John May|May/g)].map((m) => ({
      start: m.index, end: m.index + m[0].length, label: 'person', score: 0.95,
    })) : []),
  };
  const { out } = await run([file('report.txt', 'Due by May. Another note.\n\nAsk John May for details.')], {}, model);
  expect(out.get('report.txt')).toContain('Due by May.');
  expect(out.get('report.txt')).not.toContain('John May');
});

describe("the user's never-mask list", () => {
  it('keeps a company of several words, also without its legal form, and still writes the file', async () => {
    const text = 'Nordic Solutions GmbH liefert. Mit Nordic Solutions ist alles klar, sagt anna.mueller@nordic-solutions.de. Anna Müller prüft.\n';
    const { job, out } = await run([file('a.txt', text)], { neverMask: ['Nordic Solutions GmbH'] }, namesModel(['Anna Müller'], ['Nordic Solutions GmbH', 'Nordic Solutions']));
    expect(job.files.get('a.txt')!.status).toBe('written');
    expect(job.reg.orgs.size).toBe(0);
    const o = out.get('a.txt')!;
    expect(o).toContain('Nordic Solutions GmbH liefert. Mit Nordic Solutions ist');
    expect(o).not.toContain('Müller');
  });

  it('keeps a person of the list and masks the others, the same in every write worker', async () => {
    const text = 'Max Müller und Anna Schmidt prüfen. Herr Müller meldet sich.\n';
    const newJob = () => new MaskJob(testLexicon(), registry(), { neverMask: ['Max Müller'], seed: 'keep' });
    const { one, single, parallel } = await writeBothWays(newJob, [file('a.txt', text)], undefined, namesModel(['Max Müller', 'Anna Schmidt', 'Müller']));
    expect(one.files.get('a.txt')!.status).toBe('written');
    const o = fromUtf8(single[0]!.bytes);
    expect(o).toContain('Max Müller und');
    expect(o).toContain('Herr Müller meldet');
    expect(o).not.toContain('Schmidt');
    expect(fromUtf8(parallel[0]!.bytes)).toBe(o);
  });
});

describe('a name added in the review', () => {
  it('is masked wherever it stands, in any case, also when it is a word too', async () => {
    const text = 'Koch meldet sich. Herr Koch prüft. KOCH bestätigt.\n';
    const job = new MaskJob(testLexicon(), registry());
    await job.scanFile(file('a.txt', text));
    await job.classify(namesModel([]));
    expect(job.addName('Koch')).toBe('person');
    const out = fromUtf8((await job.writeFile(file('a.txt', text)))!.bytes);
    expect(job.files.get('a.txt')!.status).toBe('written');
    expect(out).not.toMatch(/koch/i);
  });
});

describe('a company named by one word and its domain', () => {
  it('keeps a link working and marks a host name whole', async () => {
    const text = 'Helix GmbH: Login unter https://helix.de/login, Infos auf helix.de, Mail an anna.mueller@helix.de.\n';
    const { out } = await run([file('a.txt', text)], {}, namesModel(['Anna Müller'], ['Helix GmbH']));
    const o = out.get('a.txt')!;
    expect(o).toMatch(/Login unter https:\/\/[a-z]+\.de\/login,/);
    expect(o).toMatch(/Infos auf \[\[[a-z]+\.de\]\],/);
    expect(o).toMatch(/^\[\[[A-Z][a-z]+ GmbH\]\]:/);
    expect(o).not.toMatch(/helix/i);
  });

  it('marks a host name with a two-part suffix whole', async () => {
    const text = 'Helix Ltd. in London: siehe helix.co.uk oder schreib an anna.mueller@helix.co.uk.\n';
    const { out } = await run([file('a.txt', text)], {}, namesModel(['Anna Müller'], ['Helix Ltd.']));
    expect(out.get('a.txt')).toMatch(/siehe \[\[[a-z]+\.co\.uk\]\] oder/);
    expect(out.get('a.txt')).not.toMatch(/helix/i);
  });
});

describe('restore and stand-ins', () => {
  it('restores a company placeholder to the whole name it replaced', async () => {
    const { job, out } = await run([file('a.txt', 'Die Helix Logistik GmbH liefert.\n')], { style: 'placeholder' }, namesModel([], ['Helix Logistik GmbH']));
    expect(out.get('a.txt')).toBe('Die [[Org_001]] liefert.\n');
    expect(job.restoreData().entries).toContainEqual({ type: 'org', original: 'Helix Logistik GmbH', substitute: 'Org_001' });
  });

  it('gives Peters its own stand-in next to a Peter, not Peter’s with an s', async () => {
    const { job } = await run([file('a.txt', 'Peter Schmidt und Anna Peters. Peters meldet sich.\n')], {}, namesModel(['Peter Schmidt', 'Anna Peters', 'Peters']));
    const m = job.getMasker();
    expect(m.maskText('Peters')).toBe(m.lastMap.get('peters'));
  });

  it.each([['Eichhagen', 'EICHHAGENS'], ['Ahrenholz', "AHRENHOLZ'"]])('reads MÜLLERS as Müller’s genitive when replaced by %s', async (substitute, genitive) => {
    const { job } = await run([file('a.txt', 'Anna Müller prüft.\nMÜLLERS TEAM\n')], {
      previous: [{ type: 'last', original: 'Müller', substitute }],
    }, namesModel(['Anna Müller', 'MÜLLERS']));
    expect(job.reg.last.has('muellers')).toBe(false);
    expect(job.getMasker().maskText('MÜLLERS TEAM')).toBe(`${genitive} TEAM`);
  });

  it('keeps the names of earlier batches in a follow-up key, and gives a returning person the same stand-in', async () => {
    const first = await run([file('a.txt', 'Anna Müller und Max Schmidt prüfen.\n')], {}, namesModel(['Anna Müller', 'Max Schmidt']));
    const key = first.job.restoreData();
    const anna = key.entries.find((e) => e.original === 'Anna Müller')!;
    const max = key.entries.find((e) => e.original === 'Max Schmidt')!;
    const next = await run([file('b.txt', 'Max Schmidt und Jonas Weber liefern.\n')], { previous: key.entries, previousSeed: key.seed }, namesModel(['Max Schmidt', 'Jonas Weber']));
    const entries = next.job.restoreData().entries;
    // Anna is not in the second folder: her entry stays, so one key restores both copies
    expect(entries).toContainEqual(anna);
    expect(entries).toContainEqual(max);
    expect(entries.filter((e) => e.type === 'name' && e.original === 'Max Schmidt')).toHaveLength(1);
    expect(entries.map((e) => e.original)).toContain('Jonas Weber');
    // nobody new shares a stand-in with someone from the first batch
    const whole = entries.filter((e) => e.type === 'name' && / /.test(e.original) && !/[.,]/.test(e.original));
    expect(new Set(whole.map((e) => e.substitute)).size).toBe(whole.length);
  });

  it('leaves a kept person out of the count, the initials and the restore file', async () => {
    const text = 'Anna Müller, Anna Schmidt und Max Müller prüfen.\n';
    const { job } = await run([file('a.txt', text)], {}, namesModel(['Anna Müller', 'Anna Schmidt', 'Max Müller']));
    job.answer(`pair:${[...job.reg.pairs.keys()].find((k) => k === 'anna|mueller')}`, 'keep');
    expect(job.reg.peopleCount()).toBe(2);
    expect(job.getMasker().initialsMap.has('AM')).toBe(false);
    expect(job.restoreData().entries.map((e) => e.original)).not.toContain('Anna Müller');
  });
});

describe('first-name and surname columns', () => {
  it('link the two cells of one row into one person, also when a first name repeats', async () => {
    const csv = 'Vorname,Nachname,Rolle\nAnna,Schmidt,PL\nMax,Koch,Dev\nAnna,Krause,QA\n';
    const { job } = await run([file('team.csv', csv)], {}, namesModel([]));
    expect([...job.reg.pairs.keys()].sort()).toEqual(['anna|krause', 'anna|schmidt', 'max|koch']);
    expect(job.reg.first.get('anna')!.mentions).toBe(2);
  });
});

describe('reading a mention of a name again', () => {
  /** The full read marks Max Koch; reading a sentence again, the model answers with `again`. */
  const model = (again: Partial<NerSpan>): NerModel & { rechecked: number } => {
    let calls = 0;
    const m = {
      id: 'recheck',
      rechecked: 0,
      async detect(texts: string[]) {
        if (calls++ === 0) return texts.map((t) => [...t.matchAll(/Max Koch/g)].map((x) => ({ start: x.index, end: x.index + 8, label: 'person' as const, score: 0.95 })));
        m.rechecked += texts.length;
        return texts.map((t) => [...t.matchAll(/Koch/g)].map((x) => ({ start: x.index, end: x.index + 4, label: 'person' as const, score: 0.6, ...again })));
      },
    };
    return m;
  };
  const text = 'Max Koch leitet das Projekt.\n\nDer Termin mit Koch ist am Montag.\n';

  it('counts only a person the model decided on, not a soft guess', async () => {
    const soft = await run([file('a.txt', text)], {}, model({ soft: true }));
    expect(soft.out.get('a.txt')).toContain('Termin mit Koch ist');
    const hard = await run([file('a.txt', text)], {}, model({}));
    expect(hard.out.get('a.txt')).not.toContain('Koch');
  });

  it('reads at most 200 mentions of one name again', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `Punkt ${i}: Koch prüft den Stand.`).join('\n\n');
    const m = model({});
    await run([file('a.txt', `Max Koch leitet.\n\n${lines}\n`)], {}, m);
    expect(m.rechecked).toBe(200);
  });
});
