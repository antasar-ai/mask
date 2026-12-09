import { describe, expect, it } from 'vitest';
import { collectSegments, rewriteWith } from '../testing.ts';
import { encodeString, fromUtf8, utf8 } from './encoding.ts';
import { xmlFileHandler } from './xmlfile.ts';

const project = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Project xmlns="http://schemas.microsoft.com/project">
  <Name>Projekt Müller &amp; Co</Name>
  <Resources>
    <Resource><UID>1</UID><Name>Max Mustermann</Name><EmailAddress>max@example.com</EmailAddress></Resource>
    <Resource><UID>2</UID><Name>Erika Musterfrau</Name></Resource>
  </Resources>
  <Notes><![CDATA[Rücksprache mit Max Mustermann]]></Notes>
  <Task Owner="Erika Musterfrau" id="t1"/>
</Project>
`;

describe('xml file handler', () => {
  it('emits cells, CDATA and attributes', async () => {
    const segs = await collectSegments(xmlFileHandler, utf8(project), 'p.xml');
    const max = segs.find((s) => s.text === 'Max Mustermann')!;
    expect(max.ctx).toMatchObject({ kind: 'cell', field: 'Name' });
    expect(segs.find((s) => s.text === 'max@example.com')!.ctx.record).toBe(max.ctx.record);
    expect(segs.find((s) => s.text === 'Erika Musterfrau' && s.ctx.kind === 'cell')!.ctx.record).not.toBe(max.ctx.record);
    expect(segs.find((s) => s.text === 'Projekt Müller & Co')!.ctx.field).toBe('Name');
    expect(segs.find((s) => s.text.startsWith('Rücksprache'))!.ctx.field).toBe('Notes');
    expect(segs.find((s) => s.ctx.kind === 'attribute' && s.ctx.field === 'Owner')!.text).toBe('Erika Musterfrau');
    expect(segs.some((s) => s.ctx.kind === 'attribute' && s.text.startsWith('http://schemas'))).toBe(false);
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('rewrites and keeps untouched bytes', async () => {
    const { output } = await rewriteWith(xmlFileHandler, utf8(project), { 'Max Mustermann': 'A & B', 'Erika Musterfrau': 'Person "B"', Müller: 'Meier' }, 'p.xml');
    const out = fromUtf8(output);
    expect(out).toBe(
      project
        .replace('<Name>Max Mustermann</Name>', '<Name>A &amp; B</Name>')
        .replace('<Name>Erika Musterfrau</Name>', '<Name>Person "B"</Name>')
        .replace('Owner="Erika Musterfrau"', 'Owner="Person &quot;B&quot;"')
        .replace('Rücksprache mit Max Mustermann', 'Rücksprache mit A & B')
        .replace('Projekt Müller', 'Projekt Meier'),
    );
    expect((await xmlFileHandler.verify(output, {} as never)).ok).toBe(true);
    const input = utf8(project);
    expect((await rewriteWith(xmlFileHandler, input, { Nobody: 'x' }, 'p.xml')).output).toBe(input);
  });

  it('groups mixed content (Confluence storage format)', async () => {
    const xml = '<ac:confluence><p>Hallo <strong>Max</strong> Mustermann</p><p>Zweiter</p></ac:confluence>';
    const segs = await collectSegments(xmlFileHandler, utf8(xml), 'page.xml');
    expect(segs.map((s) => s.text)).toEqual(['Hallo Max Mustermann', 'Zweiter']);
    expect(segs[0]!.ctx.kind).toBe('paragraph');
    const { output } = await rewriteWith(xmlFileHandler, utf8(xml), { 'Max Mustermann': 'Person A' }, 'page.xml');
    expect(fromUtf8(output)).toBe('<ac:confluence><p>Hallo <strong>Person A</strong></p><p>Zweiter</p></ac:confluence>');
  });

  it('leaves font and style names of Word 2003 XML alone', async () => {
    const xml =
      '<?xml version="1.0"?><w:wordDocument><w:fonts><w:font w:name="Light"><w:charset w:val="00"/><w:sig w:usb-0="E0002EFF"/></w:font></w:fonts><w:styles><w:style w:styleId="Light"><w:name w:val="Light"/></w:style></w:styles>' +
      '<w:docPr><wsp:rsids><wsp:rsidRoot wsp:val="00AD706C"/><wsp:rsid wsp:val="00AD706C"/></wsp:rsids></w:docPr><w:body><w:p wsp:rsidR="00AD706C" wsp:rsidRDefault="00AD706C"><w:pPr><w:pStyle w:val="Light"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri Light" w:h-ansi="Calibri Light"/><wx:font wx:val="Calibri Light"/></w:rPr><w:t>Frau Light</w:t></w:r></w:p></w:body></w:wordDocument>';
    const segs = await collectSegments(xmlFileHandler, utf8(xml), 'a.xml');
    expect(segs.map((s) => s.text)).toEqual(['Frau Light']);
  });

  it('masks names in comments', async () => {
    const xml = '<?xml version="1.0"?>\n<!-- exported by Max Mustermann -->\n<a><b>x</b></a>\n';
    const { output } = await rewriteWith(xmlFileHandler, utf8(xml), { Mustermann: 'Kurz' }, 'a.xml');
    expect(fromUtf8(output)).toBe(xml.replace('Mustermann', 'Kurz'));
  });

  it('keeps a declared windows-1252 / ISO-8859-1 encoding', async () => {
    const xml = '<?xml version="1.0" encoding="ISO-8859-1"?>\n<a><n>Jürgen Müller</n></a>';
    const input = encodeString(xml, 'windows-1252');
    const segs = await collectSegments(xmlFileHandler, input, 'a.xml');
    expect(segs[0]!.text).toBe('Jürgen Müller');
    const { output } = await rewriteWith(xmlFileHandler, input, { Müller: 'Łukasz' }, 'a.xml');
    expect(Array.from(output)).toEqual(Array.from(encodeString(xml.replace('Müller', '&#321;ukasz'), 'windows-1252')));
  });
});
