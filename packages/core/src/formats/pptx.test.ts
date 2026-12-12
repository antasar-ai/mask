import { describe, expect, it } from 'vitest';
import type { Segment } from '../types.ts';
import { pptxHandler } from './pptx.ts';
import { legacyHandler } from './legacy.ts';
import { xlsxHandler } from './xlsx.ts';
import { HandlerRegistry } from './registry.ts';
import { collectSegments, rewriteWith } from '../testing.ts';
import { allText, APP, contentTypes, CORE, CT, CUSTOM_PROPS, NS, partText, rels, XML_DECL, zipParts } from './ooxml/testkit.ts';

const P = `xmlns:p="${NS.p}" xmlns:a="${NS.a}" xmlns:r="${NS.r}"`;
const PT = 'application/vnd.openxmlformats-officedocument.presentationml';
const P188 = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';

const shape = (name: string, text: string) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;

function buildPptx(droppable = true): Uint8Array {
  const overrides: Record<string, string> = {
    'ppt/presentation.xml': `${PT}.presentation.main+xml`,
    'ppt/slides/slide1.xml': `${PT}.slide+xml`,
    'ppt/slideLayouts/slideLayout1.xml': `${PT}.slideLayout+xml`,
    'ppt/slideMasters/slideMaster1.xml': `${PT}.slideMaster+xml`,
    'ppt/notesSlides/notesSlide1.xml': `${PT}.notesSlide+xml`,
    'ppt/comments/comment1.xml': `${PT}.comments+xml`,
    'ppt/commentAuthors.xml': `${PT}.commentAuthors+xml`,
    'ppt/comments/modernComment_101_ABCDEF12.xml': 'application/vnd.ms-powerpoint.comments+xml',
    'ppt/authors.xml': 'application/vnd.ms-powerpoint.authors+xml',
    'ppt/tags/tag1.xml': `${PT}.tags+xml`,
    'ppt/charts/chart1.xml': CT.chart,
    'ppt/presProps.xml': `${PT}.presProps+xml`,
    'docProps/core.xml': CT.core,
    'docProps/app.xml': CT.app,
  };
  const rootRels = [
    { id: 'rId1', type: 'officeDocument', target: 'ppt/presentation.xml' },
    { id: 'rId2', type: 'core-properties', target: 'docProps/core.xml' },
    { id: 'rId3', type: 'extended-properties', target: 'docProps/app.xml' },
  ];
  const presRels = [
    { id: 'rId1', type: 'slideMaster', target: 'slideMasters/slideMaster1.xml' },
    { id: 'rId2', type: 'slide', target: 'slides/slide1.xml' },
    { id: 'rId3', type: 'commentAuthors', target: 'commentAuthors.xml' },
    { id: 'rId4', type: 'http://schemas.microsoft.com/office/2018/10/relationships/authors', target: 'authors.xml' },
    { id: 'rId5', type: 'presProps', target: 'presProps.xml' },
  ];
  const slideRels = [
    { id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' },
    { id: 'rId2', type: 'notesSlide', target: '../notesSlides/notesSlide1.xml' },
    { id: 'rId3', type: 'comments', target: '../comments/comment1.xml' },
    { id: 'rId4', type: 'http://schemas.microsoft.com/office/2018/10/relationships/comments', target: '../comments/modernComment_101_ABCDEF12.xml' },
    { id: 'rId5', type: 'tags', target: '../tags/tag1.xml' },
    { id: 'rId6', type: 'chart', target: '../charts/chart1.xml' },
    { id: 'rId7', type: 'hyperlink', target: 'mailto:anna.schmidt@example.com', external: true },
    { id: 'rId8', type: 'image', target: '../media/image1.png' },
  ];
  const parts: Record<string, string | Uint8Array> = {};
  let custData = '';
  if (droppable) {
    overrides['docProps/custom.xml'] = CT.custom;
    overrides['ppt/changesInfos/changesInfo1.xml'] = 'application/vnd.ms-powerpoint.changesinfo+xml';
    rootRels.push({ id: 'rId4', type: 'custom-properties', target: 'docProps/custom.xml' });
    rootRels.push({ id: 'rId5', type: 'thumbnail', target: 'docProps/thumbnail.jpeg' });
    presRels.push({ id: 'rId9', type: 'http://schemas.microsoft.com/office/2016/11/relationships/changesInfo', target: 'changesInfos/changesInfo1.xml' });
    presRels.push({ id: 'rId10', type: 'printerSettings', target: 'printerSettings/printerSettings1.bin' });
    slideRels.push({ id: 'rIdCx', type: 'customXml', target: '../../customXml/item1.xml' });
    custData = '<p:custDataLst><p:custData r:id="rIdCx"/></p:custDataLst>';
    parts['docProps/custom.xml'] = CUSTOM_PROPS('Owner', 'PLANTED-CUSTOM');
    parts['docProps/thumbnail.jpeg'] = new TextEncoder().encode('JFIF PLANTED-THUMB');
    parts['customXml/item1.xml'] = `${XML_DECL}<root>PLANTED-CUSTOMXML</root>`;
    parts['ppt/changesInfos/changesInfo1.xml'] = `${XML_DECL}<pc:chgInfo xmlns:pc="http://schemas.microsoft.com/office/powerpoint/2013/main/command"><pc:chgData name="PLANTED-CHANGES" userId="x"/></pc:chgInfo>`;
    parts['ppt/printerSettings/printerSettings1.bin'] = new TextEncoder().encode('PLANTED-PRINTER');
  }
  const slide =
    `${XML_DECL}<p:sld ${P}><p:cSld><p:spTree>` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Titel 1" descr="Bild von Anna Schmidt"><a:hlinkClick r:id="rId7" tooltip="Mail an Anna Schmidt"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>' +
    '<a:p><a:r><a:rPr lang="de-DE"/><a:t>An</a:t></a:r><a:r><a:rPr lang="de-DE" b="1"/><a:t>na Schmidt</a:t></a:r><a:br/><a:r><a:t>Projekt_x000B_Leitung</a:t></a:r><a:fld id="{1}" type="datetime1"><a:t>1.1.2024</a:t></a:fld></a:p></p:txBody></p:sp>' +
    '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Tabelle 2"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid><a:gridCol w="1"/><a:gridCol w="1"/></a:tblGrid>' +
    '<a:tr h="1"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Name</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Rolle</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
    '<a:tr h="1"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Bernd Huber</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Leitung</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
    '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>' +
    `</p:spTree>${custData}</p:cSld></p:sld>`;
  return zipParts({
    '[Content_Types].xml': contentTypes(overrides),
    '_rels/.rels': rels(rootRels),
    'docProps/core.xml': CORE({ 'dc:creator': 'Anna Schmidt', 'cp:lastModifiedBy': 'Bernd Huber' }),
    'docProps/app.xml': APP({ Company: 'Huber GmbH' }, ['Anna Schmidt']),
    'ppt/presentation.xml': `${XML_DECL}<p:presentation ${P} xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:custShowLst><p:custShow name="Kurz für Clara Vogel" id="0"><p:sldLst/></p:custShow></p:custShowLst><p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst><p14:section name="Teil Dieter Lang" id="{S1}"><p14:sldIdLst><p14:sldId id="256"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels(presRels),
    'ppt/presProps.xml': `${XML_DECL}<p:presentationPr ${P}/>`,
    'ppt/slides/slide1.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels': rels(slideRels),
    'ppt/slideLayouts/slideLayout1.xml': `${XML_DECL}<p:sldLayout ${P}><p:cSld name="Titel"><p:spTree>${shape('Fußzeile', 'Huber GmbH')}</p:spTree></p:cSld></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([{ id: 'rId1', type: 'slideMaster', target: '../slideMasters/slideMaster1.xml' }]),
    'ppt/slideMasters/slideMaster1.xml': `${XML_DECL}<p:sldMaster ${P}><p:cSld><p:spTree>${shape('Text', 'Vorlage von Clara Vogel')}</p:spTree></p:cSld></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }]),
    'ppt/notesSlides/notesSlide1.xml': `${XML_DECL}<p:notes ${P}><p:cSld><p:spTree>${shape('Notizen', 'Sprechernotiz für Clara Vogel')}</p:spTree></p:cSld></p:notes>`,
    'ppt/comments/comment1.xml': `${XML_DECL}<p:cmLst ${P}><p:cm authorId="0" dt="2024-01-01T00:00:00.000" idx="1"><p:pos x="10" y="10"/><p:text>Bitte Dieter Lang fragen</p:text></p:cm></p:cmLst>`,
    'ppt/commentAuthors.xml': `${XML_DECL}<p:cmAuthorLst ${P} xmlns:p15="http://schemas.microsoft.com/office/powerpoint/2012/main"><p:cmAuthor id="0" name="Dieter Lang" initials="DL" lastIdx="1" clrIdx="0"><p:extLst><p:ext uri="{19B8F6BF-5375-455C-9EA6-DF929625EA0E}"><p15:presenceInfo userId="dieter.lang@example.com" providerId="AD"/></p:ext></p:extLst></p:cmAuthor></p:cmAuthorLst>`,
    'ppt/comments/modernComment_101_ABCDEF12.xml': `${XML_DECL}<p188:cmLst xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p188="${P188}"><p188:cm id="{C1}" authorId="{A1}" created="2024-01-01T00:00:00.000"><p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Erich Brandt prüft das</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>`,
    'ppt/authors.xml': `${XML_DECL}<p188:authorLst xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p188="${P188}"><p188:author id="{A1}" name="Erich Brandt" initials="EB" userId="erich.brandt@example.com" providerId="AD"/></p188:authorLst>`,
    'ppt/tags/tag1.xml': `${XML_DECL}<p:tagLst ${P}><p:tag name="THINKCELL_DATA" val="Owner=Anna Schmidt"/></p:tagLst>`,
    'ppt/charts/chart1.xml': `${XML_DECL}<c:chartSpace xmlns:c="${NS.c}" xmlns:a="${NS.a}"><c:chart><c:plotArea><c:barChart><c:ser><c:cat><c:strRef><c:f>Sheet1!$A$2</c:f><c:strCache><c:pt idx="0"><c:v>Bernd Huber</c:v></c:pt></c:strCache></c:strRef></c:cat></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`,
    'ppt/media/image1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]),
    ...parts,
  });
}

const NAMES = { Anna: 'Petra', Schmidt: 'Wagner', Bernd: 'Uwe', Huber: 'Kern', Clara: 'Ida', Vogel: 'Roth', Dieter: 'Olaf', Lang: 'Bach', Erich: 'Jan', Brandt: 'Sommer', 'anna.schmidt': 'petra.wagner', 'dieter.lang': 'olaf.bach', 'erich.brandt': 'jan.sommer' };
const OLD = ['Anna', 'Schmidt', 'Bernd', 'Huber', 'Clara', 'Vogel', 'Dieter', 'Lang', 'Erich', 'Brandt'];
const reg = new HandlerRegistry([pptxHandler]);
const ctx = () => reg.context('t.pptx', 'write', () => undefined, () => {});
const one = (segs: Segment[], pred: (s: Segment) => boolean) => {
  const f = segs.filter(pred);
  expect(f.length, `matches for ${pred.toString()}`).toBeGreaterThan(0);
  return f[0]!;
};

describe('pptx handler', () => {
  it('finds names on slides, notes, layouts, masters, comments, tags and charts', async () => {
    const segs = await collectSegments(pptxHandler, buildPptx());
    // runs joined; a:br and the vertical tab escape become \n
    one(segs, (s) => s.loc === 'ppt/slides/slide1.xml#p0' && s.text === 'Anna Schmidt\nProjekt\nLeitung1.1.2024' && s.ctx.kind === 'paragraph');
    one(segs, (s) => s.ctx.kind === 'header-cell' && s.text === 'Name');
    expect(one(segs, (s) => s.text === 'Bernd Huber' && s.ctx.kind === 'cell' && s.loc.startsWith('ppt/slides/')).ctx).toMatchObject({ field: 'Name', record: 'ppt/slides/slide1.xml#tbl0/r1' });
    expect(one(segs, (s) => s.text === 'Leitung' && s.ctx.kind === 'cell').ctx.field).toBe('Rolle');
    one(segs, (s) => s.ctx.field === 'descr' && s.text === 'Bild von Anna Schmidt');
    one(segs, (s) => s.ctx.field === 'tooltip' && s.text === 'Mail an Anna Schmidt');
    one(segs, (s) => s.ctx.field === 'hyperlink' && s.text === 'mailto:anna.schmidt@example.com');
    one(segs, (s) => s.loc.startsWith('ppt/notesSlides/') && s.text === 'Sprechernotiz für Clara Vogel');
    one(segs, (s) => s.loc.startsWith('ppt/slideLayouts/') && s.text === 'Huber GmbH');
    one(segs, (s) => s.loc.startsWith('ppt/slideMasters/') && s.text === 'Vorlage von Clara Vogel');
    one(segs, (s) => s.loc.startsWith('ppt/comments/comment1.xml') && s.text === 'Bitte Dieter Lang fragen' && s.ctx.kind === 'paragraph');
    one(segs, (s) => s.loc.startsWith('ppt/commentAuthors.xml') && s.ctx.kind === 'author' && s.text === 'Dieter Lang');
    one(segs, (s) => s.loc.startsWith('ppt/commentAuthors.xml') && s.ctx.kind === 'author' && s.text === 'DL');
    one(segs, (s) => s.loc.startsWith('ppt/commentAuthors.xml') && s.ctx.field === 'userId' && s.text === 'dieter.lang@example.com');
    one(segs, (s) => s.loc.startsWith('ppt/comments/modernComment') && s.text === 'Erich Brandt prüft das');
    one(segs, (s) => s.loc.startsWith('ppt/authors.xml') && s.ctx.kind === 'author' && s.text === 'Erich Brandt');
    one(segs, (s) => s.loc.startsWith('ppt/authors.xml') && s.ctx.field === 'userId' && s.text === 'erich.brandt@example.com');
    one(segs, (s) => s.ctx.field === 'THINKCELL_DATA' && s.text === 'Owner=Anna Schmidt');
    one(segs, (s) => s.loc.startsWith('ppt/charts/') && s.text === 'Bernd Huber');
    one(segs, (s) => s.ctx.field === 'p14:section' && s.text === 'Teil Dieter Lang');
    one(segs, (s) => s.ctx.field === 'p:custShow' && s.text === 'Kurz für Clara Vogel');
    one(segs, (s) => s.ctx.kind === 'metadata' && s.ctx.field === 'dc:creator' && s.text === 'Anna Schmidt');
    one(segs, (s) => s.ctx.kind === 'metadata' && s.ctx.field === 'TitlesOfParts' && s.text === 'Anna Schmidt');
    expect(segs.some((s) => s.text.includes('PLANTED'))).toBe(false);
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('replaces names, keeps run properties and writes a valid package', async () => {
    const { output } = await rewriteWith(pptxHandler, buildPptx(), NAMES);
    expect((await pptxHandler.verify(output, ctx())).problems).toEqual([]);
    const after = await collectSegments(pptxHandler, output);
    const text = allText(output);
    for (const name of OLD) {
      expect(text).not.toMatch(new RegExp(`\\b${name}\\b`));
      for (const s of after) expect(s.text).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    const slide = partText(output, 'ppt/slides/slide1.xml')!;
    expect(slide).toContain('<a:r><a:rPr lang="de-DE"/><a:t>Petra</a:t></a:r><a:r><a:rPr lang="de-DE" b="1"/><a:t> Wagner</a:t></a:r>');
    expect(slide).toContain('<a:t>Projekt_x000B_Leitung</a:t>');
  });

  it('writes the same parts when nothing changes', async () => {
    const { unzipSync } = await import('fflate');
    const input = buildPptx(false);
    expect(unzipSync((await rewriteWith(pptxHandler, input, {})).output)).toEqual(unzipSync(input));
  });

  describe('planted leaks in dropped parts', () => {
    for (const [part, planted] of [
      ['docProps/custom.xml', 'PLANTED-CUSTOM'],
      ['docProps/thumbnail.jpeg', 'PLANTED-THUMB'],
      ['customXml/item1.xml', 'PLANTED-CUSTOMXML'],
      ['ppt/changesInfos/changesInfo1.xml', 'PLANTED-CHANGES'],
      ['ppt/printerSettings/printerSettings1.bin', 'PLANTED-PRINTER'],
    ] as const) {
      it(`removes ${planted} (${part})`, async () => {
        const input = buildPptx();
        expect(allText(input)).toContain(planted);
        const { output } = await rewriteWith(pptxHandler, input, {});
        expect(allText(output)).not.toContain(planted);
        expect(partText(output, part)).toBeUndefined();
        expect((await pptxHandler.verify(output, ctx())).problems).toEqual([]);
      });
    }
    it('removes the custData reference to the dropped custom XML', async () => {
      const { output } = await rewriteWith(pptxHandler, buildPptx(), {});
      const slide = partText(output, 'ppt/slides/slide1.xml')!;
      expect(slide).not.toContain('rIdCx');
      expect(slide).toContain('<p:custDataLst></p:custDataLst>');
    });
  });
});

describe('charts in a presentation', () => {
  const CHART = `${XML_DECL}<c:chartSpace xmlns:c="${NS.c}" xmlns:a="${NS.a}" xmlns:r="${NS.r}"><c:chart><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:f>'Team Müller'!$B$1</c:f><c:strCache><c:pt idx="0"><c:v>Umsatz</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>Müller!$A$2:$A$3</c:f></c:strRef></c:cat></c:ser></c:barChart></c:plotArea></c:chart><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`;
  const deck = (embedded: Uint8Array) =>
    zipParts({
      '[Content_Types].xml': contentTypes({ 'ppt/presentation.xml': `${PT}.presentation.main+xml`, 'ppt/charts/chart1.xml': CT.chart }).replace('</Types>', '<Default Extension="xls" ContentType="application/vnd.ms-excel"/></Types>'),
      '_rels/.rels': rels([{ id: 'rId1', type: 'officeDocument', target: 'ppt/presentation.xml' }]),
      'ppt/presentation.xml': `${XML_DECL}<p:presentation ${P}/>`,
      'ppt/_rels/presentation.xml.rels': rels([{ id: 'rId2', type: 'chart', target: 'charts/chart1.xml' }]),
      'ppt/charts/chart1.xml': CHART,
      'ppt/charts/_rels/chart1.xml.rels': rels([{ id: 'rId1', type: 'package', target: '../embeddings/Microsoft_Excel_97-2003_Worksheet.xls' }]),
      'ppt/embeddings/Microsoft_Excel_97-2003_Worksheet.xls': embedded,
    });

  it('removes the data link of a chart whose workbook it cannot check', async () => {
    const cfb = new Uint8Array(512);
    cfb.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const reg = new HandlerRegistry([pptxHandler, legacyHandler]);
    const { output, issues } = await rewriteWith(pptxHandler, deck(cfb), {}, 'a.pptx', reg);
    expect(issues.map((i) => i.code)).toContain('embedded-removed');
    const chart = partText(output, 'ppt/charts/chart1.xml')!;
    expect(chart).not.toContain('externalData');
    expect(chart).toContain('<c:f>Müller!$A$2:$A$3</c:f>');
    expect((await pptxHandler.verify(output, ctx())).problems).toEqual([]);
  });

  it('masks the sheet names of chart ranges as the embedded workbook masks its sheets', async () => {
    const segs = await collectSegments(pptxHandler, deck(new Uint8Array(0)));
    for (const name of ['Team Müller', 'Müller']) expect(segs.find((s) => s.text === name)?.ctx).toEqual({ kind: 'subject', field: 'sheet', limits: { maxLength: 31, forbidden: '[]:*?/\\' } });
    const { output } = await rewriteWith(pptxHandler, deck(new Uint8Array(0)), { Müller: 'Kaiser:Bach' });
    const chart = partText(output, 'ppt/charts/chart1.xml')!;
    expect(chart).toContain("<c:f>'Team Kaiser_Bach'!$B$1</c:f>");
    expect(chart).toContain('<c:f>Kaiser_Bach!$A$2:$A$3</c:f>');
  });

  it('takes the sheet names the embedded workbook gave, "(2)" included', async () => {
    const ST = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    const sheet = `${XML_DECL}<worksheet xmlns="${NS.x}"><sheetData/></worksheet>`;
    const book = zipParts({
      '[Content_Types].xml': contentTypes({ 'xl/workbook.xml': `${ST}.sheet.main+xml`, 'xl/worksheets/sheet1.xml': `${ST}.worksheet+xml`, 'xl/worksheets/sheet2.xml': `${ST}.worksheet+xml` }),
      '_rels/.rels': rels([{ id: 'rId1', type: 'officeDocument', target: 'xl/workbook.xml' }]),
      'xl/workbook.xml': `${XML_DECL}<workbook xmlns="${NS.x}" xmlns:r="${NS.r}"><sheets><sheet name="Müller" sheetId="1" r:id="rId1"/><sheet name="Huber" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': rels([
        { id: 'rId1', type: 'worksheet', target: 'worksheets/sheet1.xml' },
        { id: 'rId2', type: 'worksheet', target: 'worksheets/sheet2.xml' },
      ]),
      'xl/worksheets/sheet1.xml': sheet,
      'xl/worksheets/sheet2.xml': sheet,
    });
    const input = zipParts({
      ...Object.fromEntries(['_rels/.rels', 'ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels'].map((n) => [n, partText(deck(book), n)!])),
      '[Content_Types].xml': contentTypes({ 'ppt/presentation.xml': `${PT}.presentation.main+xml`, 'ppt/charts/chart1.xml': CT.chart }).replace('</Types>', `<Default Extension="xlsx" ContentType="${ST}.sheet"/></Types>`),
      'ppt/charts/chart1.xml': CHART.replace("'Team Müller'!$B$1", 'Huber!$B$1'),
      'ppt/charts/_rels/chart1.xml.rels': rels([{ id: 'rId1', type: 'package', target: '../embeddings/Book.xlsx' }]),
      'ppt/embeddings/Book.xlsx': book,
    });
    const reg = new HandlerRegistry([pptxHandler, xlsxHandler]);
    const { output } = await rewriteWith(pptxHandler, input, { Müller: 'Kaiser', Huber: 'Kaiser' }, 'a.pptx', reg);
    const chart = partText(output, 'ppt/charts/chart1.xml')!;
    expect(chart).toContain('<c:f>Kaiser!$A$2:$A$3</c:f>');
    expect(chart).toContain("<c:f>'Kaiser (2)'!$B$1</c:f>");
  });
});
