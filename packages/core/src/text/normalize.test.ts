import { describe, expect, it } from 'vitest';
import { foldUmlauts, nameKey, stripDiacritics } from './normalize.ts';

describe('nameKey', () => {
  it('gives the key of the full folding, also on its fast path for plain ASCII and from its cache', () => {
    const slow = (s: string) => stripDiacritics(foldUmlauts(s.trim())).toLowerCase().replace(/\s+/g, ' ');
    const words = ['Max', '  Max   Mueller ', 'MÜLLER', 'Müller', 'Weiß', 'Yılmaz', 'Đorđević', 'Øystein', 'O’Brien', "D'Angelo", 'van\tden  Berg', 'KILINÇ', 'Zoë', 'x', '', ' '];
    for (const w of [...words, ...words]) expect(nameKey(w), JSON.stringify(w)).toBe(slow(w));
  });
});
