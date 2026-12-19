// Leak paths: register literals the masker must replace, header cells, column cues, Jira and Azure
// DevOps identifiers, seeds, file names, system files.

import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { fromUtf8, utf8 } from './formats/encoding.ts';
import { contentTypes, NS, rels, XML_DECL, zipParts } from './formats/ooxml/testkit.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { textFallbackHandler, textFamilyHandlers } from './formats/text-family.ts';
import { xlsxHandler } from './formats/xlsx.ts';
import { zipHandler } from './formats/zip.ts';
import { MaskJob, type JobFile, type JobOptions } from './job.ts';
import { Lexicon } from './lexicon.ts';
import { Masker } from './mask.ts';
import { Register } from './register.ts';
import { namesModel, TEST_LEXICON, testLexicon } from './testing.ts';
import type { NerModel } from './detect/classify.ts';

const registry = () => new HandlerRegistry([xlsxHandler, zipHandler, ...textFamilyHandlers, textFallbackHandler]);
const file = (path: string, data: string | Uint8Array): JobFile => {
  const bytes = typeof data === 'string' ? utf8(data) : data;
  return { path, size: bytes.length, read: async () => bytes };
};

async function run(files: JobFile[], opts: Partial<JobOptions> = {}, model?: NerModel, lex = testLexicon()) {
  const job = new MaskJob(lex, registry(), { seed: 'test', ...opts });
  for (const f of files) await job.scanFile(f);
  await job.classify(model);
  const out = new Map<string, Uint8Array>();
  for (const f of files) {
    const r = await job.writeFile(f);
    if (r) out.set(r.path, r.bytes);
  }
  const text = (p: string) => fromUtf8(out.get(p)!);
  return { job, out, text };
}

const groups = { person: true, org: true, address: true, ids: true, amount: false };
const masker = (reg: Register) => new Masker(reg, { groups, style: 'realistic', customWords: [] }, 'test');

