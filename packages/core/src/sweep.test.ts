import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { utf8 } from './formats/encoding.ts';
import { Register } from './register.ts';
import { markupText, rawSweep } from './sweep.ts';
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

  it('keeps escaped angle brackets in text as text', () => {
    expect(markupText('<w:t>&lt;Mueller&gt;</w:t>')).toContain('Mueller');
    expect(markupText('<p style="font-family:&quot;Latha&quot;;color:red">Hallo</p>')).not.toContain('Latha');
  });
});
