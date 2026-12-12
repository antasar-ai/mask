import { describe, expect, it } from 'vitest';
import type { Rewrite, Segment } from '../types.ts';
import { xlsxHandler } from './xlsx.ts';
import { HandlerRegistry } from './registry.ts';
import { collectSegments, rewriteWith } from '../testing.ts';
import { buildXlsx } from './ooxml/fixtures-xlsx.ts';
import { allText, APP, NS, partText, rels, XML_DECL } from './ooxml/testkit.ts';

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
  Müller: 'Kaiser',
  Notiz: 'Bemerkung',
  'anna.schmidt': 'petra.wagner',
  'erich.brandt': 'jan.sommer',
};
const OLD = ['Anna', 'Schmidt', 'Bernd', 'Huber', 'Clara', 'Vogel', 'Dieter', 'Lang', 'Erich', 'Brandt', 'Müller', 'Notiz'];

const reg = new HandlerRegistry([xlsxHandler]);
const writeCtx = () => reg.context('t.xlsx', 'write', () => undefined, () => {});
const one = (segs: Segment[], pred: (s: Segment) => boolean) => {
  const f = segs.filter(pred);
  expect(f.length, `matches for ${pred.toString()}`).toBeGreaterThan(0);
  return f[0]!;
};
const noOld = (text: string) => {
  for (const name of OLD) expect(text).not.toMatch(new RegExp(`(?<![\\p{L}])${name}(?![\\p{L}])`, 'u'));
};

