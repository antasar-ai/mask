// Checks the curated data lists in packages/core/data and the benchmark pools in tools/fixtures/data.
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CORE = `${ROOT}packages/core/data/`;
const FIX = `${ROOT}tools/fixtures/data/`;

const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const lines = (path: string): string[] => readFileSync(path, 'utf8').split('\n').filter((l) => l.length > 0);
const lc = (s: string): string => s.toLocaleLowerCase('de-DE');

type Given = { n: string; g: 'm' | 'f' | 'u' };
type Surname = { n: string; w: boolean };
type Substitutes = {
  firstNames: { m: string[]; f: string[] };
  surnames: string[];
  orgWords: string[];
  streets: string[];
  codenames: string[];
};
type Company = { name: string; distinctive: string[]; domain: string };

const firstNames = json<Given[]>(`${CORE}first-names.json`);
const surnames = json<Surname[]>(`${CORE}surnames.json`);
const subs = json<Substitutes>(`${CORE}substitutes.json`);
const legalForms = json<{ form: string; countries: string[] }[]>(`${CORE}legal-forms.json`);
const industry = json<string[]>(`${CORE}industry-words.json`);
const neverMask = json<string[]>(`${CORE}never-mask.json`);
const cities = json<string[]>(`${CORE}cities.json`);
const mail = json<{ freemail: string[]; role: string[] }>(`${CORE}mail-domains.json`);
const dictDe = lines(`${CORE}dictionary-de.txt`);
const dictEn = lines(`${CORE}dictionary-en.txt`);
const dict = new Set([...dictDe, ...dictEn]);

const testFirst = json<Given[]>(`${FIX}test-first-names.json`);
const testSur = json<string[]>(`${FIX}test-surnames.json`);
const testCompanies = json<Company[]>(`${FIX}test-companies.json`);
const testStreets = json<string[]>(`${FIX}test-streets.json`);
const testCities = json<{ plz: string; city: string }[]>(`${FIX}test-cities.json`);
const testCodenames = json<string[]>(`${FIX}test-codenames.json`);

// Every character windows-1252 can represent.
const CP1252 = new Set(
  new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i)),
);
const cp1252 = (s: string): boolean => [...s].every((c) => CP1252.has(c));

const dupes = (xs: string[]): string[] => {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(x) ? true : (seen.add(x), false)));
};

// Spot list of famous people, companies and brands that must never be a substitute.
const FAMOUS = [
  'merkel', 'scholz', 'kohl', 'adenauer', 'goethe', 'schiller', 'einstein', 'beethoven', 'mozart', 'wagner', 'bismarck',
  'porsche', 'bosch', 'siemens', 'opel', 'benz', 'daimler', 'miele', 'henkel', 'oetker', 'merck', 'krupp', 'thyssen',
  'liebherr', 'lidl', 'aldi', 'tchibo', 'zeiss', 'leica', 'sennheiser', 'stihl', 'haribo', 'lufthansa', 'rewe', 'edeka',
  'kaufland', 'sixt', 'lindt', 'nestle', 'rolex', 'swarovski', 'adidas', 'puma', 'nivea', 'novartis', 'roche', 'valora',
];

const subPools: Record<string, string[]> = {
  'firstNames.m': subs.firstNames.m,
  'firstNames.f': subs.firstNames.f,
  surnames: subs.surnames,
  orgWords: subs.orgWords,
  streets: subs.streets,
  codenames: subs.codenames,
};
const allSubs = Object.values(subPools).flat();
const allSubsLc = new Set(allSubs.map(lc));

