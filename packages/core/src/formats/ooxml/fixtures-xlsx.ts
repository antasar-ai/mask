// A workbook with names in every place the Excel handler reads, for tests.

import { APP, contentTypes, CORE, CT, CUSTOM_PROPS, NS, rels, XML_DECL, zipParts } from './testkit.ts';

const X = `xmlns="${NS.x}" xmlns:r="${NS.r}"`;
const ST = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const TC = 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';

export interface XlsxOptions {
  droppable?: boolean;
  extra?: Record<string, string | Uint8Array>;
}

export function buildXlsx(opts: XlsxOptions = {}): Uint8Array {
  const droppable = opts.droppable ?? true;
  const overrides: Record<string, string> = {
    'xl/workbook.xml': `${ST}.sheet.main+xml`,
    'xl/worksheets/sheet1.xml': `${ST}.worksheet+xml`,
    'xl/worksheets/sheet2.xml': `${ST}.worksheet+xml`,
    'xl/sharedStrings.xml': `${ST}.sharedStrings+xml`,
    'xl/styles.xml': `${ST}.styles+xml`,
    'xl/comments1.xml': `${ST}.comments+xml`,
    'xl/threadedComments/threadedComment1.xml': 'application/vnd.ms-excel.threadedcomments+xml',
    'xl/persons/person.xml': 'application/vnd.ms-excel.person+xml',
    'xl/tables/table1.xml': `${ST}.table+xml`,
    'xl/pivotCache/pivotCacheDefinition1.xml': `${ST}.pivotCacheDefinition+xml`,
    'xl/pivotCache/pivotCacheRecords1.xml': `${ST}.pivotCacheRecords+xml`,
    'xl/externalLinks/externalLink1.xml': `${ST}.externalLink+xml`,
    'xl/connections.xml': `${ST}.connections+xml`,
    'xl/drawings/drawing1.xml': 'application/vnd.openxmlformats-officedocument.drawing+xml',
    'xl/charts/chart1.xml': CT.chart,
    'docProps/core.xml': CT.core,
    'docProps/app.xml': CT.app,
  };
  const rootRels = [
    { id: 'rId1', type: 'officeDocument', target: 'xl/workbook.xml' },
    { id: 'rId2', type: 'core-properties', target: 'docProps/core.xml' },
    { id: 'rId3', type: 'extended-properties', target: 'docProps/app.xml' },
  ];
  const wbRels = [
    { id: 'rId1', type: 'worksheet', target: 'worksheets/sheet1.xml' },
    { id: 'rId2', type: 'worksheet', target: 'worksheets/sheet2.xml' },
    { id: 'rId3', type: 'sharedStrings', target: 'sharedStrings.xml' },
    { id: 'rId4', type: 'styles', target: 'styles.xml' },
    { id: 'rIdExt', type: 'externalLink', target: 'externalLinks/externalLink1.xml' },
    { id: 'rIdPC', type: 'pivotCacheDefinition', target: 'pivotCache/pivotCacheDefinition1.xml' },
    { id: 'rIdCon', type: 'connections', target: 'connections.xml' },
    { id: 'rIdPer', type: 'http://schemas.microsoft.com/office/2017/10/relationships/person', target: 'persons/person.xml' },
  ];
  const sheet1Rels = [
    { id: 'rIdT1', type: 'table', target: '../tables/table1.xml' },
    { id: 'rIdCm', type: 'comments', target: '../comments1.xml' },
    { id: 'rIdVml', type: 'vmlDrawing', target: '../drawings/vmlDrawing1.vml' },
    { id: 'rIdTc', type: 'http://schemas.microsoft.com/office/2017/10/relationships/threadedComment', target: '../threadedComments/threadedComment1.xml' },
  ];
  const parts: Record<string, string | Uint8Array> = {};
  let sheet1Extra = '';
  let sheet1Tail = '';
  if (droppable) {
    overrides['docProps/custom.xml'] = CT.custom;
    rootRels.push({ id: 'rId4', type: 'custom-properties', target: 'docProps/custom.xml' });
    rootRels.push({ id: 'rId5', type: 'thumbnail', target: 'docProps/thumbnail.jpeg' });
    wbRels.push({ id: 'rIdCx', type: 'customXml', target: '../customXml/item1.xml' });
    sheet1Rels.push({ id: 'rIdPs', type: 'printerSettings', target: '../printerSettings/printerSettings1.bin' });
    sheet1Rels.push({ id: 'rIdCp', type: 'customProperty', target: '../customProperty1.bin' });
    sheet1Extra = '<pageSetup paperSize="9" orientation="portrait" r:id="rIdPs"/>';
    sheet1Tail = '<customProperties><customPr name="Owner" r:id="rIdCp"/></customProperties>';
    parts['docProps/custom.xml'] = CUSTOM_PROPS('Owner', 'PLANTED-CUSTOM');
    parts['docProps/thumbnail.jpeg'] = new TextEncoder().encode('JFIF PLANTED-THUMB');
    parts['customXml/item1.xml'] = `${XML_DECL}<root>PLANTED-CUSTOMXML</root>`;
    parts['xl/printerSettings/printerSettings1.bin'] = new TextEncoder().encode('PLANTED-PRINTER');
    parts['xl/customProperty1.bin'] = new TextEncoder().encode('P\0L\0A\0N\0T\0E\0D\0 PLANTED-SHEETPROP');
  }
  const sheet1 =
    `${XML_DECL}<worksheet ${X}><sheetData>` +
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>5</v></c><c r="D1" t="inlineStr"><is><t>Telefon</t></is></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>2</v></c><c r="D2"><v>4915112345678</v></c></row>' +
    '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3" t="str"><f>"Dieter"&amp;" Lang"</f><v>Dieter Lang</v></c><c r="C3" t="str"><f>IF(A3="Erich Brandt","ja","nein")</f><v>nein</v></c><c r="D3" s="1"><v>45000</v></c></row>' +
    '<row r="4"><c r="A4" t="str"><f>\'Team Müller\'!A1</f><v>Clara Vogel</v></c><c r="B4"><f>SUM(Tabelle1[Notiz])</f><v>0</v></c></row>' +
    '</sheetData>' +
    '<hyperlinks><hyperlink ref="A2" location="\'Team Müller\'!A1" display="Anna Schmidt"/></hyperlinks>' +
    sheet1Extra +
    '<headerFooter><oddHeader>&amp;LAnna Schmidt</oddHeader></headerFooter>' +
    sheet1Tail +
    '<legacyDrawing r:id="rIdVml"/><tableParts count="1"><tablePart r:id="rIdT1"/></tableParts></worksheet>';
  const sheet2 =
    `${XML_DECL}<worksheet ${X}><sheetData>` +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>Clara Vogel</t></is></c></row>' +
    '<row r="2"><c r="A2" t="str"><f>Daten!A2</f><v>Anna Schmidt</v></c></row>' +
    '<row r="3"><c r="A3" t="str"><f>[1]Müller!A1</f><v>Erich Brandt</v></c></row>' +
    '</sheetData><drawing r:id="rIdDr"/></worksheet>';
  const sst =
    `${XML_DECL}<sst xmlns="${NS.x}" count="7" uniqueCount="7">` +
    '<si><t>Name</t></si><si><t>E-Mail</t></si><si><t>Anna Schmidt</t></si>' +
    '<si><r><t xml:space="preserve">Bernd </t></r><r><rPr><b/></rPr><t>Huber</t></r></si>' +
    '<si><t>anna.schmidt@example.com</t></si><si><t>Notiz</t></si><si><t>Erich Brandt</t></si></sst>';
  return zipParts({
    '[Content_Types].xml': contentTypes(overrides),
    '_rels/.rels': rels(rootRels),
    'docProps/core.xml': CORE({ 'dc:creator': 'Anna Schmidt', 'cp:lastModifiedBy': 'Bernd Huber' }),
    'docProps/app.xml': APP({ Company: 'Huber GmbH' }, ['Daten', 'Team Müller', 'Bereich']),
    'xl/_rels/workbook.xml.rels': rels(wbRels),
    'xl/workbook.xml':
      `${XML_DECL}<workbook ${X}><fileSharing userName="Anna Schmidt"/><sheets><sheet name="Daten" sheetId="1" r:id="rId1"/><sheet name="Team Müller" sheetId="2" r:id="rId2"/></sheets>` +
      '<externalReferences><externalReference r:id="rIdExt"/></externalReferences>' +
      '<definedNames><definedName name="Bereich">\'Team Müller\'!$A$1:$A$2</definedName><definedName name="Gruss">"Hallo Anna Schmidt"</definedName></definedNames>' +
      '<pivotCaches><pivotCache cacheId="1" r:id="rIdPC"/></pivotCaches></workbook>',
    'xl/styles.xml': `${XML_DECL}<styleSheet xmlns="${NS.x}"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    'xl/sharedStrings.xml': sst,
    'xl/worksheets/sheet1.xml': sheet1,
    'xl/worksheets/sheet2.xml': sheet2,
    'xl/worksheets/_rels/sheet1.xml.rels': rels(sheet1Rels),
    'xl/worksheets/_rels/sheet2.xml.rels': rels([{ id: 'rIdDr', type: 'drawing', target: '../drawings/drawing1.xml' }]),
    'xl/comments1.xml': `${XML_DECL}<comments xmlns="${NS.x}"><authors><author>Clara Vogel</author></authors><commentList><comment ref="B2" authorId="0"><text><r><rPr><b/></rPr><t>Clara Vogel:</t></r><r><t xml:space="preserve">Bitte Anna Schmidt anrufen</t></r></text></comment></commentList></comments>`,
    'xl/drawings/vmlDrawing1.vml': '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shape id="_x0000_s1025" type="#_x0000_t202"><v:textbox><div style="text-align:left">Bernd Huber</div></v:textbox><x:ClientData ObjectType="Note"><x:Row>1</x:Row><x:Column>1</x:Column></x:ClientData></v:shape></xml>',
    'xl/threadedComments/threadedComment1.xml': `${XML_DECL}<ThreadedComments xmlns="${TC}"><threadedComment ref="A2" dT="2024-01-01T00:00:00.00" personId="{P1}" id="{T1}"><text>@Erich Brandt bitte prüfen</text><mentions><mention mentionpersonId="{P1}" mentionId="{M1}" startIndex="0" length="13"/></mentions></threadedComment></ThreadedComments>`,
    'xl/persons/person.xml': `${XML_DECL}<personList xmlns="${TC}"><person displayName="Erich Brandt" id="{P1}" userId="erich.brandt@example.com" providerId="AD"/></personList>`,
    'xl/tables/table1.xml': `${XML_DECL}<table xmlns="${NS.x}" id="1" name="Tabelle1" displayName="Tabelle1" ref="A1:D3" totalsRowShown="0"><autoFilter ref="A1:D3"><filterColumn colId="0"><filters><filter val="Anna Schmidt"/></filters></filterColumn></autoFilter><tableColumns count="4"><tableColumn id="1" name="Name"/><tableColumn id="2" name="E-Mail"/><tableColumn id="3" name="Notiz"/><tableColumn id="4" name="Telefon"/></tableColumns></table>`,
    'xl/pivotCache/pivotCacheDefinition1.xml': `${XML_DECL}<pivotCacheDefinition ${X} r:id="rId1" refreshedBy="Bernd Huber" recordCount="1"><cacheSource type="worksheet"><worksheetSource ref="A1:A2" sheet="Team Müller"/></cacheSource><cacheFields count="1"><cacheField name="Name" numFmtId="0"><sharedItems><s v="Clara Vogel"/></sharedItems></cacheField></cacheFields></pivotCacheDefinition>`,
    'xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels': rels([{ id: 'rId1', type: 'pivotCacheRecords', target: 'pivotCacheRecords1.xml' }]),
    'xl/pivotCache/pivotCacheRecords1.xml': `${XML_DECL}<pivotCacheRecords xmlns="${NS.x}" count="1"><r><s v="Dieter Lang"/></r></pivotCacheRecords>`,
    'xl/externalLinks/externalLink1.xml': `${XML_DECL}<externalLink ${X}><externalBook r:id="rId1"><sheetNames><sheetName val="Müller"/></sheetNames><sheetDataSet><sheetData sheetId="0"><row r="1"><cell r="A1" t="str"><v>Erich Brandt</v></cell></row></sheetData></sheetDataSet></externalBook></externalLink>`,
    'xl/externalLinks/_rels/externalLink1.xml.rels': rels([{ id: 'rId1', type: 'externalLinkPath', target: 'file:///C:\\Users\\Brandt\\Documents\\Budget.xlsx', external: true }]),
    'xl/connections.xml': `${XML_DECL}<connections xmlns="${NS.x}"><connection id="1" name="Abfrage Anna Schmidt" type="1" refreshedVersion="6"><dbPr connection="DSN=x;UID=Brandt;Data Source=C:\\Users\\Brandt\\db.accdb" command="SELECT * FROM t"/></connection></connections>`,
    'xl/drawings/drawing1.xml': `${XML_DECL}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="${NS.a}" xmlns:r="${NS.r}"><xdr:twoCellAnchor><xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="2" name="Textfeld 1" descr="Notiz von Clara Vogel"/><xdr:cNvSpPr txBox="1"/></xdr:nvSpPr><xdr:txBody><a:bodyPr/><a:p><a:r><a:t>Rückruf Dieter Lang</a:t></a:r></a:p></xdr:txBody></xdr:sp></xdr:twoCellAnchor><xdr:twoCellAnchor><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="3" name="Diagramm 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><a:graphic><a:graphicData uri="${NS.c}"><c:chart xmlns:c="${NS.c}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>`,
    'xl/drawings/_rels/drawing1.xml.rels': rels([{ id: 'rId1', type: 'chart', target: '../charts/chart1.xml' }]),
    'xl/charts/chart1.xml': `${XML_DECL}<c:chartSpace xmlns:c="${NS.c}" xmlns:a="${NS.a}"><c:chart><c:plotArea><c:barChart><c:ser><c:cat><c:strRef><c:f>'Team Müller'!$A$1:$A$2</c:f><c:strCache><c:pt idx="0"><c:v>Clara Vogel</c:v></c:pt></c:strCache></c:strRef></c:cat></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`,
    ...parts,
    ...(opts.extra ?? {}),
  });
}