describe('register literals', () => {
  it('replaces phones, IDs, IBANs and secrets that only the model or a context found, everywhere', () => {
    const reg = new Register(testLexicon());
    reg.addLiteral('phone', '1715551234', 'a');
    reg.addLiteral('id', 'X7-99812', 'a');
    reg.addLiteral('secret', 'hunter2hunter', 'a');
    reg.addLiteral('iban', 'DE00 1234 5678 9012', 'a');
    const m = masker(reg);
    expect(m.maskText('Ruf an: 1715551234. Ausweis x7-99812, Kennwort hunter2hunter, Konto DE00 1234 5678 9012.')).toBe(
      'Ruf an: [phone]. Ausweis [id], Kennwort [secret], Konto [iban].',
    );
    // a number inside a longer number is another number; short numbers are not replaced everywhere
    expect(m.maskText('Auftrag 917155512345')).toBe('Auftrag 917155512345');
    reg.addLiteral('id', '4711', 'a');
    expect(masker(reg).maskText('Kostenstelle 4711')).toBe('Kostenstelle 4711');
  });

  it('takes only what looks like a secret after "Passwort:", and keeps a zero-padded number where it stands', async () => {
    const notes = 'Zugangsdaten: siehe Keepass / Passwort: folgt separat / Token: wird nachgereicht / PIN: bitte anrufen\nKennwort: Sommer2024!, Kostenstelle 0001234567';
    const { text } = await run([file('a.txt', notes), file('b.txt', 'Der Bericht folgt am Montag. Kostenstelle 0001234567 bitte siehe Anhang.')]);
    expect(text('a.txt')).toContain('Kennwort: [[secret]], Kostenstelle');
    expect(text('a.txt')).toContain('siehe Keepass / Passwort: folgt separat / Token: wird nachgereicht / PIN: bitte');
    // 0001234567 is no phone: no number starts 000 (zero-padded SAP and ERP numbers do)
    expect(text('a.txt')).toContain('Kostenstelle 0001234567');
    expect(text('b.txt')).toBe('Der Bericht folgt am Montag. Kostenstelle 0001234567 bitte siehe Anhang.');
  });

  it('puts the literals into the raw sweep', async () => {
    const { rawSweep } = await import('./sweep.ts');
    const reg = new Register(testLexicon());
    reg.addLiteral('id', 'X7-99812', 'a');
    expect(rawSweep(utf8('<p>Ausweis X7-99812</p>'), masker(reg).sweep).map((l) => l.text)).toEqual(['X7-99812']);
  });

  it('masks Jira and Azure DevOps identifiers; mentions get the substitute name', async () => {
    const acc = '5b10a2:844c2a3e-1a2b-4c5d-8e9f-0123456789ab';
    const json = JSON.stringify({
      issues: [
        {
          key: 'PHX-7',
          fields: {
            assignee: { self: `https://x.atlassian.net/rest/api/2/user?accountId=${acc}`, accountId: acc, displayName: 'Anna Müller', avatarUrls: { '48x48': `https://avatar.example/${acc}/48` } },
            reporter: { self: 'https://jira.local/rest/api/2/user?username=rzimm', name: 'rzimm', key: 'JIRAUSER10101', displayName: 'Rolf Zimmermann', avatarUrls: { '48x48': 'https://jira.local/secure/useravatar?ownerId=rzimm&avatarId=1' } },
            comment: { comments: [{ body: `[~accountid:${acc}] bitte prüfen, [~rzimm] auch. JIRAUSER10101 hat es gesehen.` }] },
          },
        },
      ],
    });
    const ado = JSON.stringify({
      fields: {
        'System.AssignedTo': {
          displayName: 'Sabine Brandt',
          uniqueName: 'HELIX\\sbrandt',
          id: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
          descriptor: 'aad.MDAwMDAwMDAtMDAwMC04ODg4LTAwMDAtMDAwMDAwMDAwMDAw',
          imageUrl: 'https://dev.azure.com/org/_apis/GraphProfile/MemberAvatars/aad.MDAwMDAwMDAtMDAwMC04ODg4LTAwMDAtMDAwMDAwMDAwMDAw',
        },
        'System.Description': '<div><a href="#" data-vss-mention="version:2.0,0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0">@Katrin Lehmann</a> bitte freigeben</div>',
      },
    });
    const csv = `Issue key,Comment\nPHX-8,"25/Jan/26 11:09 AM;${acc};Feedback kommt"\n`;
    const model = namesModel(['Anna Müller', 'Rolf Zimmermann', 'Sabine Brandt', 'Katrin Lehmann']);
    const { text } = await run([file('jira.json', json), file('ado.json', ado), file('jira.csv', csv)], {}, model);
    const all = text('jira.json') + text('ado.json') + text('jira.csv');
    for (const leak of [acc, 'rzimm', 'JIRAUSER10101', 'sbrandt', '0f1e2d3c-4b5a', 'aad.MDAw', 'Katrin', 'Lehmann', 'Müller', 'Zimmermann']) expect(all, leak).not.toContain(leak);
    expect(text('jira.json')).toContain('[~accountid:[[id]]]');
    expect(text('jira.json')).toContain('"key": "PHX-7"'.replace(': ', ':'));
    // the mention keeps its markup and reads as a person
    expect(text('ado.json')).toMatch(/>@\[\[\p{Lu}\p{L}+ \p{Lu}\p{L}+\]\]<\/a>/u);
    expect(text('jira.csv')).toContain('25/Jan/26 11:09 AM;[[id]];Feedback kommt');
  });
});