describe('dictionaries', () => {
  for (const [name, words] of [['de', dictDe], ['en', dictEn]] as const) {
    it(`${name}: ~60k lowercase unique words, <= 1.5 MB`, () => {
      expect(words.length).toBeGreaterThanOrEqual(50_000);
      expect(words.length).toBeLessThanOrEqual(70_000);
      expect(statSync(`${CORE}dictionary-${name}.txt`).size).toBeLessThanOrEqual(1.5 * 1024 * 1024);
      expect(words.filter((w) => w !== lc(w) || /\s/.test(w))).toEqual([]);
      expect(dupes(words)).toEqual([]);
    });
  }
  it('de: names that are not words are removed, words that are also names stay', () => {
    const de = new Set(dictDe);
    for (const name of ['müller', 'schmidt', 'meyer', 'becker', 'hoffmann', 'thomas', 'stefan', 'sabine']) {
      expect(de.has(name), name).toBe(false);
    }
    for (const word of ['winter', 'koch', 'fischer', 'klein', 'wolf', 'sommer', 'haus', 'projekt']) {
      expect(de.has(word), word).toBe(true);
    }
  });
  it('en: common words present', () => {
    const en = new Set(dictEn);
    for (const word of ['the', 'project', 'meeting', 'winter', 'will']) expect(en.has(word), word).toBe(true);
  });
});

describe('first-name gazetteer', () => {
  it('schema, size, uniqueness', () => {
    expect(firstNames.length).toBeGreaterThanOrEqual(1800);
    expect(firstNames.filter((x) => typeof x.n !== 'string' || !['m', 'f', 'u'].includes(x.g))).toEqual([]);
    expect(dupes(firstNames.map((x) => x.n))).toEqual([]);
  });
  it('contains spelling variants and Turkish letters', () => {
    const names = new Set(firstNames.map((x) => x.n));
    for (const n of ['Jürgen', 'Juergen', 'Max', 'Ayşe', 'Ömer', 'Mehmet', 'Agnieszka', 'Giuseppe', 'Priya']) {
      expect(names.has(n), n).toBe(true);
    }
  });
});

describe('surname gazetteer', () => {
  it('schema, size, uniqueness', () => {
    expect(surnames.length).toBeGreaterThanOrEqual(3000);
    expect(surnames.filter((x) => typeof x.n !== 'string' || typeof x.w !== 'boolean')).toEqual([]);
    expect(dupes(surnames.map((x) => x.n))).toEqual([]);
  });
  it('marks names that are also common words', () => {
    const w = new Map(surnames.map((x) => [x.n, x.w]));
    for (const n of ['Koch', 'Fischer', 'Wolf', 'Klein', 'Weiß', 'Lange', 'Winter', 'Bauer', 'Kraft']) expect(w.get(n), n).toBe(true);
    for (const n of ['Müller', 'Schmidt', 'Meyer', 'Yılmaz', 'Nowak', 'Papadopoulos']) expect(w.get(n), n).toBe(false);
  });
  it('w:true names are dictionary words, so the gazetteer is what overrides the dictionary', () => {
    const notInDict = surnames.filter((x) => x.w && !dict.has(lc(x.n))).map((x) => x.n);
    expect(notInDict).toEqual([]);
  });
});

