import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { utf8 } from './formats/encoding.ts';
import { Register } from './register.ts';
import { leakMatcher, markupText, rawSweep as sweepWith } from './sweep.ts';
import { Matcher } from './text/matcher.ts';
import type { MaskGroup } from './types.ts';

const protector = (reg: Register) => new Matcher(reg.lex.neverPhrases.map((t) => ({ text: t, caseSensitive: false, value: t })));
const rawSweep = (bytes: Uint8Array, reg: Register, g: Record<MaskGroup, boolean>) => sweepWith(bytes, { leaks: leakMatcher(reg, g), protector: protector(reg) });
import { testLexicon } from './testing.ts';

const groups = { person: true, org: true, address: true, ids: true, amount: false };

function register(...lasts: string[]): Register {
  const reg = new Register(testLexicon());
  for (const l of lasts) reg.addName(undefined, l, 'model', 0.95);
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
    reg.addName('Anna', 'Lehmann', 'model', 0.95);
    const pair = utf8('<p>Anna Lehmann</p>');
    expect(rawSweep(pair, reg, groups).map((l) => l.text)).toContain('Anna Lehmann');
    reg.first.get('anna')!.decision = 'keep';
    reg.last.get('lehmann')!.decision = 'keep';
    expect(rawSweep(pair, reg, groups)).toEqual([]);
    const { Masker } = await import('./mask.ts');
    const m = new Masker(reg, { groups, style: 'realistic', customWords: [] }, 's');
    expect(m.sweep.leaks).toBe(m.sweep.leaks);
  });

  it('ignores timestamps, Word 2003 XML fonts and style names, also in escaped markup', () => {
    const reg = register('Footer', 'Light');
    // a company "2010" cannot arise any more (a company word needs letters); the timestamp check stays
    expect(reg.addOrg('Media 2010 Partners', ['2010'], undefined, 'model', 0.95)).toBeUndefined();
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

  it('searches file names in a plain ZIP, glued too, but not the part names of a document package', () => {
    const reg = register('Lehmann', 'Footer');
    const plain = zipSync({ 'Akte/ProtokollLehmann_2026.txt': utf8('x') });
    expect(rawSweep(plain, reg, groups)).toEqual([{ part: '/Akte/ProtokollLehmann_2026.txt', text: 'Lehmann' }]);
    const docx = zipSync({ '[Content_Types].xml': utf8('<Types/>'), 'word/Footer.xml': utf8('<w:ftr/>') });
    expect(rawSweep(docx, reg, groups)).toEqual([]);
  });

  it('searches what only the masker knows it replaces', () => {
    const reg = register();
    const hits = sweepWith(utf8('Projekt Nordstern, Leopoldstr. 12'), { leaks: leakMatcher(reg, groups, ['Nordstern', 'Leopoldstr.']), protector: protector(reg) });
    expect(hits.map((l) => l.text)).toEqual(['Nordstern', 'Leopoldstr.']);
  });

  it('reports a part it cannot open instead of passing it', () => {
    const z = zipSync({ 'inner.zip': zipSync({ 'a.txt': utf8('x') }) }, { level: 0 });
    // break the inner archive's end record (the first one; the outer archive's comes last)
    const inner = z.findIndex((_, i) => z[i] === 0x50 && z[i + 1] === 0x4b && z[i + 2] === 5 && z[i + 3] === 6);
    z.fill(0, inner, inner + 4);
    expect(rawSweep(z, register('Lehmann'), groups).filter((l) => l.unchecked).map((l) => l.part)).toEqual(['/inner.zip']);
  });

  it('searches the plain parts of a PDF, not its streams and names', () => {
    const pdf = '%PDF-1.7\n1 0 obj << /Author (Anna Lehmann) /Type /Catalog >> endobj\n2 0 obj << /Length 9 >> stream\nLehmann\nendstream endobj\n3 0 obj << /BaseFont /Footer >> endobj';
    expect(rawSweep(utf8(pdf), register('Lehmann', 'Footer'), groups).map((l) => l.text)).toEqual(['Lehmann']);
  });

  it('reads a quoted-printable mail body as its text: a soft line break splits no word', () => {
    const mail = (body: string) => utf8(`Subject: x\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${body}\r\n`);
    expect(rawSweep(mail('verschiebt sich um zwei Wo=\r\nchen.'), register('Chen'), groups)).toEqual([]);
    expect(rawSweep(mail('Gru=C3=9F, Herr M=C3=BCl=\r\nler'), register('Müller'), groups).map((l) => l.text)).toEqual(['Müller']);
  });

  it('reads the compressed RTF body of an Outlook mail', async () => {
    const CFB = await import('cfb');
    const { compressRtf } = await import('./formats/msg/lzfu.ts');
    const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}{\shp{\*\shpinst{\sp{\sn wzDescription}{\sv Herr M\'fcller}}}}Hallo\par}`;
    const cfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(cfb, '__substg1.0_10090102', compressRtf(Uint8Array.from(rtf, (c) => c.charCodeAt(0))));
    const msg = Uint8Array.from(CFB.write(cfb, { type: 'array' }) as ArrayLike<number>);
    expect(rawSweep(msg, register('Müller'), groups).map((l) => l.text)).toEqual(['Müller']);
  });

  it('keeps escaped angle brackets in text as text', () => {
    expect(markupText('<w:t>&lt;Mueller&gt;</w:t>')).toContain('Mueller');
    expect(markupText('<p style="font-family:&quot;Latha&quot;;color:red">Hallo</p>')).not.toContain('Latha');
  });
});

describe('raw sweep: what it searches', () => {
  const none = { person: false, org: false, address: false, ids: false, amount: false };

  it('searches people and companies only when they are masked, and skips short and ordinary words', () => {
    const reg = register('Lehmann', 'Ott');
    reg.addOrg('Helix Logistik GmbH', ['Helix'], 'GmbH', 'model', 0.95);
    reg.addOrg('Abc Daten AG', ['Abc'], 'AG', 'model', 0.95);
    const text = utf8('Lehmann, Ott, Helix, Abc');
    expect(rawSweep(text, reg, groups).map((l) => l.text)).toEqual(['Lehmann', 'Helix']);
    expect(rawSweep(text, reg, { ...none, person: true }).map((l) => l.text)).toEqual(['Lehmann']);
    expect(rawSweep(text, reg, { ...none, org: true }).map((l) => l.text)).toEqual(['Helix']);
  });

  it('finds an ID alone, not inside a longer number', () => {
    const reg = register();
    reg.addLiteral('id', 'AB-471100', 'x');
    expect(rawSweep(utf8('Akte AB-471100 und AB-4711009'), reg, groups).map((l) => l.text)).toEqual(['AB-471100']);
  });

  it('opens a ZIP attached to an Outlook file, and reports RTF it cannot open', async () => {
    const { writeCfb } = await import('./formats/msg/cfb-write.ts');
    const zip = zipSync({ 'a.txt': utf8('von Lehmann') });
    const msg = writeCfb([
      { path: '__attach_version1.0_#00000000/__substg1.0_37010102', type: 'stream', content: zip },
      { path: '__substg1.0_10090102', type: 'stream', content: new Uint8Array(20).fill(1) },
    ]);
    const hits = rawSweep(msg, register('Lehmann'), groups);
    expect(hits.filter((l) => !l.unchecked).map((l) => l.part)).toEqual(['/Root Entry/__attach_version1.0_#00000000/__substg1.0_37010102/a.txt']);
    expect(hits.filter((l) => l.unchecked).map((l) => l.part)).toEqual(['/Root Entry/__substg1.0_10090102']);
  });

  it('opens an Outlook item attached to an Outlook item, and the ZIP inside it', async () => {
    const { writeCfb } = await import('./formats/msg/cfb-write.ts');
    // deflated in the ZIP: the name is in no stream as plain text
    const inner = writeCfb([{ path: '__attach_version1.0_#00000000/__substg1.0_37010102', type: 'stream', content: zipSync({ 'a.txt': utf8('von Lehmann') }) }]);
    const outer = writeCfb([{ path: '__attach_version1.0_#00000000/__substg1.0_3701000D/__properties_version1.0', type: 'stream', content: inner }]);
    expect(rawSweep(outer, register('Lehmann'), groups).map((l) => l.text)).toEqual(['Lehmann']);
  });

  it('reports a file nested too deeply, and stops after twenty leaks', () => {
    let z: Uint8Array = utf8('Lehmann');
    for (let k = 0; k < 8; k++) z = zipSync({ [`z${k}.zip`]: z });
    expect(rawSweep(z, register('Lehmann'), groups).filter((l) => l.unchecked).map((l) => l.unchecked)).toEqual(['nested too deeply']);
    expect(rawSweep(utf8('Lehmann\n'.repeat(40)), register('Lehmann'), groups)).toHaveLength(21);
  });
});

describe('raw sweep of a mail', () => {
  const mail = (head: string, body: string) =>
    utf8(`Subject: x\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\n${head}Content-Transfer-Encoding: base64\r\n\r\n${body}\r\n--b--\r\n`);

  it('searches a base64 part as what it holds, not its base64 that happens to spell a name', () => {
    // "/DHBw220c/" stood in the base64 of a PDF: no DHBW in the PDF
    const noise = 'AAAA/DHBw220c/AAAA';
    expect(rawSweep(mail('Content-Type: application/pdf; name="a.pdf"\r\n', noise), register('Dhbw'), groups)).toEqual([]);
    const text = Buffer.from('Gruss, Anna Lehmann\n').toString('base64');
    expect(rawSweep(mail('Content-Type: text/plain; name="Notiz.txt"\r\n', text), register('Lehmann'), groups)).toEqual([{ part: '/Notiz.txt', text: 'Lehmann' }]);
    expect(rawSweep(mail('Content-Type: text/plain\r\n', text), register('Lehmann'), groups)).toEqual([{ part: '/body at line 8', text: 'Lehmann' }]);
  });

  it('never decodes pictures, sound, video and fonts', () => {
    const lehmann = Buffer.from('Lehmann').toString('base64');
    expect(rawSweep(mail('Content-Type: image/png\r\n', lehmann), register('Lehmann'), groups)).toEqual([]);
  });

  it('still searches the headers around a base64 part', () => {
    const hits = rawSweep(mail('Content-Type: text/plain; name="Lehmann.txt"\r\n', Buffer.from('x').toString('base64')), register('Lehmann'), groups);
    expect(hits).toContainEqual({ part: 'line 5', text: 'Lehmann' });
  });
});
