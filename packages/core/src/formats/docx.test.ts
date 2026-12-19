import { describe, expect, it } from 'vitest';
import { SkipFileError, UnsupportedPartError, type Segment } from '../types.ts';
import { docxHandler } from './docx.ts';
import { xlsxHandler } from './xlsx.ts';
import { HandlerRegistry } from './registry.ts';
import { collectSegments, rewriteWith } from '../testing.ts';
import { allText, APP, contentTypes, CORE, CT, CUSTOM_PROPS, NS, partText, rels, unzipParts, XML_DECL, zipParts } from './ooxml/testkit.ts';
import { buildXlsx } from './ooxml/fixtures-xlsx.ts';

const W = `xmlns:w="${NS.w}" xmlns:r="${NS.r}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="${NS.a}" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"`;
const WT = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

const body = [
  // p0: a name split across three runs, the middle one bold
  '<w:p><w:r><w:t>An</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>na Sch</w:t></w:r><w:r><w:t xml:space="preserve">midt ist da</w:t></w:r><w:r><w:tab/><w:t>Ende</w:t></w:r></w:p>',
  // p1: tracked insertion and deletion, formatting change
  '<w:p><w:ins w:id="1" w:author="Bernd Huber" w:date="2024-01-01T00:00:00Z"><w:r><w:rPr><w:rPrChange w:id="3" w:author="Bernd Huber"><w:rPr/></w:rPrChange></w:rPr><w:t>Clara Vogel</w:t></w:r></w:ins><w:del w:id="2" w:author="Bernd Huber"><w:r><w:delText>Anna Schmidt</w:delText></w:r></w:del></w:p>',
  // p2: hyperlink with tooltip
  '<w:p><w:hyperlink r:id="rIdLink" w:tooltip="Mail an Anna Schmidt"><w:r><w:t>Anna Schmidt</w:t></w:r></w:hyperlink></w:p>',
  // p3: complex field, simple field
  '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> HYPERLINK "mailto:anna.schmidt@example.com" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>schreiben</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r><w:fldSimple w:instr=" AUTHOR Anna Schmidt "><w:r><w:t>Anna Schmidt</w:t></w:r></w:fldSimple></w:p>',
  // p4: content control and smart tag
  '<w:p><w:sdt><w:sdtPr><w:alias w:val="Kunde Dieter Lang"/></w:sdtPr><w:sdtContent><w:r><w:t>Dieter </w:t></w:r></w:sdtContent></w:sdt><w:smartTag w:uri="urn:x" w:element="PersonName"><w:r><w:t>Lang</w:t></w:r></w:smartTag></w:p>',
  // table with a header row
  '<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>' +
    '<w:tr><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>E-Mail</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:p><w:r><w:t>Anna Schmidt</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>anna.schmidt@example.com</w:t></w:r></w:p></w:tc></w:tr>' +
    '</w:tbl>',
  // text box in both the DrawingML and the VML fallback
  '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><wp:docPr id="1" name="Textfeld 1" descr="Foto von Anna Schmidt"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Erich Brandt</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape alt="Erich Brandt"><v:textbox><w:txbxContent><w:p><w:r><w:t>Erich Brandt</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>',
  '<w:p><w:r><w:br/><w:t>Zeile</w:t></w:r></w:p>',
].join('');

const wdoc = (inner: string) => `${XML_DECL}<w:document ${W}><w:body>${inner}</w:body></w:document>`;
const hdr = (root: string, inner: string) => `${XML_DECL}<${root} ${W}>${inner}</${root}>`;

interface DocxOptions {
  droppable?: boolean;
  embed?: { name: string; bytes: Uint8Array };
  extra?: Record<string, string | Uint8Array>;
  macros?: boolean;
}