describe('header cells and column cues', () => {
  it('masks the names the model finds in a header row', async () => {
    const csv = 'Aufgabe;Anna Lehmann;Rolf Zimmermann\nTestdaten;x;\nAbnahme;;x\n';
    const { text } = await run([file('matrix.csv', csv)], {}, namesModel(['Anna Lehmann', 'Rolf Zimmermann']));
    expect(text('matrix.csv')).not.toMatch(/Lehmann|Zimmermann/);
    expect(text('matrix.csv')).toMatch(/^Aufgabe;/);
  });

  it('replaces values under staff number, phone, birth date and IBAN headers, also bare digits', async () => {
    const csv = 'Name;Personalnummer;Telefon;Geburtsdatum;Konto;Stunden\nAnna Lehmann;4711;1715551234;12.03.1985;DE00123456781234;1715551234\n';
    const { text } = await run([file('team.csv', csv)]);
    const row = text('team.csv').split('\n')[1]!;
    expect(row).toMatch(/;\[\[id\]\];\[\[phone\]\];\[\[date\]\];\[\[iban\]\];\[\[phone\]\]$/);
    // ordinary numbers elsewhere stay
    const other = await run([file('budget.csv', 'Posten;Betrag\nLizenzen;4711\n')]);
    expect(other.text('budget.csv')).toContain('4711');
  });

  it('replaces numeric Excel cells under a phone header', async () => {
    const str = (r: string, t: string) => `<c r="${r}" t="inlineStr"><is><t>${t}</t></is></c>`;
    const sheet = `${XML_DECL}<worksheet xmlns="${NS.x}"><sheetData><row r="1">${str('A1', 'Name')}${str('B1', 'Mobil')}${str('C1', 'Stunden')}</row><row r="2">${str('A2', 'Anna Lehmann')}<c r="B2"><v>1715551234</v></c><c r="C2"><v>38</v></c></row></sheetData></worksheet>`;
    const xlsx = zipParts({
      '[Content_Types].xml': contentTypes({ 'xl/workbook.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'xl/worksheets/sheet1.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml' }),
      '_rels/.rels': rels([{ id: 'rId1', type: 'officeDocument', target: 'xl/workbook.xml' }]),
      'xl/workbook.xml': `${XML_DECL}<workbook xmlns="${NS.x}" xmlns:r="${NS.r}"><sheets><sheet name="Team" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': rels([{ id: 'rId1', type: 'worksheet', target: 'worksheets/sheet1.xml' }]),
      'xl/worksheets/sheet1.xml': sheet,
    });
    const { out, job } = await run([file('team.xlsx', xlsx)]);
    expect(job.files.get('team.xlsx')?.status).toBe('written');
    const written = fromUtf8(unzipSync(out.get('team.xlsx')!)['xl/worksheets/sheet1.xml']!);
    expect(written).not.toContain('1715551234');
    expect(written).toContain('[phone]');
    expect(written).toContain('<v>38</v>');
  });
});

describe('Turkish dotless i', () => {
  it('replaces a name with ı written in capitals', () => {
    const reg = new Register(testLexicon());
    reg.addName(undefined, 'Kılınç', 'model', 0.95);
    expect(masker(reg).maskText('KILINÇ hat das Risiko gesetzt.')).not.toContain('KILIN');
  });
});

describe('English possessives', () => {
  it('register the base name; the masker keeps the possessive', async () => {
    const model: NerModel = {
      id: 'papadakis',
      detect: async (texts) => texts.map((t) => [...t.matchAll(/Papadakis|Anna Lehmann/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, label: 'person', score: 0.9 }))),
    };
    const text = "Papadakis is out. Papadakis's team takes over. Anna Lehmann's review is done.";
    const { job, text: out } = await run([file('a.txt', text)], {}, model);
    expect([...job.reg.last.keys()].filter((k) => k.includes("'"))).toEqual([]);
    const masked = out('a.txt');
    const m = /^\[\[(\p{Lu}\p{Ll}+)\]\] is out\. \[\[(\p{Lu}\p{Ll}+)\]\]'s team takes over\. \[\[\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+\]\]'s review/u.exec(masked);
    expect(m, masked).not.toBeNull();
    expect(m![1]).toBe(m![2]);
    expect(masked).not.toMatch(/Papadakis|Lehmann/);
  });

  it('make one company of a name and its possessive', async () => {
    const text = "Anthropic ships a model. Anthropic's team, and Anthropic’s board, agree.";
    const { job, text: out } = await run([file('a.txt', text)], {}, namesModel([], ["Anthropic's", 'Anthropic’s', 'Anthropic']));
    expect([...job.reg.orgs.values()].map((o) => o.name)).toEqual(['Anthropic']);
    const masked = out('a.txt');
    const m = /^\[\[(\p{Lu}\p{Ll}+)\]\] ships a model\. \[\[(\p{Lu}\p{Ll}+)\]\]'s team, and \[\[(\p{Lu}\p{Ll}+)\]\]’s board/u.exec(masked);
    expect(m, masked).not.toBeNull();
    expect(new Set(m!.slice(1)).size).toBe(1);
  });
});

describe('month abbreviations in dates', () => {
  it('are not replaced when a person has that first name', async () => {
    const lex = new Lexicon({ ...TEST_LEXICON, firstNames: [...TEST_LEXICON.firstNames, { n: 'Jan', g: 'm' }] });
    const csv = 'Key,Created,Comment\nPHX-1,25/Jan/26 11:09,Jan Lehmann prüft das am 3. Jan 2026\nPHX-2,03-Mar-2026,Mar 5 2026 erledigt\n';
    const { job, text } = await run([file('jira.csv', csv)], {}, namesModel(['Jan Lehmann']), lex);
    expect(job.reg.first.has('jan')).toBe(true);
    const out = text('jira.csv');
    expect(out).toContain('25/Jan/26 11:09');
    expect(out).toContain('3. Jan 2026');
    expect(out).not.toContain('Jan Lehmann');
  });
});

describe('seed', () => {
  const csv = 'Name,Rolle\nAnna Lehmann,PL\nRolf Zimmermann,Architekt\n';
  const people = ['Anna Lehmann', 'Rolf Zimmermann', 'Anna van der Berg', 'Jonas Weber'];
  const subs = async (opts: Partial<JobOptions>) => {
    const job = new MaskJob(testLexicon(), registry(), opts);
    await job.scanFile(file('a.csv', csv));
    await job.classify(namesModel(people));
    return { job, text: job.getMasker().maskText('Anna Lehmann, Rolf Zimmermann') };
  };

  it('is random per job, and taken from the restore file of an earlier job', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) seen.add((await subs({})).text);
    expect(seen.size).toBeGreaterThan(1);
    const first = await subs({});
    const data = first.job.restoreData();
    expect(data.seed).toBe(first.job.seed);
    const again = await subs({ previous: data.entries, previousSeed: data.seed });
    expect(again.text).toBe(first.text);
  });

  it('draws a new stand-in when a real person of the follow-up is called like the old one', async () => {
    const first = (await subs({})).job;
    const data = first.restoreData();
    const was = (o: string) => data.entries.find((e) => e.original === o)!.substitute;
    const twin = `${was('Anna')} ${was('Lehmann')}`;
    const job = new MaskJob(testLexicon(), registry(), { previous: data.entries, previousSeed: data.seed });
    await job.scanFile(file('a.csv', `${csv}${twin},QA\n`));
    await job.classify(namesModel([...people, twin]));
    const out = job.getMasker().maskText(`Anna Lehmann, ${twin}`);
    expect(out).not.toContain(was('Lehmann'));
    // everyone else keeps the earlier stand-in
    expect(job.getMasker().maskText('Rolf Zimmermann')).toBe(first.getMasker().maskText('Rolf Zimmermann'));
  });

  const followUp = async (style: 'realistic' | 'placeholder', csv1: string, csv2: string) => {
    const one = new MaskJob(testLexicon(), registry(), { style, seed: 'one' });
    await one.scanFile(file('a.csv', csv1));
    await one.classify(namesModel(people));
    const two = new MaskJob(testLexicon(), registry(), { style, seed: 'two', previous: one.restoreData().entries });
    await two.scanFile(file('a.csv', csv2));
    await two.classify(namesModel(people));
    return [one.getMasker(), two.getMasker()] as const;
  };

  it('keeps the stand-in of a surname with particles in a follow-up', async () => {
    const csv = 'Name,Rolle\nAnna van der Berg,PL\nRolf Zimmermann,QA\n';
    const [one, two] = await followUp('realistic', csv, csv);
    for (const n of ['Anna van der Berg', 'Rolf Zimmermann']) expect(two.maskText(n)).toBe(one.maskText(n));
  });

  it('keeps placeholders in a follow-up and numbers new people on', async () => {
    const [one, two] = await followUp('placeholder', 'Name,Rolle\nAnna van der Berg,PL\nRolf Zimmermann,QA\n', 'Name,Rolle\nRolf Zimmermann,QA\nJonas Weber,Dev\n');
    expect(two.maskText('Rolf Zimmermann')).toBe(one.maskText('Rolf Zimmermann'));
    const used = new Set(['Anna van der Berg', 'Rolf Zimmermann'].map((n) => one.maskText(n)));
    expect(used.has(two.maskText('Jonas Weber'))).toBe(false);
    expect(two.maskText('Jonas Weber')).toMatch(/^Person_00[3-9]$/);
  });
});

describe('mail addresses', () => {
  it('never give two addresses the same stand-in', async () => {
    const letters = (i: number) => String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26));
    const addrs = Array.from({ length: 300 }, (_, i) => `zz${letters(i)}@gmx.de`);
    const { job } = await run([file('a.txt', addrs.join('\n'))]);
    const m = job.getMasker();
    expect(new Set(addrs.map((a) => m.email(a))).size).toBe(300);
    const firms = Array.from({ length: 120 }, (_, i) => `info@qx${letters(i)}firma.de`);
    const { job: j2 } = await run([file('b.txt', firms.join('\n'))]);
    expect(new Set(firms.map((a) => j2.getMasker().email(a))).size).toBe(120);
  });

  it('find a stand-in for each of more than 9,000 addresses, and keep four digits for a small job', () => {
    const reg = new Register(testLexicon());
    const addrs = Array.from({ length: 9100 }, (_, i) => `zz${i.toString(36)}@gmx.de`);
    for (const a of addrs) reg.addLiteral('email', a, 'a.txt');
    const m = masker(reg);
    expect(new Set(addrs.map((a) => m.email(a))).size).toBe(9100);
    const small = new Register(testLexicon());
    small.addLiteral('email', 'zzq@gmx.de', 'a.txt');
    expect(masker(small).email('zzq@gmx.de')).toMatch(/^person\d{4}@mail\.example$/);
  });
});

describe('company names', () => {
  it('replace a hyphenated company word whole, so the file passes its check', async () => {
    const model = namesModel(['Jens Wolter'], ['Nordwerk-Flux AG', 'Nordwerk-Flux']);
    const { job, text } = await run([file('a.txt', 'Vertrag mit der Nordwerk-Flux AG.\nAnsprechpartner bei Nordwerk-Flux ist Jens Wolter.\n')], {}, model);
    expect(job.files.get('a.txt')!.status).toBe('written');
    expect(text('a.txt')).not.toMatch(/Nordwerk|Flux/);
    expect(text('a.txt')).toMatch(/der \[\[\p{Lu}\p{Ll}+ AG\]\]\.\nAnsprechpartner bei \[\[\p{Lu}\p{Ll}+\]\]/u);
  });

  it('leave a date before the name out of it, in the text and in the file name', async () => {
    const name = '202404-Dienstvertrag Wolkenbank AG.txt';
    const { job } = await run([file(name, 'Siehe 202404-Dienstvertrag Wolkenbank AG.')], {}, namesModel([], ['Wolkenbank AG']));
    expect([...job.reg.orgs.values()].map((o) => o.name)).toEqual(['Wolkenbank AG']);
    expect(job.files.get(name)!.status).toBe('written');
    expect(job.files.get(name)!.outPath).toMatch(/^202404-Dienstvertrag \p{Lu}\p{Ll}+ AG\.txt$/u);
  });

  it('replace whatever the model calls a company, a version (GPT-4o) too, and the file passes', async () => {
    const model: NerModel = {
      id: 'orgs',
      detect: async (texts) => texts.map((t) => [...t.matchAll(/GPT-4o|Wolkenbank/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, label: 'org', score: 0.9 }))),
    };
    const { job, text } = await run([file('a.txt', 'Wolkenbank testet GPT-4o im Projekt. GPT-4o ist schnell, sagt Wolkenbank.')], {}, model);
    expect(job.files.get('a.txt')!.status).toBe('written');
    expect(text('a.txt')).toMatch(/^\[\[\p{Lu}\p{Ll}+\]\] testet \[\[\p{Lu}\p{Ll}+\]\] im Projekt\./u);
  });

  it('replace every word of a company the model found: JFX 3rd-Party Hausbau', async () => {
    const { job, text } = await run([file('a.txt', 'Termin: JFX 3rd-Party Hausbau.')], {}, namesModel([], ['JFX 3rd-Party Hausbau']));
    expect(job.files.get('a.txt')!.status).toBe('written');
    expect(text('a.txt')).toMatch(/^Termin: \[\[\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+\]\]\.$/u);
  });
});

describe('file and folder names', () => {
  it('uses a full name in the document to resolve an ambiguous surname in its filename', async () => {
    const lex = new Lexicon({ ...TEST_LEXICON, dictionary: [...TEST_LEXICON.dictionary, 'wild'] });
    const { job, text } = await run([
      file('NotesWild_16.txt', 'Attendees: Niall Wild. The idea is wild.'),
      file('Wild_Animals.txt', 'Wild animals.'),
    ], {}, namesModel(['Niall Wild']), lex);
    const path = job.files.get('NotesWild_16.txt')!.outPath!;
    expect(path).toBe('Notes' + job.getMasker().lastMap.get('wild') + '_16.txt');
    expect(text(path)).toContain('The idea is wild.');
    expect(text('Wild_Animals.txt')).toBe('Wild animals.');
  });

  it('masks a surname glued into a file name and keeps the separators', async () => {
    const team = file('team.csv', 'Name\nAnna Lehmann\n');
    const { job } = await run([team, file('Protokolle/BerichtLehmann_2026.txt', 'x'), file('AzureDevOps_workitems.txt', 'y')], {}, namesModel(['Anna Lehmann', 'Lehmann']));
    const out = job.files.get('Protokolle/BerichtLehmann_2026.txt')!.outPath!;
    expect(out).toMatch(/^Protokolle\/Bericht\p{Lu}\p{Ll}+_2026\.txt$/u);
    expect(out).not.toContain('Lehmann');
    expect(job.files.get('AzureDevOps_workitems.txt')!.outPath).toBe('AzureDevOps_workitems.txt');
  });

  it('masks a glued name in a file name inside a ZIP the same way as at the top', async () => {
    const zip = zipSync({ 'ProtokollLehmann.txt': utf8('x'), 'Lehmann_Vertrag.txt': utf8('y') });
    const { job, out } = await run([file('team.csv', 'Name\nAnna Lehmann\n'), file('Protokolle/ProtokollLehmann.txt', 'x'), file('akte.zip', zip)], {}, namesModel(['Anna Lehmann', 'Lehmann']));
    const top = job.files.get('Protokolle/ProtokollLehmann.txt')!.outPath!.split('/')[1]!;
    const names = Object.keys(unzipSync(out.get('akte.zip')!));
    expect(names).toContain(top);
    expect(names.join(' ')).not.toContain('Lehmann');
  });

  it('refuses a ZIP whose entry name still holds a glued name', async () => {
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    await job.scanFile(file('team.csv', 'Name\nAnna Lehmann\n'));
    await job.classify(namesModel(['Anna Lehmann']));
    const m = job.getMasker();
    m.fileName = (p: string) => p; // a masker that forgets file names
    expect(await job.writeFile(file('akte.zip', zipSync({ 'ProtokollLehmann.txt': utf8('x') })))).toBeNull();
    expect(job.files.get('akte.zip')!.detail).toContain('Lehmann');
  });

  it('does not split product words that are never masked', async () => {
    const lex = new Lexicon({ ...TEST_LEXICON, firstNames: [...TEST_LEXICON.firstNames, { n: 'Dev', g: 'm' }], neverMask: [...TEST_LEXICON.neverMask, 'Azure DevOps', 'DevOps'] });
    // a model that marks Dev wherever it reads it as a word of its own: the file names must not split it off
    const { job } = await run([file('03 Azure DevOps/AzureDevOps_export.txt', 'Die Pipeline läuft.'), file('DevOpsPlan.txt', 'z')], {}, namesModel(['Dev']), lex);
    expect(job.reg.first.has('dev')).toBe(false);
    expect(job.files.get('03 Azure DevOps/AzureDevOps_export.txt')!.outPath).toBe('03 Azure DevOps/AzureDevOps_export.txt');
    expect(job.files.get('DevOpsPlan.txt')!.outPath).toBe('DevOpsPlan.txt');
  });

  it('replaces an ID written with underscores in the file name too, so the file is not refused', async () => {
    const note = file('Protokolle/Akte_2026-04-07_137.txt', 'Vorgang Akte_2026-04-07_137 ist erledigt.');
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    await job.scanFile(note);
    await job.classify(undefined);
    // as the model registers it when it reads the title as an ID
    job.reg.addLiteral('id', 'Akte_2026-04-07_137', note.path);
    const r = await job.writeFile(note);
    expect(job.files.get(note.path)!.detail).toBeUndefined();
    expect(r!.path).toBe('Protokolle/[id].txt');
    expect(fromUtf8(r!.bytes)).toBe('Vorgang [[id]] ist erledigt.');
  });

  it('checks the output path in the raw sweep', async () => {
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    const team = file('team.csv', 'Name\nAnna Lehmann\n');
    await job.scanFile(team);
    await job.classify(namesModel(['Anna Lehmann']));
    // a path the masker got wrong must not be written
    job.outPath = (p: string) => `Lehmann/${p}`;
    expect(await job.writeFile(team)).toBeNull();
    expect(job.files.get('team.csv')!.detail).toContain('output path');
  });

  it('keeps a file that failed a check, masked, so it can be saved anyway', async () => {
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    const team = file('team.csv', 'Name\nAnna Lehmann\n');
    await job.scanFile(team);
    await job.classify(namesModel(['Anna Lehmann']));
    job.outPath = (p: string) => `Lehmann/${p}`;
    expect(await job.writeFile(team)).toBeNull();
    expect(job.files.get('team.csv')).toMatchObject({ status: 'skipped', reason: 'unsafe', held: true });
    const held = fromUtf8(job.held.get('team.csv')!);
    expect(held).toMatch(/^Name\n\[\[\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+\]\]\n$/u);
    expect(held).not.toContain('Lehmann');
  });

  it('keeps failed files up to a total, and says which one it did not keep', async () => {
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    const files = [file('a.csv', 'Name\nAnna Lehmann\n'), file('b.csv', 'Name\nAnna Lehmann, Max Krause\n'), file('c.csv', 'Name\nAnna Lehmann\n')];
    for (const f of files) await job.scanFile(f);
    await job.classify(namesModel(['Anna Lehmann', 'Max Krause']));
    job.outPath = (p: string) => `Lehmann/${p}`;
    job.holdTotal = 60;
    for (const f of files) expect(await job.writeFile(f)).toBeNull();
    expect([...job.held.keys()]).toEqual(['a.csv', 'c.csv']);
    expect(job.files.get('b.csv')).toMatchObject({ status: 'skipped', reason: 'unsafe', held: false });
    expect(job.files.get('b.csv')!.detail).toContain('not kept');
  });

  it('scans each folder once', async () => {
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    for (let i = 0; i < 50; i++) await job.scanFile(file(`Lehmann/n${i}.txt`, 'x'));
    expect(job.scanner.texts.filter((t) => t.kind === 'file-name' && t.text === 'Lehmann')).toHaveLength(1);
  });

  it('skips system files at top level', async () => {
    const job = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    for (const p of ['.DS_Store', 'a/Thumbs.db', 'a/desktop.ini', '__MACOSX/a/._x.txt', 'a/._notes.txt']) {
      const r = await job.scanFile(file(p, 'x'));
      expect(r.reason, p).toBe('system');
    }
    expect(job.summary().reasons).toEqual({ system: 5 });
  });

  it('leaves system files out of ZIPs and never lets a renamed entry overwrite another', async () => {
    const team = file('team.csv', 'Name\nAnna Lehmann\n');
    // the substitute Lehmann gets with this seed, written in lower case: a later entry that is not renamed
    const probe = new MaskJob(testLexicon(), registry(), { seed: 'test' });
    await probe.scanFile(team);
    await probe.classify(namesModel(['Anna Lehmann', 'Lehmann']));
    const sub = probe.getMasker().maskText('Lehmann').toLowerCase();
    const zip = zipSync({ '.DS_Store': utf8('Lehmann'), '__MACOSX/._a.txt': utf8('x'), 'docs/._a.txt': utf8('x'), 'docs/a.txt': utf8('ok'), 'Lehmann.txt': utf8('1'), [`${sub}.txt`]: utf8('2') });
    const { out } = await run([team, file('pack.zip', zip)], {}, namesModel(['Anna Lehmann', 'Lehmann']));
    const names = Object.keys(unzipSync(out.get('pack.zip')!));
    expect(names.sort()).toEqual([`${sub}.txt`, 'docs/a.txt', `${sub.charAt(0).toUpperCase()}${sub.slice(1)} (2).txt`].sort());
  });
});

it('keeps Jira structure and separates ADF mentions and user history from issue and media IDs', async () => {
  const jira = {
    issues: [{
      key: 'OPS-42',
      fields: { description: { type: 'doc', content: [
        { attrs: { text: '@Anna Müller', id: 'aa' }, type: 'mention' },
        { type: 'media', attrs: { id: 'asset-42' } },
      ] } },
      changelog: { histories: [{ items: [
        { from: 'ab', to: 'cd', field: 'assignee', toString: 'Anna Müller' },
        { field: 'status', from: '10', to: '20', toString: 'Review' },
      ] }] },
      renderedFields: { description: '<p>Review <a class="user-hover" rel="ef" data-account-id="gh">Anna <b>M&uuml;ller</b></a>.</p>' },
    }],
  };
  const { job, text } = await run([file('issues.json', JSON.stringify(jira))], {}, namesModel(['Anna Müller']));
  expect(job.files.get('issues.json')).toMatchObject({ status: 'written' });
  const issue = JSON.parse(text('issues.json')).issues[0];
  expect(issue.key).toBe('OPS-42');
  expect(issue.fields.description.content[0].attrs.id).toBe('[[id]]');
  expect(issue.fields.description.content[1]).toEqual(jira.issues[0]!.fields.description.content[1]);
  expect(issue.changelog.histories[0].items[0]).toMatchObject({ from: '[[id]]', to: '[[id]]' });
  expect(issue.changelog.histories[0].items[1]).toEqual(jira.issues[0]!.changelog.histories[0]!.items[1]);
  expect(issue.renderedFields.description).toContain('<p>Review <a class="user-hover" rel="[id]" data-account-id="[id]">');
  expect(text('issues.json')).not.toMatch(/Anna|Müller|M&uuml;ller/);
});
