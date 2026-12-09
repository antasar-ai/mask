import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { utf8 } from './formats/encoding.ts';
import { Register } from './register.ts';
import { leakMatcher, markupText, protectorFor, rawSweep as sweepWith } from './sweep.ts';
import type { MaskGroup } from './types.ts';

const rawSweep = (bytes: Uint8Array, reg: Register, g: Record<MaskGroup, boolean>) => sweepWith(bytes, { leaks: leakMatcher(reg, g), protector: protectorFor(reg) });
import { testLexicon } from './testing.ts';

const groups = { person: true, org: true, address: true, ids: true, amount: false };

function register(...lasts: string[]): Register {
  const reg = new Register(testLexicon());
  for (const l of lasts) reg.addName(undefined, l, 'field', 0.95);
  return reg;
}

describe('raw sweep', () => {
  it('ignores font names and markup names, and finds names in text and attribute values', () => {
    const theme = '<?xml version="1.0"?><a:theme name="Office"><a:font script="Cans" typeface="Shruti"/><a:latin typeface="Latha" panose="020B"/></a:theme>';
    const types = '<?xml version="1.0"?><Types><Override PartName="/word/document.xml" ContentType="x"/></Types>';
    const core = '<?xml version="1.0"?><cp:coreProperties><dc:creator>Override Shruti</dc:creator></cp:coreProperties>';
    const fonts = '<?xml version="1.0"?><w:fonts><w:font w:name="Latha"><w:altName w:val="Latha"/></w:font></w:fonts>';
    const zip = (parts: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, utf8(v)])));
    const reg = register('Shruti', 'Latha', 'Override');
    expect(rawSweep(zip({ 'word/theme/theme1.xml': theme, '[Content_Types].xml': types, 'word/fontTable.xml': fonts }), reg, groups)).toEqual([]);
    const leaks = rawSweep(zip({ 'docProps/core.xml': core }), reg, groups).map((l) => l.text).sort();
    expect(leaks).toEqual(['Override', 'Shruti']);
  });

  it('ignores package structure but not external links', () => {
    const types = '<?xml version="1.0"?><Types><Override PartName="/word/footer1.xml" ContentType="application/vnd.footer+xml"/></Types>';
    const rels = '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="http://x/footer" Target="footer1.xml"/><Relationship Id="rId2" Target="mailto:anna@footer.de" TargetMode="External"/></Relationships>';
    const zip = zipSync({ '[Content_Types].xml': utf8(types), 'word/_rels/document.xml.rels': utf8(rels) });
    expect(rawSweep(zip, register('Footer'), groups).map((l) => l.part)).toEqual(['/word/_rels/document.xml.rels']);
  });

  it('does not inflate media entries, so a broken picture does not hide a leak', () => {
    const z = zipSync({ 'word/media/image1.png': new Uint8Array(300).fill(7), 'word/document.xml': utf8('<w:t>Lehmann</w:t>') }, { level: 6 });
    // give the picture an unknown compression method in both headers
    z[8] = 99;
    const cd = z.findIndex((_, i) => z[i] === 0x50 && z[i + 1] === 0x4b && z[i + 2] === 1 && z[i + 3] === 2);
    z[cd + 10] = 99;
    expect(rawSweep(z, register('Lehmann'), groups).map((l) => l.text)).toEqual(['Lehmann']);
  });

  it('follows decisions: a kept pair is not searched, a masker builds its matcher once', async () => {
    const reg = new Register(testLexicon());
    reg.addName('Anna', 'Lehmann', 'field', 0.95);
    const pair = utf8('<p>Anna Lehmann</p>');
    expect(rawSweep(pair, reg, groups).map((l) => l.text)).toContain('Anna Lehmann');
    reg.first.get('anna')!.decision = 'keep';
    reg.last.get('lehmann')!.decision = 'keep';
    expect(rawSweep(pair, reg, groups)).toEqual([]);
    const { Masker } = await import('./mask.ts');
    const m = new Masker(reg, { groups, style: 'realistic', keepFirstNames: false, customWords: [] }, 's');
    expect(m.sweep.leaks).toBe(m.sweep.leaks);
  });

  it('ignores timestamps, Word 2003 XML fonts and style names, also in escaped markup', () => {
    const reg = register('Footer', 'Light');
    // a company "2010" cannot arise any more (a company word needs letters); the timestamp check stays
    expect(reg.addOrg('Media 2010 Partners', ['2010'], undefined, 'field', 0.95)).toBeUndefined();
    const core = '<?xml version="1.0"?><cp:coreProperties><dcterms:created xsi:type="dcterms:W3CDTF">2010-03-09T21:38:35Z</dcterms:created></cp:coreProperties>';
    expect(rawSweep(zipSync({ 'docProps/core.xml': utf8(core) }), reg, groups)).toEqual([]);
    const word2003 =
      '<?xml version="1.0"?><w:wordDocument><w:fonts><w:font w:name="Calibri Light"/></w:fonts><w:styles><w:style w:styleId="Footer"><w:name w:val="footer"/><w:link w:val="FooterChar"/></w:style>' +
      '<w:lsdException w:name="footer"/></w:styles><w:body><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri Light" w:h-ansi="Calibri Light" w:fareast="Calibri Light"/><wx:font wx:val="Calibri Light"/></w:rPr>' +
      '<v:shape equationxml="&lt;w:rFonts w:ascii=&quot;Calibri Light&quot; w:h-ansi=&quot;Calibri Light&quot;/&gt;"/><w:t>Seite 2010, Frau Light im footer</w:t></w:r></w:p></w:body></w:wordDocument>';
    expect(rawSweep(utf8(word2003), reg, groups).map((l) => l.text)).toEqual(['Light', 'Footer']);
    // a theme's font list names writing systems (Hans, Thai) that are also names
    const theme = '<?xml version="1.0"?><a:theme><a:majorFont><a:font script="Hans" typeface="DengXian Light"/><a:font script="Thai" typeface="Tahoma"/></a:majorFont></a:theme>';
    expect(rawSweep(zipSync({ 'ppt/theme/theme1.xml': utf8(theme) }), register('Hans', 'Thai'), groups)).toEqual([]);
  });

  it('ignores address types in a mail, names the line of a hit in a flat file', async () => {
    const { writeCfb } = await import('./formats/msg/cfb-write.ts');
    const u16 = (s: string) => new Uint8Array(new Uint16Array(Array.from(s, (c) => c.charCodeAt(0))).buffer);
    const msg = writeCfb([
      { path: '__recip_version1.0_#00000000/__substg1.0_3002001F', type: 'stream', content: u16('SMTP') },
      { path: '__substg1.0_0064001F', type: 'stream', content: u16('SMTP') },
      { path: '__substg1.0_0037001F', type: 'stream', content: u16('SMTP Gateway') },
    ]);
    expect(rawSweep(msg, register('Smtp'), groups).map((l) => l.part)).toEqual(['/Root Entry/__substg1.0_0037001F']);
    const html = '<html>\n<body>\n<p>Hallo</p>\n<!-- von Lehmann -->\n</body>\n</html>';
    expect(rawSweep(utf8(html), register('Lehmann'), groups)).toEqual([{ part: 'line 4', text: 'Lehmann' }]);
  });

  it('keeps escaped angle brackets in text as text', () => {
    expect(markupText('<w:t>&lt;Mueller&gt;</w:t>')).toContain('Mueller');
    expect(markupText('<p style="font-family:&quot;Latha&quot;;color:red">Hallo</p>')).not.toContain('Latha');
  });
});