describe('substitutes', () => {
  it('pool sizes', () => {
    expect(subs.firstNames.m.length).toBeGreaterThanOrEqual(400);
    expect(subs.firstNames.f.length).toBeGreaterThanOrEqual(400);
    expect(subs.surnames.length).toBeGreaterThanOrEqual(800);
    expect(subs.orgWords.length).toBeGreaterThanOrEqual(500);
    expect(subs.streets.length).toBeGreaterThanOrEqual(300);
    expect(subs.codenames.length).toBeGreaterThanOrEqual(300);
  });
  it('unique across all pools (case-insensitive)', () => {
    expect(dupes(allSubs.map(lc))).toEqual([]);
  });
  it('no entry is a German or English dictionary word', () => {
    expect(allSubs.filter((w) => dict.has(lc(w)))).toEqual([]);
  });
  it('windows-1252 encodable, at least 3 letters', () => {
    expect(allSubs.filter((w) => !cp1252(w))).toEqual([]);
    expect(allSubs.filter((w) => (w.match(/\p{L}/gu) ?? []).length < 3)).toEqual([]);
  });
  it('not a never-mask term, industry word, legal form, city or famous name', () => {
    const blocked = new Set(
      [...neverMask, ...industry, ...legalForms.map((l) => l.form), ...cities, ...FAMOUS].map(lc),
    );
    expect(allSubs.filter((w) => blocked.has(lc(w)))).toEqual([]);
  });
  it('first names keep their gender in the gazetteer; surnames are not given names', () => {
    const g = new Map(firstNames.map((x) => [x.n, x.g]));
    expect(subs.firstNames.m.filter((n) => g.get(n) !== 'm')).toEqual([]);
    expect(subs.firstNames.f.filter((n) => g.get(n) !== 'f')).toEqual([]);
    const given = new Set(firstNames.map((x) => lc(x.n)));
    expect(subs.surnames.filter((n) => given.has(lc(n)))).toEqual([]);
  });
  it('invented words are not known names', () => {
    const names = new Set([...firstNames.map((x) => lc(x.n)), ...surnames.map((x) => lc(x.n))]);
    expect([...subs.orgWords, ...subs.codenames].filter((w) => names.has(lc(w)))).toEqual([]);
  });
  it('streets carry a street suffix and no number', () => {
    expect(subs.streets.filter((s) => !/(weg|straße|allee|gasse|ring|pfad|steig|winkel|grund|hang)$/.test(s) || /\d/.test(s))).toEqual([]);
  });
});

describe('reference lists', () => {
  it('legal forms: longest first, unique, with country hints', () => {
    const forms = legalForms.map((l) => l.form);
    expect(dupes(forms)).toEqual([]);
    for (let i = 1; i < forms.length; i++) expect(forms[i - 1]!.length).toBeGreaterThanOrEqual(forms[i]!.length);
    for (const f of ['GmbH & Co. KG', 'UG (haftungsbeschränkt)', 'GmbH', 'AG', 'e.V.', 'Ltd.', 'LLC', 'S.p.A.', 'B.V.', 'Sp. z o.o.', 'GesmbH']) {
      expect(forms, f).toContain(f);
    }
    expect(forms).not.toContain('Holding');
    expect(legalForms.filter((l) => l.countries.length === 0)).toEqual([]);
  });
  it('industry words', () => {
    expect(industry.length).toBeGreaterThanOrEqual(180);
    expect(dupes(industry)).toEqual([]);
    for (const w of ['Logistik', 'Software', 'Beratung', 'Holding', 'Stadtwerke', 'Maschinenbau']) expect(industry).toContain(w);
  });
  it('never-mask', () => {
    expect(neverMask.length).toBeGreaterThanOrEqual(500);
    expect(dupes(neverMask)).toEqual([]);
    for (const w of ['SAP', 'S/4HANA', 'Jira', 'Power BI', 'Steering Committee', 'Lenkungskreis', 'DSGVO', 'Go-Live']) {
      expect(neverMask, w).toContain(w);
    }
    for (const customer of ['Volkswagen', 'BMW', 'Deutsche Bank', 'Commerzbank', 'Aldi', 'Lidl', 'Siemens']) {
      expect(neverMask, customer).not.toContain(customer);
    }
  });
  it('cities', () => {
    expect(cities.length).toBeGreaterThanOrEqual(2000);
    expect(dupes(cities)).toEqual([]);
    for (const c of ['München', 'Muenchen', 'Munich', 'Wien', 'Zürich', 'Bayern', 'Tirol', 'Aargau', 'Paris', 'Warschau']) {
      expect(cities, c).toContain(c);
    }
  });
  it('mail domains', () => {
    expect(dupes(mail.freemail)).toEqual([]);
    expect(dupes(mail.role)).toEqual([]);
    for (const d of ['gmail.com', 'web.de', 'gmx.de', 't-online.de', 'bluewin.ch', 'a1.net']) expect(mail.freemail).toContain(d);
    for (const r of ['info', 'noreply', 'kontakt', 'datenschutz']) expect(mail.role).toContain(r);
  });
});