export function buildDocx(opts: DocxOptions = {}): Uint8Array {
  const droppable = opts.droppable ?? true;
  const overrides: Record<string, string> = {
    'word/document.xml': `${WT}.document.main+xml`,
    'word/styles.xml': `${WT}.styles+xml`,
    'word/settings.xml': `${WT}.settings+xml`,
    'word/comments.xml': `${WT}.comments+xml`,
    'word/footnotes.xml': `${WT}.footnotes+xml`,
    'word/endnotes.xml': `${WT}.endnotes+xml`,
    'word/header1.xml': `${WT}.header+xml`,
    'word/footer1.xml': `${WT}.footer+xml`,
    'word/people.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml',
    'word/commentsExtended.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml',
    'word/glossary/document.xml': `${WT}.document.glossary+xml`,
    'word/charts/chart1.xml': CT.chart,
    'docProps/core.xml': CT.core,
    'docProps/app.xml': CT.app,
  };
  const rootRels = [
    { id: 'rId1', type: 'officeDocument', target: 'word/document.xml' },
    { id: 'rId2', type: 'core-properties', target: 'docProps/core.xml' },
    { id: 'rId3', type: 'extended-properties', target: 'docProps/app.xml' },
  ];
  const docRels = [
    { id: 'rIdStyles', type: 'styles', target: 'styles.xml' },
    { id: 'rIdSettings', type: 'settings', target: 'settings.xml' },
    { id: 'rIdComments', type: 'comments', target: 'comments.xml' },
    { id: 'rIdFoot', type: 'footnotes', target: 'footnotes.xml' },
    { id: 'rIdEnd', type: 'endnotes', target: 'endnotes.xml' },
    { id: 'rIdH', type: 'header', target: 'header1.xml' },
    { id: 'rIdF', type: 'footer', target: 'footer1.xml' },
    { id: 'rIdPeople', type: 'http://schemas.microsoft.com/office/2011/relationships/people', target: 'people.xml' },
    { id: 'rIdCE', type: 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended', target: 'commentsExtended.xml' },
    { id: 'rIdGloss', type: 'glossaryDocument', target: 'glossary/document.xml' },
    { id: 'rIdChart', type: 'chart', target: 'charts/chart1.xml' },
    { id: 'rIdImg', type: 'image', target: 'media/image1.png' },
    { id: 'rIdLink', type: 'hyperlink', target: 'mailto:anna.schmidt@example.com', external: true },
  ];
  const settingsRels = [];
  const parts: Record<string, string | Uint8Array> = {};
  let settingsExtra = '';
  if (droppable) {
    overrides['docProps/custom.xml'] = CT.custom;
    overrides['customXml/itemProps1.xml'] = CT.customXmlProps;
    overrides['docMetadata/LabelInfo.xml'] = CT.labelInfo;
    rootRels.push({ id: 'rId4', type: 'custom-properties', target: 'docProps/custom.xml' });
    rootRels.push({ id: 'rId5', type: 'thumbnail', target: 'docProps/thumbnail.jpeg' });
    rootRels.push({ id: 'rId6', type: 'http://schemas.microsoft.com/office/2020/02/relationships/classificationlabels', target: 'docMetadata/LabelInfo.xml' });
    docRels.push({ id: 'rIdCx', type: 'customXml', target: '../customXml/item1.xml' });
    docRels.push({ id: 'rIdPs', type: 'printerSettings', target: 'printerSettings/printerSettings1.bin' });
    settingsRels.push({ id: 'rIdTpl', type: 'attachedTemplate', target: 'file:///C:\\Users\\PLANTED-TEMPLATE\\Normal.dotm', external: true });
    settingsExtra = '<w:attachedTemplate r:id="rIdTpl"/>';
    parts['docProps/custom.xml'] = CUSTOM_PROPS('Owner', 'PLANTED-CUSTOM');
    parts['docProps/thumbnail.jpeg'] = new TextEncoder().encode('JFIF PLANTED-THUMB');
    parts['docMetadata/LabelInfo.xml'] = `${XML_DECL}<clbl:labelList xmlns:clbl="http://schemas.microsoft.com/office/2020/mipLabelMetadata"><clbl:label id="{PLANTED-LABEL}" enabled="1"/></clbl:labelList>`;
    parts['customXml/item1.xml'] = `${XML_DECL}<root><owner>PLANTED-CUSTOMXML</owner></root>`;
    parts['customXml/itemProps1.xml'] = `${XML_DECL}<ds:datastoreItem ds:itemID="{1}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"/>`;
    parts['customXml/_rels/item1.xml.rels'] = rels([{ id: 'rId1', type: 'customXmlProps', target: 'itemProps1.xml' }]);
    parts['word/printerSettings/printerSettings1.bin'] = new TextEncoder().encode('PLANTED-PRINTER');
  }
  if (opts.embed) {
    docRels.push({ id: 'rIdEmb', type: 'package', target: `embeddings/${opts.embed.name}` });
    parts[`word/embeddings/${opts.embed.name}`] = opts.embed.bytes;
  }
  if (opts.macros) {
    docRels.push({ id: 'rIdVba', type: 'http://schemas.microsoft.com/office/2006/relationships/vbaProject', target: 'vbaProject.bin' });
    parts['word/vbaProject.bin'] = new Uint8Array([1, 2, 3]);
  }
  return zipParts({
    '[Content_Types].xml': contentTypes(overrides),
    '_rels/.rels': rels(rootRels),
    'docProps/core.xml': CORE({ 'dc:creator': 'Anna Schmidt', 'cp:lastModifiedBy': 'Bernd Huber', 'dc:title': 'Bericht für Anna Schmidt', 'cp:keywords': 'Huber' }),
    'docProps/app.xml': APP({ Company: 'Huber GmbH', Manager: 'Clara Vogel', Template: 'Normal.dotm' }),
    'word/_rels/document.xml.rels': rels(docRels),
    'word/document.xml': wdoc(body),
    'word/styles.xml': hdr('w:styles', '<w:style w:styleId="Normal"><w:name w:val="Normal"/></w:style>'),
    'word/settings.xml': hdr('w:settings', `${settingsExtra}<w:docVars><w:docVar w:name="Bearbeiter" w:val="Clara Vogel"/></w:docVars>`),
    ...(settingsRels.length ? { 'word/_rels/settings.xml.rels': rels(settingsRels) } : {}),
    'word/comments.xml': hdr('w:comments', '<w:comment w:id="0" w:author="Clara Vogel" w:initials="CV"><w:p><w:r><w:t>Bitte Anna Schmidt fragen</w:t></w:r></w:p></w:comment>'),
    'word/commentsExtended.xml': hdr('w15:commentsEx', '<w15:commentEx w15:paraId="1" w15:done="0"/>'),
    'word/people.xml': hdr('w15:people', '<w15:person w15:author="Clara Vogel"><w15:presenceInfo w15:providerId="AD" w15:userId="S::clara.vogel@example.com::1234"/></w15:person>'),
    'word/footnotes.xml': hdr('w:footnotes', '<w:footnote w:id="1"><w:p><w:r><w:t>Quelle: Dieter Lang</w:t></w:r></w:p></w:footnote>'),
    'word/endnotes.xml': hdr('w:endnotes', '<w:endnote w:id="1"><w:p><w:r><w:t>Nach Erich Brandt</w:t></w:r></w:p></w:endnote>'),
    'word/header1.xml': hdr('w:hdr', '<w:p><w:r><w:t>Erstellt von Anna Schmidt</w:t></w:r></w:p>'),
    'word/footer1.xml': hdr('w:ftr', '<w:p><w:r><w:t>Huber GmbH</w:t></w:r></w:p>'),
    'word/glossary/document.xml': hdr('w:glossaryDocument', '<w:docParts><w:docPart><w:docPartBody><w:p><w:r><w:t>Gruß, Bernd Huber</w:t></w:r></w:p></w:docPartBody></w:docPart></w:docParts>'),
    'word/charts/chart1.xml': `${XML_DECL}<c:chartSpace xmlns:c="${NS.c}" xmlns:a="${NS.a}"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Umsatz Clara Vogel</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:pt idx="0"><c:v>Anna Schmidt</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>Sheet1!$A$2</c:f><c:strCache><c:pt idx="0"><c:v>Bernd Huber</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>42</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`,
    'word/media/image1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    ...parts,
    ...(opts.extra ?? {}),
  });
}

const NAMES = {
  Anna: 'Petra',
  Schmidt: 'Wagner',
  Bernd: 'Uwe',
  Huber: 'Kern',
  Clara: 'Ida',
  Vogel: 'Roth',
  Dieter: 'Olaf',
  Lang: 'Bach',
  Erich: 'Jan',
  Brandt: 'Sommer',
  'anna.schmidt': 'petra.wagner',
  'clara.vogel': 'ida.roth',
};
const OLD = ['Anna', 'Schmidt', 'Bernd', 'Huber', 'Clara', 'Vogel', 'Dieter', 'Lang', 'Erich', 'Brandt'];

const find = (segs: Segment[], pred: (s: Segment) => boolean) => segs.filter(pred);
const one = (segs: Segment[], pred: (s: Segment) => boolean) => {
  const f = find(segs, pred);
  expect(f.length, `matches for ${pred.toString()}`).toBeGreaterThan(0);
  return f[0]!;
};

describe('docx handler', () => {
  it('accepts Word files by extension', () => {
    const head = buildDocx({ droppable: false }).subarray(0, 512);
    expect(docxHandler.accepts('a.docx', head)).toBe(true);
    expect(docxHandler.accepts('a.DOCM', head)).toBe(true);
    expect(docxHandler.accepts('a.xlsx', head)).toBe(false);
  });

  it('finds names in every place with the right kind and field', async () => {
    const segs = await collectSegments(docxHandler, buildDocx());
    // runs joined, tab as \t
    one(segs, (s) => s.loc === 'word/document.xml#p0' && s.text === 'Anna Schmidt ist da\tEnde' && s.ctx.kind === 'paragraph');
    one(segs, (s) => s.text === 'Clara Vogel' && s.ctx.kind === 'paragraph');
    one(segs, (s) => s.loc.endsWith('/del') && s.text === 'Anna Schmidt');
    one(segs, (s) => s.ctx.kind === 'author' && s.ctx.field === 'w:author' && s.text === 'Bernd Huber');
    one(segs, (s) => s.ctx.kind === 'attribute' && s.ctx.field === 'hyperlink' && s.text === 'mailto:anna.schmidt@example.com');
    one(segs, (s) => s.ctx.field === 'w:tooltip' && s.text === 'Mail an Anna Schmidt');
    one(segs, (s) => s.ctx.field === 'w:instrText' && s.text.includes('mailto:anna.schmidt@example.com'));
    one(segs, (s) => s.ctx.field === 'w:instr' && s.text.includes('Anna Schmidt'));
    one(segs, (s) => s.text === 'Dieter Lang' && s.ctx.kind === 'paragraph');
    one(segs, (s) => s.ctx.field === 'w:alias' && s.text === 'Kunde Dieter Lang');
    // table
    one(segs, (s) => s.ctx.kind === 'header-cell' && s.text === 'Name');
    const cell = one(segs, (s) => s.ctx.kind === 'cell' && s.text === 'Anna Schmidt');
    expect(cell.ctx.field).toBe('Name');
    const mail = one(segs, (s) => s.ctx.kind === 'cell' && s.text === 'anna.schmidt@example.com');
    expect(mail.ctx.field).toBe('E-Mail');
    expect(mail.ctx.record).toBe(cell.ctx.record);
    // text boxes (DrawingML choice and VML fallback), alt text
    expect(find(segs, (s) => s.text === 'Erich Brandt' && s.ctx.kind === 'paragraph').length).toBe(2);
    one(segs, (s) => s.ctx.field === 'descr' && s.text === 'Foto von Anna Schmidt');
    one(segs, (s) => s.ctx.field === 'alt' && s.text === 'Erich Brandt');
    one(segs, (s) => s.text === '\nZeile');
    // other parts
    one(segs, (s) => s.loc.startsWith('word/comments.xml') && s.text === 'Bitte Anna Schmidt fragen');
    one(segs, (s) => s.loc.startsWith('word/comments.xml') && s.ctx.kind === 'author' && s.text === 'Clara Vogel');
    one(segs, (s) => s.ctx.kind === 'author' && s.ctx.field === 'w:initials' && s.text === 'CV');
    one(segs, (s) => s.ctx.field === 'w15:author' && s.text === 'Clara Vogel');
    one(segs, (s) => s.ctx.field === 'w15:userId' && s.text.includes('clara.vogel@example.com'));
    one(segs, (s) => s.ctx.field === 'Bearbeiter' && s.text === 'Clara Vogel');
    one(segs, (s) => s.loc.startsWith('word/footnotes.xml') && s.text === 'Quelle: Dieter Lang');
    one(segs, (s) => s.loc.startsWith('word/endnotes.xml') && s.text === 'Nach Erich Brandt');
    one(segs, (s) => s.loc.startsWith('word/header1.xml') && s.text === 'Erstellt von Anna Schmidt');
    one(segs, (s) => s.loc.startsWith('word/footer1.xml') && s.text === 'Huber GmbH');
    one(segs, (s) => s.loc.startsWith('word/glossary/document.xml') && s.text === 'Gruß, Bernd Huber');
    one(segs, (s) => s.loc.startsWith('word/charts/chart1.xml') && s.text === 'Umsatz Clara Vogel');
    one(segs, (s) => s.loc.startsWith('word/charts/chart1.xml') && s.ctx.kind === 'cell' && s.text === 'Bernd Huber');
    expect(find(segs, (s) => s.text === '42').length).toBe(0);
    for (const [field, text] of [
      ['dc:creator', 'Anna Schmidt'],
      ['cp:lastModifiedBy', 'Bernd Huber'],
      ['dc:title', 'Bericht für Anna Schmidt'],
      ['cp:keywords', 'Huber'],
      ['Company', 'Huber GmbH'],
      ['Manager', 'Clara Vogel'],
    ]) {
      one(segs, (s) => s.ctx.kind === 'metadata' && s.ctx.field === field && s.text === text);
    }
    // dropped parts are not scanned
    expect(find(segs, (s) => s.text.includes('PLANTED')).length).toBe(0);
    // locs are unique
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('replaces names everywhere and writes a valid package', async () => {
    const input = buildDocx();
    const { output, issues } = await rewriteWith(docxHandler, input, NAMES);
    expect(issues.filter((i) => i.level !== 'info')).toEqual([]);
    const v = await docxHandler.verify(output, new HandlerRegistry([docxHandler]).context('t', 'write', () => undefined, () => {}));
    expect(v.problems).toEqual([]);
    const after = await collectSegments(docxHandler, output);
    for (const s of after) for (const name of OLD) expect(s.text, s.loc).not.toMatch(new RegExp(`\\b${name}\\b`));
    const text = allText(output);
    for (const name of OLD) expect(text).not.toMatch(new RegExp(`\\b${name}\\b`));
    one(after, (s) => s.loc === 'word/document.xml#p0' && s.text === 'Petra Wagner ist da\tEnde');
    one(after, (s) => s.ctx.kind === 'attribute' && s.ctx.field === 'hyperlink' && s.text === 'mailto:petra.wagner@example.com');
  });

  it('puts the replacement into the run where the edit starts and keeps run properties', async () => {
    const { output } = await rewriteWith(docxHandler, buildDocx({ droppable: false }), NAMES);
    const doc = partText(output, 'word/document.xml')!;
    expect(doc).toContain('<w:r><w:t>Petra</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve"> Wagner</w:t></w:r><w:r><w:t xml:space="preserve"> ist da</w:t></w:r>');
    // untouched parts stay byte-identical
    expect(partText(output, 'word/styles.xml')).toBe(partText(buildDocx({ droppable: false }), 'word/styles.xml'));
  });

  it('writes the same parts when nothing changes, without the archive comment', async () => {
    const plain = buildDocx({ droppable: false });
    const note = new TextEncoder().encode('Anna Schmidt');
    const input = new Uint8Array([...plain.subarray(0, plain.length - 2), note.length, 0, ...note]);
    const { output } = await rewriteWith(docxHandler, input, {});
    expect(unzipParts(output)).toEqual(unzipParts(plain));
    expect(new TextDecoder('latin1').decode(output)).not.toContain('Anna Schmidt');
    const scan = await docxHandler.process(input, new HandlerRegistry([docxHandler]).context('t', 'scan', () => undefined, () => {}));
    expect(scan).toBe(input);
  });

  describe('planted leaks in dropped parts', () => {
    const cases: [string, string][] = [
      ['docProps/custom.xml', 'PLANTED-CUSTOM'],
      ['docProps/thumbnail.jpeg', 'PLANTED-THUMB'],
      ['docMetadata/LabelInfo.xml', 'PLANTED-LABEL'],
      ['customXml/item1.xml', 'PLANTED-CUSTOMXML'],
      ['word/printerSettings/printerSettings1.bin', 'PLANTED-PRINTER'],
      ['word/_rels/settings.xml.rels', 'PLANTED-TEMPLATE'],
    ];
    for (const [part, planted] of cases) {
      it(`removes ${planted} (${part})`, async () => {
        const input = buildDocx();
        expect(allText(input)).toContain(planted);
        const { output } = await rewriteWith(docxHandler, input, {});
        expect(allText(output)).not.toContain(planted);
        if (!part.endsWith('.rels')) expect(partText(output, part)).toBeUndefined();
        const ct = partText(output, '[Content_Types].xml')!;
        expect(ct).not.toContain(`/${part}"`);
        const v = await docxHandler.verify(output, new HandlerRegistry([docxHandler]).context('t', 'write', () => undefined, () => {}));
        expect(v.problems).toEqual([]);
      });
    }
    it('removes the attachedTemplate element with its relationship', async () => {
      const { output } = await rewriteWith(docxHandler, buildDocx(), {});
      expect(partText(output, 'word/settings.xml')).not.toContain('attachedTemplate');
      expect(partText(output, 'word/_rels/document.xml.rels')).not.toMatch(/customXml|printerSettings/);
      expect(partText(output, '_rels/.rels')).not.toMatch(/custom\.xml|thumbnail|LabelInfo/);
    });
  });

  it('skips files with macros', async () => {
    await expect(collectSegments(docxHandler, buildDocx({ macros: true }))).rejects.toBeInstanceOf(SkipFileError);
    await expect(collectSegments(docxHandler, buildDocx({ macros: true }))).rejects.toMatchObject({ reason: 'macros' });
  });

  it('fails on a part without policy that a relationship points to, and names it', async () => {
    const input = buildDocx({ extra: { 'word/unknownThing.xml': '<x/>', 'word/_rels/footer1.xml.rels': rels([{ id: 'r1', type: 'http://example.com/unknown', target: 'unknownThing.xml' }]) } });
    await expect(collectSegments(docxHandler, input)).rejects.toBeInstanceOf(UnsupportedPartError);
    await expect(collectSegments(docxHandler, input)).rejects.toMatchObject({ part: 'word/unknownThing.xml' });
  });

  it('drops an entry without policy that nothing points to: Office never reads it', async () => {
    // poi unicode-path.docx: a copy of the document text in a stray entry
    const input = buildDocx({ droppable: false, extra: { 'zip-test-additional-file': wdoc('<w:p><w:r><w:t>Anna Schmidt</w:t></w:r></w:p>') } });
    const { output } = await rewriteWith(docxHandler, input, NAMES);
    expect(unzipParts(output)['zip-test-additional-file']).toBeUndefined();
    expect(allText(output)).not.toContain('Schmidt');
    expect((await docxHandler.verify(output, null as never)).ok).toBe(true);
  });

  it('removes an embedded object it cannot read, keeps its picture, and says so', async () => {
    const reg = new HandlerRegistry([docxHandler, xlsxHandler]);
    const object =
      '<w:p><w:r><w:object><v:shape id="_x0000_i1025" o:ole="" xmlns:o="urn:schemas-microsoft-com:office:office"><v:imagedata r:id="rIdImg"/></v:shape>' +
      '<o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" ProgID="Package" ShapeID="_x0000_i1025" r:id="rIdEmb"/></w:object></w:r></w:p>';
    const cfb = new Uint8Array(512);
    cfb.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const input = buildDocx({ droppable: false, embed: { name: 'oleObject1.bin', bytes: cfb }, extra: { 'word/document.xml': wdoc(object + body) } });
    const { output, issues } = await rewriteWith(docxHandler, input, NAMES, 'doc.docx', reg);
    expect(issues).toEqual([expect.objectContaining({ level: 'warn', code: 'embedded-removed' }), expect.objectContaining({ level: 'info', code: 'image-not-checked' })]);
    const parts = unzipParts(output);
    expect(parts['word/embeddings/oleObject1.bin']).toBeUndefined();
    expect(partText(output, 'word/_rels/document.xml.rels')).not.toContain('rIdEmb');
    const doc = partText(output, 'word/document.xml')!;
    expect(doc).not.toContain('OLEObject');
    expect(doc).toContain('<v:imagedata r:id="rIdImg"/>');
    expect((await docxHandler.verify(output, null as never)).ok).toBe(true);
    // an embedded file its handler refuses goes the same way
    const macro = buildDocx({ droppable: false, embed: { name: 'Book1.xlsx', bytes: buildXlsx({ droppable: false, extra: { 'xl/vbaProject.bin': new Uint8Array([1, 2, 3]) } }) } });
    expect((await rewriteWith(docxHandler, macro, NAMES, 'doc.docx', reg)).issues.map((i) => i.code)).toEqual(['embedded-removed', 'image-not-checked']);
  });

  it('blanks the picture of an embedded object, which shows its old text', async () => {
    const reg = new HandlerRegistry([docxHandler, xlsxHandler]);
    const utf16 = (t: string) => [...t].flatMap((c) => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8]);
    // EMF header (bounds, frame, signature, device sizes), a text record, end of file
    const emf = new Uint8Array(88 + 32 + 20);
    const dv = new DataView(emf.buffer);
    [1, 88, 0, 0, 99, 49, 0, 0, 2000, 1000].forEach((v, k) => dv.setUint32(k * 4, v, true));
    dv.setUint32(40, 0x464d4520, true);
    dv.setUint32(72, 1920, true);
    emf.set(utf16('Anna Schmidt'), 92);
    dv.setUint32(120, 14, true);
    const object =
      '<w:p><w:r><w:object><v:shape id="_x0000_i1025" o:ole="" xmlns:o="urn:schemas-microsoft-com:office:office"><v:imagedata r:id="rIdPrev"/></v:shape>' +
      '<o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" ProgID="Excel.Sheet.12" ShapeID="_x0000_i1025" r:id="rIdEmb"/></w:object></w:r></w:p>' +
      '<w:p><w:r><w:pict><v:shape id="s2"><v:imagedata r:id="rIdPic"/></v:shape></w:pict></w:r></w:p>';
    const plain = buildDocx({ droppable: false, embed: { name: 'Book1.xlsx', bytes: buildXlsx({ droppable: false }) } });
    const files = unzipParts(plain);
    const rel = (id: string, t: string) => `<Relationship Id="${id}" Type="${NS.od}/image" Target="${t}"/>`;
    const input = zipParts({
      ...files,
      '[Content_Types].xml': new TextDecoder().decode(files['[Content_Types].xml']).replace('</Types>', '<Default Extension="emf" ContentType="image/x-emf"/></Types>'),
      'word/_rels/document.xml.rels': new TextDecoder().decode(files['word/_rels/document.xml.rels']).replace('</Relationships>', `${rel('rIdPrev', 'media/image2.emf')}${rel('rIdPic', 'media/image3.emf')}</Relationships>`),
      'word/document.xml': wdoc(object + body),
      'word/media/image2.emf': emf,
      'word/media/image3.emf': emf,
    });
    const { output, issues } = await rewriteWith(docxHandler, input, NAMES, 'doc.docx', reg);
    expect(issues.map((i) => i.code)).toContain('preview-blanked');
    const preview = unzipParts(output)['word/media/image2.emf']!;
    expect(new TextDecoder('utf-16le').decode(preview)).not.toContain('Anna');
    const pv = new DataView(preview.buffer, preview.byteOffset);
    expect([pv.getUint32(0, true), pv.getUint32(4, true), pv.getUint32(40, true), pv.getUint32(48, true), pv.getUint32(52, true)]).toEqual([1, 88, 0x464d4520, preview.length, 2]);
    expect([pv.getUint32(24, true), pv.getUint32(28, true), pv.getUint32(32, true), pv.getUint32(36, true), pv.getUint32(72, true)]).toEqual([0, 0, 2000, 1000, 1920]);
    expect([pv.getUint32(88, true), pv.getUint32(92, true)]).toEqual([14, 20]);
    // a picture that shows no object stays as it is
    expect(unzipParts(output)['word/media/image3.emf']).toEqual(emf);
  });

  it('skips password-protected files', async () => {
    const cfb = new Uint8Array(1024);
    cfb.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const name = 'EncryptedPackage';
    for (let i = 0; i < name.length; i++) cfb[600 + i * 2] = name.charCodeAt(i);
    await expect(collectSegments(docxHandler, cfb)).rejects.toMatchObject({ reason: 'encrypted' });
  });

  it('recurses into embedded workbooks', async () => {
    const reg = new HandlerRegistry([docxHandler, xlsxHandler]);
    const embedded = buildXlsx({ droppable: false });
    const input = buildDocx({ droppable: false, embed: { name: 'Microsoft_Excel_Worksheet.xlsx', bytes: embedded } });
    const segs = await collectSegments(docxHandler, input, 'doc.docx', reg);
    expect(segs.some((s) => s.loc.endsWith('>Daten!A2') && s.text === 'Anna Schmidt')).toBe(true);
    const { output } = await rewriteWith(docxHandler, input, NAMES, 'doc.docx', reg);
    expect(allText(output)).not.toContain('Anna Schmidt');

    const img = buildDocx({ droppable: false, embed: { name: 'image9.png', bytes: new Uint8Array([0x89, 0x50]) } });
    await expect(collectSegments(docxHandler, img, 'doc.docx', reg)).resolves.toBeDefined();
  });

  it('verify reads the parts a write changed: a part copied as it was opens as before', async () => {
    const reg = new HandlerRegistry([docxHandler]);
    // a stray close tag in a part Word ignores, but a check of every part would not
    const input = buildDocx({ droppable: false, extra: { 'word/webSettings.xml': hdr('w:webSettings', '</w:x>') } });
    const { output } = await rewriteWith(docxHandler, input, NAMES, 'doc.docx', reg);
    expect((await docxHandler.verify(output, reg.context('doc.docx', 'scan', () => undefined, () => {}))).problems).toEqual([]);
    expect((await docxHandler.verify(output.slice(), reg.context('doc.docx', 'scan', () => undefined, () => {}))).problems.join()).toContain('word/webSettings.xml');
  });

  it('verify reports broken packages', async () => {
    const ctx = new HandlerRegistry([docxHandler]).context('t', 'write', () => undefined, () => {});
    const missing = buildDocx({ droppable: false, extra: { 'word/_rels/header1.xml.rels': rels([{ id: 'r1', type: 'image', target: 'media/nope.png' }]) } });
    expect((await docxHandler.verify(missing, ctx)).problems.join()).toContain('media/nope.png');
    const leftover = buildDocx({ droppable: false, extra: { 'docProps/custom.xml': CUSTOM_PROPS('a', 'b') } });
    expect((await docxHandler.verify(leftover, ctx)).problems.join()).toContain('dropped part docProps/custom.xml present');
    const broken = buildDocx({ droppable: false, extra: { 'word/footer1.xml': '<w:ftr><w:p></w:ftr>' } });
    expect((await docxHandler.verify(broken, ctx)).ok).toBe(false);
    expect((await docxHandler.verify(new Uint8Array([1, 2, 3]), ctx)).ok).toBe(false);
  });
});

describe('pictures inside a document', () => {
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  // JPEG: SOI, APP0 JFIF, APP1 EXIF (orientation 6, artist), COM, SOS, data, EOI
  const exif = (() => {
    const artist = ascii('Anna Schmidt\0');
    // big-endian TIFF, IFD0 with Orientation=6 and Artist (ASCII, offset 38)
    const tiff = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 2, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0x01, 0x3b, 0, 2, 0, 0, 0, artist.length, 0, 0, 0, 38, 0, 0, 0, 0, ...artist];
    return [...ascii('Exif'), 0, 0, ...tiff];
  })();
  const seg = (m: number, data: number[]) => [0xff, m, (data.length + 2) >> 8, (data.length + 2) & 255, ...data];
  const jpeg = new Uint8Array([0xff, 0xd8, ...seg(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), ...seg(0xe1, exif), ...seg(0xfe, ascii('Foto: Bernd Huber')), ...seg(0xda, [1, 2, 3]), 9, 9, 9, 0xff, 0xd9]);
  const chunk = (type: string, data: number[]) => [0, 0, 0, data.length, ...ascii(type), ...data, 0, 0, 0, 0];
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', Array(13).fill(1)), ...chunk('tEXt', ascii('Author\0Clara Vogel')), ...chunk('IDAT', [1, 2]), ...chunk('IEND', [])]);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><title>Organigramm</title><text x="1" y="2">Dieter Lang</text></svg>';
  const input = () => buildDocx({ droppable: false, extra: { 'word/media/photo.jpeg': jpeg, 'word/media/shot.png': png, 'word/media/chart.svg': svg } });
  const bytesOf = (doc: Uint8Array, name: string) => unzipParts(doc)[name]!;
  const has = (b: Uint8Array, s: string) => new TextDecoder('latin1').decode(b).includes(s);

  it('can replace the whole JPEG and PNG while retaining valid picture types', async () => {
    const reg = new HandlerRegistry([docxHandler], true);
    const { output, issues } = await rewriteWith(docxHandler, input(), NAMES, 'a.docx', reg);
    const j = bytesOf(output, 'word/media/photo.jpeg');
    const p = bytesOf(output, 'word/media/shot.png');
    expect(j.subarray(0, 2)).toEqual(jpeg.subarray(0, 2));
    expect(p.subarray(0, 8)).toEqual(png.subarray(0, 8));
    expect(j.subarray(-5)).not.toEqual(jpeg.subarray(-5));
    expect(has(j, 'Anna Schmidt') || has(j, 'Bernd Huber') || has(p, 'Clara Vogel')).toBe(false);
    expect(issues.map((i) => i.code)).toContain('image-blanked');
    expect(issues.map((i) => i.code)).not.toContain('image-not-checked');
  });

  it('removes EXIF, comments and PNG text but keeps orientation and pixels', async () => {
    const { output } = await rewriteWith(docxHandler, input(), NAMES);
    const j = bytesOf(output, 'word/media/photo.jpeg');
    expect(has(j, 'Anna Schmidt') || has(j, 'Bernd Huber')).toBe(false);
    expect(has(j, 'JFIF') && has(j, 'Exif')).toBe(true);
    expect([...j.subarray(j.length - 5)]).toEqual([9, 9, 9, 0xff, 0xd9]);
    const p = bytesOf(output, 'word/media/shot.png');
    expect(has(p, 'Clara Vogel')).toBe(false);
    expect(has(p, 'IDAT') && has(p, 'IEND')).toBe(true);
  });

  it('says that pictures are not checked, embedded ones too, and strips both', async () => {
    const reg = new HandlerRegistry([docxHandler]);
    const embedded = buildDocx({ droppable: false, embed: { name: 'photo.jpeg', bytes: jpeg } });
    for (const mode of ['scan', 'write'] as const) {
      const issues: { code: string; level: string }[] = [];
      await docxHandler.process(embedded, reg.context('doc.docx', mode, () => undefined, (i) => issues.push(i)));
      expect(issues).toEqual([expect.objectContaining({ level: 'info', code: 'image-not-checked', message: '2 pictures copied, not checked' })]);
    }
    const { output } = await rewriteWith(docxHandler, embedded, NAMES, 'doc.docx', reg);
    const j = bytesOf(output, 'word/embeddings/photo.jpeg');
    expect(has(j, 'Anna Schmidt') || has(j, 'Bernd Huber')).toBe(false);
    expect(has(j, 'JFIF')).toBe(true);
  });

  it('stores a stripped picture instead of packing it again', async () => {
    const { output } = await rewriteWith(docxHandler, input(), NAMES);
    const { readZip } = await import('./ooxml/package.ts');
    const methods = Object.fromEntries(readZip(output).map((e) => [e.name, e.method]));
    expect([methods['word/media/photo.jpeg'], methods['word/media/shot.png'], methods['word/document.xml']]).toEqual([0, 0, 8]);
  });

  it('masks the text of an SVG picture', async () => {
    const { output } = await rewriteWith(docxHandler, input(), NAMES);
    const s = new TextDecoder().decode(bytesOf(output, 'word/media/chart.svg'));
    expect(s).not.toContain('Dieter Lang');
    expect(s).toContain('<title>Organigramm</title>');
  });

  it('reads the orientation it keeps', async () => {
    const { stripImageMetadata } = await import('./imagemeta.ts');
    const out = stripImageMetadata(jpeg, 'jpeg');
    const i = [...out].findIndex((b, k) => b === 0x01 && out[k + 1] === 0x12);
    expect(out[i + 9]).toBe(6);
    expect(stripImageMetadata(out, 'jpeg')).toBe(out);
  });
});

describe('places a Word file keeps text in', () => {
  const O = 'xmlns:o="urn:schemas-microsoft-com:office:office"';
  const mini = (inner: string, extra: Record<string, string | Uint8Array> = {}, docRels: { id: string; type: string; target: string; external?: boolean }[] = []) =>
    zipParts({
      '[Content_Types].xml': contentTypes({ 'word/document.xml': `${WT}.document.main+xml`, 'docProps/app.xml': CT.app }),
      '_rels/.rels': rels([{ id: 'rId1', type: 'officeDocument', target: 'word/document.xml' }, { id: 'rId3', type: 'extended-properties', target: 'docProps/app.xml' }]),
      'word/document.xml': wdoc(inner),
      'docProps/app.xml': APP({}),
      ...(docRels.length ? { 'word/_rels/document.xml.rels': rels(docRels) } : {}),
      ...extra,
    });

  it('masks percent-encoded names in link targets and writes them encoded again', async () => {
    const input = mini('<w:p><w:hyperlink r:id="rIdL1"><w:r><w:t>Vertrag</w:t></w:r></w:hyperlink></w:p>', {
      'docProps/app.xml': XML_DECL + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><HLinks><vt:vector size="1" baseType="variant"><vt:variant><vt:lpwstr>mailto:a@example.com?subject=Termin%20mit%20Anna%20Schmidt</vt:lpwstr></vt:variant></vt:vector></HLinks></Properties>',
    }, [
      { id: 'rIdL1', type: 'hyperlink', target: 'file:///C:\\Users\\Anna%20M%C3%BCller\\Vertrag%20Schmidt.docx', external: true },
      { id: 'rIdL2', type: 'hyperlink', target: 'mailto:a@example.com?subject=Termin%20mit%20Anna%20Schmidt', external: true },
    ]);
    const segs = await collectSegments(docxHandler, input);
    expect(segs.map((s) => s.text)).toContain('file:///C:\\Users\\Anna Müller\\Vertrag Schmidt.docx');
    expect(segs.filter((s) => s.text === 'mailto:a@example.com?subject=Termin mit Anna Schmidt')).toHaveLength(2);
    const { output } = await rewriteWith(docxHandler, input, { 'Anna Müller': 'Ida Roth', Schmidt: 'Wagner', 'Anna Schmidt': 'Petra Grün' });
    const r = partText(output, 'word/_rels/document.xml.rels')!;
    expect(r).toContain('Target="file:///C:\\Users\\Ida%20Roth\\Vertrag%20Wagner.docx"');
    expect(r).toContain('Target="mailto:a@example.com?subject=Termin%20mit%20Petra%20Gr%C3%BCn"');
    expect(partText(output, 'docProps/app.xml')).toContain('subject=Termin%20mit%20Petra%20Gr%C3%BCn');
    // a malformed escape stays as it was
    // a Latin-1 escape reads as Latin-1, a malformed one stays as it was
    const odd = mini('', {}, [{ id: 'rIdL1', type: 'hyperlink', target: 'file:///M%FCller%20Schmidt%2G', external: true }]);
    expect((await collectSegments(docxHandler, odd)).map((s) => s.text)).toContain('file:///Müller Schmidt%2G');
    expect(partText((await rewriteWith(docxHandler, odd, { Schmidt: 'Wagner' })).output, 'word/_rels/document.xml.rels')).toContain('Target="file:///M%FCller%20Wagner%2G"');
  });

  it('masks the signer of a signature line', async () => {
    const input = mini(`<w:p><w:r><w:pict><v:shape id="s1"><o:signatureline ${O} v:ext="edit" id="{1}" o:suggestedsigner="Anna Schmidt" o:suggestedsigner2="Leiterin" o:suggestedsigneremail="anna.schmidt@example.com" o:signinginstructions="Bitte Anna Schmidt unterschreiben" issignatureline="t"/></v:shape></w:pict></w:r></w:p>`);
    const segs = await collectSegments(docxHandler, input);
    for (const t of ['Anna Schmidt', 'Leiterin', 'anna.schmidt@example.com', 'Bitte Anna Schmidt unterschreiben']) expect(one(segs, (s) => s.text === t).ctx.kind).toBe('author');
    const { output } = await rewriteWith(docxHandler, input, NAMES);
    expect(allText(output)).not.toMatch(/Anna|Schmidt/);
  });

  it('masks smart tag values, editing permissions, WordArt and building block names', async () => {
    const input = mini(
      '<w:p><w:smartTag w:uri="urn:schemas-microsoft-com:office:smarttags" w:element="PersonName"><w:smartTagPr><w:attr w:name="ProductID" w:val="Anna Schmidt"/></w:smartTagPr><w:r><w:t>Anna</w:t></w:r></w:smartTag></w:p>' +
        '<w:p><w:permStart w:id="1" w:ed="clara.vogel@example.com"/><w:r><w:t>frei</w:t></w:r><w:permEnd w:id="1"/></w:p>' +
        '<w:p><w:r><w:pict><v:shape id="w1"><v:textpath style="font-family:Arial" string="Bernd Huber"/></v:shape></w:pict></w:r></w:p>',
      {
        'word/glossary/document.xml': hdr('w:glossaryDocument', '<w:docParts><w:docPart><w:docPartPr><w:name w:val="Gruß Dieter Lang"/><w:description w:val="Unterschrift von Dieter Lang"/></w:docPartPr><w:docPartBody><w:p/></w:docPartBody></w:docPart></w:docParts>'),
      },
      [{ id: 'rIdGloss', type: 'glossaryDocument', target: 'glossary/document.xml' }],
    );
    const segs = await collectSegments(docxHandler, input);
    expect(one(segs, (s) => s.text === 'clara.vogel@example.com').ctx.kind).toBe('author');
    for (const t of ['Anna Schmidt', 'Bernd Huber', 'Gruß Dieter Lang', 'Unterschrift von Dieter Lang']) one(segs, (s) => s.text === t);
    const { output } = await rewriteWith(docxHandler, input, NAMES);
    expect(allText(output)).not.toMatch(/Anna|Schmidt|clara|Bernd|Huber|Dieter|Lang/);
    // a style keeps its name
    const styled = mini('', { 'word/styles.xml': hdr('w:styles', '<w:style w:styleId="Anna"><w:name w:val="Anna"/></w:style>') }, [{ id: 'rIdS', type: 'styles', target: 'styles.xml' }]);
    expect(partText((await rewriteWith(docxHandler, styled, NAMES)).output, 'word/styles.xml')).toContain('<w:name w:val="Anna"/>');
  });

  it('masks the names of a theme, its colours and fonts', async () => {
    const theme = `${XML_DECL}<a:theme xmlns:a="${NS.a}" name="Huber GmbH"><a:themeElements><a:clrScheme name="Huber Farben"/><a:fontScheme name="Huber Schrift"><a:majorFont><a:latin typeface="Huber Sans"/></a:majorFont></a:fontScheme><a:fmtScheme name="Office"/></a:themeElements></a:theme>`;
    const input = mini('', { 'word/theme/theme1.xml': theme }, [{ id: 'rIdT', type: 'theme', target: 'theme/theme1.xml' }]);
    const { output } = await rewriteWith(docxHandler, input, { Huber: 'Kern' });
    const t = partText(output, 'word/theme/theme1.xml')!;
    expect(t).toContain('name="Kern GmbH"');
    expect(t).toContain('<a:clrScheme name="Kern Farben"/>');
    expect(t).toContain('<a:fontScheme name="Kern Schrift">');
    // a font is not a name
    expect(t).toContain('typeface="Huber Sans"');
  });
});
