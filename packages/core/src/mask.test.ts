import { describe, expect, it } from 'vitest';
import { Masker } from './mask.ts';
import { readsAsInitialsStrict as strict } from './mask-shapes.ts';
import { Register } from './register.ts';
import { testLexicon } from './testing.ts';

// Initials that are also common abbreviations (PR, ML, CH) are replaced only where they clearly stand for a person.
describe('initials that are also abbreviations', () => {
  const cases: [string, string, boolean][] = [
    ['Protokoll: (KG)', 'KG', true],
    ['ML: prüft das Budget', 'ML', true],
    ['- OT: Angebot einholen (18.05.2026)', 'OT', true],
    ['- [ ] PR: Angebot einholen', 'PR', true],
    ['Budget      gelb    MS\n', 'MS', true],
    ['| Budget | gelb | MS |', 'MS', true],
    ['Teilnehmer: KRAUSS, Sieglinde Blum, DL, Marga Röhrig', 'DL', true],
    ['ZEITLER/SM 3', 'SM', true],
    ['Länder: DE, AT, CH', 'CH', false],
    ['Die PR-Abteilung, das Marketing', 'PR', false],
    ['Wir nutzen ML, KI und Statistik', 'ML', false],
    ['Kosten in CH sind höher', 'CH', false],
  ];
  it('counts a neighbour that is known initials, so a second pass agrees with the first', () => {
    const known = (x: string) => ['WR', 'KR'].includes(x);
    expect(strict('WR/SM', 3, 5, known)).toBe(true);
    expect(strict('KR/SM', 3, 5, known)).toBe(true);
    expect(strict('DE/SM', 3, 5, known)).toBe(false);
  });

  it('reads a labelled list and a double surname as people', () => {
    const known = (x: string) => ['SL', 'VB'].includes(x);
    expect(strict('Teilnehmer: SL, PR', 16, 18, known)).toBe(true);
    expect(strict('Teilnehmer: VB, PR', 16, 18, known)).toBe(true);
    expect(strict('Teilnehmer: ES, Spengler-Friedl', 12, 14)).toBe(true);
    expect(strict('Teilnehmer: ES, [[Spengler-Friedl]]', 12, 14)).toBe(true);
  });

  for (const [text, ini, want] of cases) {
    it(`${want ? 'replaces' : 'keeps'} ${ini} in "${text.trim()}"`, () => {
      const i = text.indexOf(ini);
      expect(strict(text, i, i + ini.length)).toBe(want);
    });
  }
});

describe('made-up initials', () => {
  it('use a third letter once every pair of letters is taken by real initials', () => {
    const reg = new Register(testLexicon());
    const L = 'BDFGHKLMNPRSTVWZ';
    for (const a of L) for (const b of L) reg.addName(`${a}ano`, `${b}ellar`, 'model', 0.95);
    const m = new Masker(reg, { groups: { person: true, org: true, address: true, ids: true, amount: false }, style: 'realistic', customWords: [] }, 'seed');
    const subs = [...m.initialsMap.values()];
    expect(subs.length).toBe(256);
    // every pair of these letters is someone's real initials: a made-up substitute takes three
    const real = (s: string) => s.length === 2 && [...s].every((c) => L.includes(c));
    expect(subs.some(real)).toBe(false);
    expect(subs.some((s) => s.length === 3)).toBe(true);
    expect(new Set(subs).size).toBe(subs.length);
  });

  it('come only from people the model is sure of', () => {
    const reg = new Register(testLexicon());
    reg.addName('Anna', 'Berg', 'model', 0.95);
    reg.addName('Lena', 'Kraus', 'model', 0.6);
    const m = new Masker(reg, { groups: { person: true, org: true, address: true, ids: true, amount: false }, style: 'realistic', customWords: [] }, 'seed');
    expect([...m.initialsMap.keys()]).toEqual(['AB']);
  });
});