describe('benchmark pools', () => {
  const given = new Set(firstNames.map((x) => x.n));
  const surnameW = new Map(surnames.map((x) => [x.n, x.w]));

  it('test first names: ~600, half in the gazetteer, none a substitute', () => {
    expect(testFirst.length).toBeGreaterThanOrEqual(550);
    expect(dupes(testFirst.map((x) => x.n))).toEqual([]);
    expect(testFirst.filter((x) => !['m', 'f', 'u'].includes(x.g))).toEqual([]);
    const inGaz = testFirst.filter((x) => given.has(x.n)).length;
    expect(inGaz / testFirst.length).toBeGreaterThan(0.4);
    expect(inGaz / testFirst.length).toBeLessThan(0.6);
    expect(testFirst.filter((x) => allSubsLc.has(lc(x.n)))).toEqual([]);
  });
  it('test surnames: ~1000, half unknown to the gazetteer, ~10% word-like, none a substitute', () => {
    expect(testSur.length).toBeGreaterThanOrEqual(900);
    expect(dupes(testSur)).toEqual([]);
    expect(testSur.filter((n) => allSubsLc.has(lc(n)))).toEqual([]);
    const unknown = testSur.filter((n) => !surnameW.has(n)).length;
    expect(unknown / testSur.length).toBeGreaterThanOrEqual(0.5);
    const wordLike = testSur.filter((n) => surnameW.get(n) === true);
    expect(wordLike.length / testSur.length).toBeGreaterThanOrEqual(0.08);
    expect(wordLike.length / testSur.length).toBeLessThanOrEqual(0.12);
    // Apart from the deliberate word-like cases, no test surname is a common word.
    expect(testSur.filter((n) => surnameW.get(n) !== true && dict.has(lc(n)))).toEqual([]);
    expect(testSur.some((n) => n.includes('-'))).toBe(true);
    expect(testSur.some((n) => /^(von|van|de) /.test(n))).toBe(true);
  });
  it('test companies: distinctive words are not substitute org words', () => {
    expect(testCompanies.length).toBeGreaterThanOrEqual(280);
    expect(dupes(testCompanies.map((c) => c.name))).toEqual([]);
    for (const c of testCompanies) {
      expect(c.distinctive.length).toBeGreaterThan(0);
      for (const d of c.distinctive) expect(c.name).toContain(d);
      expect(c.domain).toMatch(/^[a-z0-9-]+(\.[a-z]+)+$/);
    }
    const org = new Set(subs.orgWords.map(lc));
    expect(testCompanies.flatMap((c) => c.distinctive).filter((d) => org.has(lc(d)) || allSubsLc.has(lc(d)))).toEqual([]);
  });
  it('test streets: not substitute streets', () => {
    expect(testStreets.length).toBeGreaterThanOrEqual(280);
    expect(dupes(testStreets)).toEqual([]);
    expect(testStreets.filter((s) => allSubsLc.has(lc(s)))).toEqual([]);
  });
  it('test cities: real PLZ, city kept by the tool', () => {
    expect(testCities.length).toBeGreaterThanOrEqual(140);
    const cs = new Set(cities);
    expect(testCities.filter((c) => !cs.has(c.city))).toEqual([]);
    expect(testCities.filter((c) => !/^\d{4,5}$/.test(c.plz))).toEqual([]);
  });
  it('test codenames: not substitute codenames', () => {
    expect(testCodenames.length).toBeGreaterThanOrEqual(90);
    expect(dupes(testCodenames)).toEqual([]);
    expect(testCodenames.filter((c) => allSubsLc.has(lc(c)))).toEqual([]);
  });
});
