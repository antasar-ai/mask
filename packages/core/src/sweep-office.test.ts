import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { utf8 } from './formats/encoding.ts';
import { Register } from './register.ts';
import { leakMatcher, rawSweep } from './sweep.ts';
import { Matcher } from './text/matcher.ts';
import { testLexicon } from './testing.ts';

// Office parts that hold text in a form the plain search misses: escaped links, vector pictures.
const groups = { person: true, org: true, address: true, ids: true, amount: false };
const sweep = (bytes: Uint8Array, ...lasts: string[]) => {
  const reg = new Register(testLexicon());
  for (const l of lasts) reg.addName(undefined, l, 'model', 0.95);
  return rawSweep(bytes, { leaks: leakMatcher(reg, groups), protector: new Matcher([]) }).map((l) => `${l.text} in ${l.part}`);
};
const utf16 = (s: string) => new Uint8Array([...s].flatMap((c) => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8]));

describe('raw sweep of Office parts', () => {
  it('finds a name in a percent-escaped link', () => {
    const rels = '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="file:///C:/Users/Anna%20M%C3%BCller/x.docx" TargetMode="External"/></Relationships>';
    expect(sweep(zipSync({ 'word/_rels/document.xml.rels': utf8(rels) }), 'Müller')).toEqual(['Müller in /word/_rels/document.xml.rels']);
  });

  it('finds a name in the text records of EMF and WMF pictures', () => {
    const emf = new Uint8Array([1, 0, 0, 0, ...utf16('Bericht Müller'), 0, 0]);
    const wmf = new Uint8Array([0xd7, 0xcd, 0xc6, 0x9a, 0x20, 0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72]);
    expect(sweep(zipSync({ 'word/media/image1.emf': emf, 'word/media/image2.wmf': wmf, 'word/media/image3.png': utf16('Müller') }), 'Müller')).toEqual([
      'Müller in /word/media/image1.emf',
      'Müller in /word/media/image2.wmf',
    ]);
  });
});
