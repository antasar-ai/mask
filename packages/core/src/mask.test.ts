import { describe, expect, it } from 'vitest';
import { readsAsInitialsStrictForTest as strict } from './mask.ts';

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

  for (const [text, ini, want] of cases) {
    it(`${want ? 'replaces' : 'keeps'} ${ini} in "${text.trim()}"`, () => {
      const i = text.indexOf(ini);
      expect(strict(text, i, i + ini.length)).toBe(want);
    });
  }
});
