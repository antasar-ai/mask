import { describe, expect, it } from 'vitest';
import { amountEdits, asciiName, isReplyPrefix, readsAsInitials, readsAsInitialsStrict, streetBase, streetVariants, withGenitive } from './mask-shapes.ts';

/** Where `word` stands in `text` (its first or n-th occurrence). */
const at = (text: string, word: string, n = 0): [string, number, number] => {
  let i = -1;
  for (let k = 0; k <= n; k++) i = text.indexOf(word, i + 1);
  if (i < 0) throw new Error(`${word} not in ${text}`);
  return [text, i, i + word.length];
};

describe('reply prefixes', () => {
  it.each([
    ['AW: Statusbericht', 'AW', true],
    ['AW_ WG_ Statusbericht', 'WG', true],
    ['RE:Statusbericht', 'RE', true],
    ['2 AW: WG: Termin', 'WG', true],
    ['Statusbericht AW: Termin', 'AW', false],
    ['AW Statusbericht', 'AW', true],
    ['ML: Statusbericht', 'ML', false],
  ])('in a subject: %s (%s)', (text, word, want) => {
    expect(isReplyPrefix(...at(text, word), true)).toBe(want);
  });

  it.each([
    ['Betreff: AW: Termin', 'AW', true],
    ['> Subject: RE: WG: Termin', 'WG', true],
    ['RE: Wir brauchen das Angebot', 'RE', false],
    ['Betreff: AW Termin', 'AW', false],
    ['Notiz zu Betreff: AW: x', 'AW', false],
  ])('in a mail body: %s (%s)', (text, word, want) => {
    expect(isReplyPrefix(...at(text, word), false)).toBe(want);
  });
});

describe('initials standing alone', () => {
  it.each([
    ['(KG)', 'KG', true],
    ['Teilnehmer: KG, SM', 'KG', true],
    ['KG', 'KG', true],
    ['offen\tKG', 'KG', true],
    ['wie  KG  sagt', 'KG', true],
    ['Info an KG.', 'KG', false],
    ['die KG hat', 'KG', false],
    ['KG hat', 'KG', true], // at the start, like a line start
    ['x KG hat', 'KG', false],
  ])('loose: %j (%s)', (text, word, want) => {
    expect(readsAsInitials(...at(text, word))).toBe(want);
  });

  it.each([
    ['in brackets', 'Abstimmung mit (ML) folgt', 'ML', true],
    ['the whole text', ' ML ', 'ML', true],
    ['speaker at a line start', 'Notizen\nML: Angebot einholen', 'ML', true],
    ['speaker after a bullet', '- [x] ML: Angebot', 'ML', true],
    ['a list of people', 'Teilnehmer: KRAUSS, Sieglinde Blum, DL, Marga Röhrig', 'DL', true],
    ['a slash list', 'ZEITLER/SM', 'SM', true],
    ['a list of codes only', 'Länder: DE, AT, CH', 'AT', false],
    ['a Markdown cell', '| Name | ML |', 'ML', true],
    ['a plain-text column', 'Owner    ML\nNext', 'ML', true],
    ['a plain-text column, tab before', 'Owner\tML', 'ML', true],
    ['running text', 'Das ML-Modell und ML sind gemeint', 'ML', false],
    ['wide space before but text after', 'Owner    ML folgt', 'ML', false],
    ['a speaker not at a line start', 'Notiz ML: Angebot', 'ML', false],
  ])('strict: %s', (_what, text, word, want) => {
    expect(readsAsInitialsStrict(...at(text, word))).toBe(want);
  });

  it('counts a neighbour the job knows as a person, and a stand-in in [[ ]] marks', () => {
    const text = 'Runde: SM, XQ-7';
    expect(readsAsInitialsStrict(...at(text, 'SM'))).toBe(false);
    expect(readsAsInitialsStrict(...at(text, 'SM'), (s) => s === 'XQ-7')).toBe(true);
    expect(readsAsInitialsStrict(...at('Teilnehmer: SL, [[Lea Hoffmann]]', 'SL'))).toBe(true);
  });
});

describe('streets, names and genitives', () => {
  it('adds the genitive s where a name takes one', () => {
    expect(withGenitive(['Anna', 'Hans', 'Fritz', 'Grass', 'Max'])).toEqual(['Anna', 'Hans', 'Fritz', 'Grass', 'Max', 'Annas']);
  });

  it('spells a street every way people write it', () => {
    expect(streetBase(' Hauptstr. ')).toBe('Hauptstr.');
    expect(streetBase('Hauptstr.')).toBe('Hauptstraße');
    expect(streetBase('Am Markt')).toBe('Am Markt');
    expect(streetVariants('Müllerstraße')).toEqual(expect.arrayContaining(['Müllerstraße', 'Müllerstr.', 'Müllerstrasse', 'Muellerstrasse']));
    expect(streetVariants('Am Markt')).not.toContain('Am Mstr.');
    expect(streetVariants('Am Markt').some((v) => v.endsWith('strasse'))).toBe(false);
  });

  it('writes a name in plain ASCII letters, digits and hyphens', () => {
    expect(asciiName('Jürgen Weiß-Öztürk')).toBe('JuergenWeiss-Oeztuerk');
    expect(asciiName("O'Brien 2.")).toBe('OBrien2');
  });
});

describe('amounts', () => {
  const masked = (text: string) => {
    let out = text;
    for (const e of [...amountEdits(text)].reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    return out;
  };

  it.each([
    ['2.450.000 €', '2.500.000 €'],
    ['318.400 EUR', '320.000 EUR'],
    ['€ 1.187.400,00', '€ 1.200.000,00'],
    ['USD 4711', 'USD 4700'],
    ['12\u202f345,5 Euro', '12\u202f000,0 Euro'],
    ['12\u00a0345 €', '12\u00a0000 €'],
    ['12 345 €', '12 000 €'],
    ['Kosten: 98.765 T€.', 'Kosten: 99.000 T€.'],
  ])('rounds %s to two significant digits', (text, want) => {
    expect(masked(text)).toBe(want);
  });

  it.each([
    ['without a currency', '2.450.000 Stück'],
    ['under 1,000', '999 €'],
    ['already round', '2.500.000 €'],
    ['inside a word', 'Art4711€x'],
    ['a version number', 'v1.234.567 €'],
  ])('leaves an amount %s', (_what, text) => {
    expect(amountEdits(text)).toEqual([]);
  });

  it('replaces only the number, not the currency', () => {
    expect(amountEdits('Summe 318.400 EUR')).toEqual([{ start: 6, end: 13, text: '320.000' }]);
  });
});