describe('xlsx handler', () => {
  it('emits cells with header, record and value type', async () => {
    const segs = await collectSegments(xlsxHandler, buildXlsx());
    const a1 = one(segs, (s) => s.loc === 'Daten!A1');
    expect(a1.ctx).toMatchObject({ kind: 'header-cell', record: 'Daten!r1' });
    expect(one(segs, (s) => s.loc === 'Daten!A2').ctx).toMatchObject({ kind: 'cell', field: 'Name', record: 'Daten!r2', valueType: 'string' });
    // the same shared string in another column is scanned with that column's header
    const c2 = one(segs, (s) => s.loc === 'Daten!C2');
    expect(c2.text).toBe('Anna Schmidt');
    expect(c2.ctx.field).toBe('Notiz');
    expect(one(segs, (s) => s.loc === 'Daten!D2').ctx).toMatchObject({ field: 'Telefon', valueType: 'number' });
    expect(one(segs, (s) => s.loc === 'Daten!D2').text).toBe('4915112345678');
    expect(one(segs, (s) => s.loc === 'Daten!D3').ctx.valueType).toBe('date');
    expect(one(segs, (s) => s.loc === 'Daten!D1').ctx.kind).toBe('header-cell');
    expect(one(segs, (s) => s.loc === 'Daten!A3').text).toBe('Bernd Huber');
    expect(one(segs, (s) => s.loc === 'Daten!B3').ctx.valueType).toBe('formula');
    expect(one(segs, (s) => s.loc === 'Daten!C3#f0')).toMatchObject({ text: 'Erich Brandt', ctx: { kind: 'text', field: 'formula' } });
    one(segs, (s) => s.loc === 'xl/sharedStrings.xml#si6' && s.text === 'Erich Brandt');
    one(segs, (s) => s.loc === 'Team Müller!A1' && s.text === 'Clara Vogel');
    const sheetName = one(segs, (s) => s.ctx.kind === 'subject' && s.text === 'Team Müller');
    expect(sheetName.ctx.limits).toEqual({ maxLength: 31, forbidden: '[]:*?/\\' });
    one(segs, (s) => s.text === 'Hallo Anna Schmidt' && s.ctx.field === 'formula');
    one(segs, (s) => s.ctx.kind === 'author' && s.ctx.field === 'userName' && s.text === 'Anna Schmidt');
    one(segs, (s) => s.ctx.field === 'oddHeader' && s.text === '&LAnna Schmidt');
    one(segs, (s) => s.ctx.field === 'display' && s.text === 'Anna Schmidt');
    // comments, notes, threaded comments and persons
    one(segs, (s) => s.loc.startsWith('xl/comments1.xml') && s.ctx.kind === 'author' && s.text === 'Clara Vogel');
    one(segs, (s) => s.loc.startsWith('xl/comments1.xml') && s.text === 'Clara Vogel:Bitte Anna Schmidt anrufen');
    one(segs, (s) => s.loc.startsWith('xl/drawings/vmlDrawing1.vml') && s.text === 'Bernd Huber');
    one(segs, (s) => s.loc.startsWith('xl/threadedComments/') && s.text === '@Erich Brandt bitte prüfen');
    one(segs, (s) => s.ctx.field === 'displayName' && s.ctx.kind === 'author' && s.text === 'Erich Brandt');
    one(segs, (s) => s.ctx.field === 'userId' && s.text === 'erich.brandt@example.com');
    // tables, pivots, external links, connections, drawings, charts
    one(segs, (s) => s.ctx.field === 'filter' && s.text === 'Anna Schmidt');
    one(segs, (s) => s.loc.includes('pivotCacheDefinition') && s.ctx.kind === 'header-cell' && s.text === 'Name');
    expect(one(segs, (s) => s.loc.includes('pivotCacheDefinition') && s.text === 'Clara Vogel').ctx).toMatchObject({ kind: 'cell', field: 'Name' });
    one(segs, (s) => s.ctx.field === 'refreshedBy' && s.text === 'Bernd Huber');
    expect(one(segs, (s) => s.loc.includes('pivotCacheRecords') && s.text === 'Dieter Lang').ctx).toMatchObject({ kind: 'cell', field: 'Name' });
    one(segs, (s) => s.ctx.field === 'externalLinkPath' && s.text.includes('\\Users\\Brandt\\'));
    one(segs, (s) => s.loc.startsWith('xl/externalLinks/externalLink1.xml') && s.ctx.kind === 'subject' && s.text === 'Müller');
    one(segs, (s) => s.loc.startsWith('xl/externalLinks/externalLink1.xml') && s.ctx.kind === 'cell' && s.text === 'Erich Brandt');
    one(segs, (s) => s.ctx.field === 'connection' && s.text.includes('UID=Brandt'));
    one(segs, (s) => s.ctx.field === 'name' && s.text === 'Abfrage Anna Schmidt');
    one(segs, (s) => s.loc.startsWith('xl/drawings/drawing1.xml') && s.text === 'Rückruf Dieter Lang');
    one(segs, (s) => s.ctx.field === 'descr' && s.text === 'Notiz von Clara Vogel');
    one(segs, (s) => s.loc.startsWith('xl/charts/chart1.xml') && s.text === 'Clara Vogel');
    one(segs, (s) => s.ctx.kind === 'metadata' && s.ctx.field === 'dc:creator' && s.text === 'Anna Schmidt');
    one(segs, (s) => s.ctx.kind === 'metadata' && s.ctx.field === 'TitlesOfParts' && s.text === 'Team Müller');
    expect(segs.some((s) => s.text.includes('PLANTED'))).toBe(false);
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('rewrites shared strings once in write mode, at the first cell that uses them', async () => {
    const seen: Segment[] = [];
    const rewrite: Rewrite = (s) => {
      seen.push(s);
      return undefined;
    };
    await xlsxHandler.process(buildXlsx(), reg.context('t', 'write', rewrite, () => {}));
    const anna = seen.filter((s) => s.text === 'Anna Schmidt' && s.ctx.valueType === 'string' && s.ctx.kind === 'cell');
    expect(anna.map((s) => s.loc)).toEqual(['Daten!A2']);
    const scanLocs = new Set((await collectSegments(xlsxHandler, buildXlsx())).map((s) => s.loc));
    for (const s of seen) expect(scanLocs.has(s.loc), s.loc).toBe(true);
  });

  it('replaces names, renames sheets with their references and keeps table columns in step', async () => {
    const { output } = await rewriteWith(xlsxHandler, buildXlsx(), NAMES);
    const v = await xlsxHandler.verify(output, writeCtx());
    expect(v.problems).toEqual([]);
    const after = await collectSegments(xlsxHandler, output);
    for (const s of after) noOld(s.text);
    noOld(allText(output));
    const wb = partText(output, 'xl/workbook.xml')!;
    expect(wb).toContain('name="Team Kaiser"');
    expect(wb).toContain("'Team Kaiser'!$A$1:$A$2");
    expect(wb).toContain('"Hallo Petra Wagner"');
    const s1 = partText(output, 'xl/worksheets/sheet1.xml')!;
    expect(s1).toContain("<f>'Team Kaiser'!A1</f>");
    expect(s1).toContain('location="\'Team Kaiser\'!A1"');
    expect(s1).toContain('<f>SUM(Tabelle1[Bemerkung])</f>');
    expect(s1).toContain('IF(A3="Jan Sommer","ja","nein")');
    expect(partText(output, 'xl/worksheets/sheet2.xml')).toContain('<f>[1]Kaiser!A1</f>');
    expect(partText(output, 'xl/tables/table1.xml')).toContain('name="Bemerkung"');
    expect(partText(output, 'xl/pivotCache/pivotCacheDefinition1.xml')).toContain('sheet="Team Kaiser"');
    expect(partText(output, 'xl/charts/chart1.xml')).toContain("<c:f>'Team Kaiser'!$A$1:$A$2</c:f>");
    expect(partText(output, 'docProps/app.xml')).toContain('<vt:lpstr>Team Kaiser</vt:lpstr>');
    const tc = partText(output, 'xl/threadedComments/threadedComment1.xml')!;
    expect(tc).toContain('<text>@Jan Sommer bitte prüfen</text>');
    expect(tc).toContain('startIndex="0" length="11"');
    const sst = partText(output, 'xl/sharedStrings.xml')!;
    expect(sst).toContain('count="7" uniqueCount="7"');
    expect(sst.match(/<si>/g)!.length).toBe(7);
    expect(sst).toContain('<r><t xml:space="preserve">Uwe </t></r><r><rPr><b/></rPr><t>Kern</t></r>');
  });

  it('keeps numbers numeric and turns non-numeric replacements into strings', async () => {
    const rewrite: Rewrite = (s) => {
      if (s.loc === 'Daten!D2') return [{ start: 0, end: s.text.length, text: '491700000000' }];
      if (s.loc === 'Daten!D3') return [{ start: 0, end: s.text.length, text: 'n/a' }];
      return undefined;
    };
    const out = await xlsxHandler.process(buildXlsx({ droppable: false }), reg.context('t', 'write', rewrite, () => {}));
    const s1 = partText(out, 'xl/worksheets/sheet1.xml')!;
    expect(s1).toContain('<c r="D2"><v>491700000000</v></c>');
    expect(s1).toContain('<c r="D3" s="1" t="inlineStr"><is><t xml:space="preserve">n/a</t></is></c>');
    expect((await xlsxHandler.verify(out, writeCtx())).problems).toEqual([]);
  });

  it('makes renamed sheets valid and unique', async () => {
    const rewrite: Rewrite = (s) => (s.ctx.kind === 'subject' && s.loc.startsWith('xl/workbook.xml') ? [{ start: 0, end: s.text.length, text: s.text === 'Daten' ? 'A/B' : 'A_B' }] : undefined);
    const out = await xlsxHandler.process(buildXlsx({ droppable: false }), reg.context('t', 'write', rewrite, () => {}));
    const wb = partText(out, 'xl/workbook.xml')!;
    expect(wb).toContain('name="A_B"');
    expect(wb).toContain('name="A_B (2)"');
    expect(partText(out, 'xl/worksheets/sheet2.xml')).toContain('<f>A_B!A2</f>');
  });

  it('keeps the rewrite of a title that names a sheet that does not exist', async () => {
    const extra = { 'docProps/app.xml': APP({}, ['Daten', 'Team Müller', "'Alt Brandt'!Print_Area"]) };
    const { output } = await rewriteWith(xlsxHandler, buildXlsx({ droppable: false, extra }), NAMES);
    const app = partText(output, 'docProps/app.xml')!;
    expect(app).toContain('<vt:lpstr>Team Kaiser</vt:lpstr>');
    expect(app).toContain("<vt:lpstr>'Alt Sommer'!Print_Area</vt:lpstr>");
  });

  it('replaces names in the newer x14 filter of a column', async () => {
    const { unzipSync, zipSync, strFromU8, strToU8 } = await import('fflate');
    const files = unzipSync(buildXlsx());
    const x14 = '<autoFilter ref="A1:C4"><filterColumn colId="0"><extLst><ext uri="{0}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:filters><x14:filter val="Bernd Huber"/></x14:filters></ext></extLst></filterColumn></autoFilter>';
    files['xl/worksheets/sheet1.xml'] = strToU8(strFromU8(files['xl/worksheets/sheet1.xml']!).replace('</sheetData>', `</sheetData>${x14}`));
    const { output } = await rewriteWith(xlsxHandler, zipSync(files), NAMES);
    expect(partText(output, 'xl/worksheets/sheet1.xml')).toContain('<x14:filter val="Uwe Kern"/>');
  });

  it('writes the same parts when nothing changes', async () => {
    const { unzipSync } = await import('fflate');
    const input = buildXlsx({ droppable: false });
    const { output } = await rewriteWith(xlsxHandler, input, {});
    expect(unzipSync(output)).toEqual(unzipSync(input));
  });

  describe('planted leaks in dropped parts', () => {
    const cases: [string, string][] = [
      ['docProps/custom.xml', 'PLANTED-CUSTOM'],
      ['docProps/thumbnail.jpeg', 'PLANTED-THUMB'],
      ['customXml/item1.xml', 'PLANTED-CUSTOMXML'],
      ['xl/printerSettings/printerSettings1.bin', 'PLANTED-PRINTER'],
      ['xl/customProperty1.bin', 'PLANTED-SHEETPROP'],
    ];
    for (const [part, planted] of cases) {
      it(`removes ${planted} (${part})`, async () => {
        const input = buildXlsx();
        expect(allText(input)).toContain(planted);
        const { output } = await rewriteWith(xlsxHandler, input, {});
        expect(allText(output)).not.toContain(planted);
        expect(partText(output, part)).toBeUndefined();
        expect((await xlsxHandler.verify(output, writeCtx())).problems).toEqual([]);
      });
    }
    it('removes references to dropped parts from the sheet', async () => {
      const { output } = await rewriteWith(xlsxHandler, buildXlsx(), {});
      const s1 = partText(output, 'xl/worksheets/sheet1.xml')!;
      expect(s1).toContain('<pageSetup paperSize="9" orientation="portrait"/>');
      expect(s1).not.toContain('customProperties');
      expect(s1).not.toContain('rIdPs');
    });
  });

  it('verify checks shared string indices', async () => {
    const bad = buildXlsx({ droppable: false, extra: { 'xl/worksheets/sheet2.xml': partText(buildXlsx({ droppable: false }), 'xl/worksheets/sheet2.xml')!.replace('<row r="1">', '<row r="9"><c r="A9" t="s"><v>99</v></c></row><row r="1">') } });
    expect((await xlsxHandler.verify(bad, writeCtx())).problems.join()).toContain('shared string index 99');
  });
});

describe('places a workbook keeps names in', () => {
  /** The test workbook with parts edited: each entry replaces one string in one part. */
  const edited = async (edits: Record<string, [string, string][]>, extra: Record<string, string> = {}) => {
    const { unzipSync, zipSync, strFromU8, strToU8 } = await import('fflate');
    const files = unzipSync(buildXlsx({ droppable: false }));
    for (const [part, list] of Object.entries(edits)) {
      let s = strFromU8(files[part]!);
      for (const [from, to] of list) {
        expect(s, `${part}: ${from}`).toContain(from);
        s = s.replace(from, to);
      }
      files[part] = strToU8(s);
    }
    for (const [part, s] of Object.entries(extra)) files[part] = strToU8(s);
    return zipSync(files);
  };

  it('renames sheets in drawing links, newer chart ranges and conditional formats', async () => {
    const C15 = 'xmlns:c15="http://schemas.microsoft.com/office/drawing/2012/chart"';
    const input = await edited(
      {
        'xl/drawings/drawing1.xml': [['descr="Notiz von Clara Vogel"/>', 'descr="Notiz von Clara Vogel"><a:hlinkClick r:id="rIdH"/></xdr:cNvPr>']],
        'xl/charts/chart1.xml': [
          ['<c:chartSpace ', `<c:chartSpace ${C15} `],
          ['<c:strRef>', "<c:strRef><c:extLst><c:ext uri=\"{02D57815-91ED-43cb-92C2-25804820EDAC}\"><c15:fullRef><c15:sqref>'Team Müller'!$A$1:$A$9</c15:sqref></c15:fullRef></c:ext></c:extLst>"],
          ['</c:cat>', "</c:cat><c:extLst><c:ext uri=\"{02D57815-91ED-43cb-92C2-25804820EDAC}\"><c15:datalabelsRange><c15:f>'Team Müller'!$B$1:$B$2</c15:f></c15:datalabelsRange></c:ext></c:extLst>"],
        ],
        'xl/worksheets/sheet1.xml': [['</sheetData>', '</sheetData><conditionalFormatting sqref="A1:A9"><cfRule type="containsText" dxfId="0" priority="1" operator="containsText" text="Anna Schmidt"><formula>NOT(ISERROR(SEARCH("Anna Schmidt",A1)))</formula></cfRule></conditionalFormatting>']],
      },
      { 'xl/drawings/_rels/drawing1.xml.rels': rels([{ id: 'rId1', type: 'chart', target: '../charts/chart1.xml' }, { id: 'rIdH', type: 'hyperlink', target: "#'Team Müller'!A1" }]) },
    );
    const { output } = await rewriteWith(xlsxHandler, input, NAMES);
    expect(partText(output, 'xl/drawings/_rels/drawing1.xml.rels')).toContain(`Target="#'Team Kaiser'!A1"`);
    const chart = partText(output, 'xl/charts/chart1.xml')!;
    expect(chart).toContain("<c15:sqref>'Team Kaiser'!$A$1:$A$9</c15:sqref>");
    expect(chart).toContain("<c15:f>'Team Kaiser'!$B$1:$B$2</c15:f>");
    const s1 = partText(output, 'xl/worksheets/sheet1.xml')!;
    expect(s1).toContain('text="Petra Wagner"');
    expect(s1).toContain('SEARCH("Petra Wagner",A1)');
    noOld(allText(output));
    expect((await xlsxHandler.verify(output, writeCtx())).problems).toEqual([]);
  });

  it('masks names in number formats and cell styles, not built-in style names', async () => {
    const styles = `${XML_DECL}<styleSheet xmlns="${NS.x}"><numFmts count="2"><numFmt numFmtId="164" formatCode="#,##0 &quot;Huber GmbH&quot;"/><numFmt numFmtId="165" formatCode="dd.mm.yyyy"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs><cellStyles count="2"><cellStyle name="Normal" xfId="0" builtinId="0"/><cellStyle name="Anna Schmidt" xfId="0"/></cellStyles></styleSheet>`;
    const input = await edited({}, { 'xl/styles.xml': styles });
    const segs = await collectSegments(xlsxHandler, input);
    one(segs, (s) => s.text === 'Huber GmbH' && s.loc.startsWith('xl/styles.xml'));
    one(segs, (s) => s.text === 'Anna Schmidt' && s.loc.startsWith('xl/styles.xml'));
    expect(segs.some((s) => s.text === 'Normal')).toBe(false);
    const { output } = await rewriteWith(xlsxHandler, input, { ...NAMES, Normal: 'Anders' });
    const st = partText(output, 'xl/styles.xml')!;
    expect(st).toContain('formatCode="#,##0 &quot;Kern GmbH&quot;"');
    expect(st).toContain('<cellStyle name="Petra Wagner" xfId="0"/>');
    expect(st).toContain('<cellStyle name="Normal" xfId="0" builtinId="0"/>');
  });

  it('carries a masked column name that is not a header cell into formulas', async () => {
    const input = await edited({
      'xl/tables/table1.xml': [['name="Telefon"', 'name="Dieter Lang"']],
      'xl/worksheets/sheet1.xml': [['SUM(Tabelle1[Notiz])', 'SUM(Tabelle1[Dieter Lang])']],
    });
    const { output } = await rewriteWith(xlsxHandler, input, NAMES);
    expect(partText(output, 'xl/tables/table1.xml')).toContain('name="Olaf Bach"');
    expect(partText(output, 'xl/worksheets/sheet1.xml')).toContain('SUM(Tabelle1[Olaf Bach])');
  });

  it('drops the phonetic reading of a string it masks', async () => {
    const input = await edited({
      'xl/sharedStrings.xml': [['<si><t>Anna Schmidt</t></si>', '<si><t>Anna Schmidt</t><rPh sb="5" eb="12"><t>Schmidt</t></rPh><phoneticPr fontId="1"/></si>']],
      'xl/worksheets/sheet2.xml': [['<is><t>Clara Vogel</t></is>', '<is><t>Clara Vogel</t><rPh sb="0" eb="5"><t>Vogel</t></rPh></is>']],
    });
    const { output } = await rewriteWith(xlsxHandler, input, NAMES);
    noOld(allText(output));
    expect(partText(output, 'xl/sharedStrings.xml')).toContain('<si><t>Petra Wagner</t><phoneticPr fontId="1"/></si>');
  });

  it('keeps a word split across runs of a note box together', async () => {
    const input = await edited({ 'xl/drawings/vmlDrawing1.vml': [['<div style="text-align:left">Bernd Huber</div>', '<div style="text-align:left"><font face="Tahoma">Bernd </font><font face="Tahoma">Hu</font><font>ber</font></div><div>Zeile</div>']] });
    const segs = await collectSegments(xlsxHandler, input);
    one(segs, (s) => s.text === 'Bernd Huber\nZeile');
    const { output } = await rewriteWith(xlsxHandler, input, NAMES);
    expect(partText(output, 'xl/drawings/vmlDrawing1.vml')).not.toMatch(/Bernd|Hu<\/font>/);
  });
});
