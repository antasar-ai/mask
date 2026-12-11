import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { colName, parseRef, rewriteFormula, stringLiterals, tokenizeFormula } from './formula.ts';
import { relsPartFor, removeReferences, resolveTarget, sourceOfRels } from './package.ts';
import { DOCX_POLICY, findRule, globToRegExp, isMacroPart, normalizePartName, PPTX_POLICY, XLSX_POLICY } from './policy.ts';
import { distributeEdits, SkipFileError } from '../../types.ts';
import { decodeXstr, encodeXstr, isTextPiece, type Piece, XmlPart } from './xmlpart.ts';
import { ZIP_LIMITS } from '../zipio.ts';
import { crc32, inflateEntry, readZip, writeZip } from './zip.ts';
import { claimSize } from './testkit.ts';

describe('zip', () => {
  it('reads entries in order and writes unchanged entries byte for byte', () => {
    const z = zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'a/b.xml': strToU8('<b>Ä</b>'), 'c.bin': new Uint8Array([1, 2, 3]) }, { level: 6 });
    const entries = readZip(z);
    expect(entries.map((e) => e.name)).toEqual(['[Content_Types].xml', 'a/b.xml', 'c.bin']);
    expect(new TextDecoder().decode(inflateEntry(entries[1]!))).toBe('<b>Ä</b>');
    const again = readZip(writeZip(entries));
    expect(again.map((e) => [e.name, e.crc, e.csize])).toEqual(entries.map((e) => [e.name, e.crc, e.csize]));
    expect(crc32(strToU8('123456789'))).toBe(0xcbf43926);
  });

  it('has the ZIP limits and checks every CRC, with Office reasons', () => {
    const bomb = claimSize(zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'xl/sharedStrings.xml': new Uint8Array(100_000) }, { level: 9 }), ZIP_LIMITS.ratioMinTotal);
    expect(() => readZip(bomb)).toThrow(expect.objectContaining({ reason: 'too-large' }));
    const z = zipSync({ 'a.xml': strToU8('<a>Anna</a>') }, { level: 0 });
    // flip one stored byte: the content no longer matches its CRC
    const at = Buffer.from(z).indexOf('<a>Anna') + 3;
    z[at] = 0x42;
    const err = (() => {
      try {
        inflateEntry(readZip(z)[0]!);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(SkipFileError);
    expect((err as SkipFileError).reason).toBe('corrupt');
  });
});

describe('policy', () => {
  it('matches globs with *, ** and #', () => {
    expect(globToRegExp('ppt/slides/slide#.xml').test('ppt/slides/slide12.xml')).toBe(true);
    expect(globToRegExp('ppt/slides/slide#.xml').test('ppt/slides/slideX.xml')).toBe(false);
    expect(globToRegExp('**/_rels/*.rels').test('_rels/.rels')).toBe(true);
    expect(globToRegExp('**/_rels/*.rels').test('xl/worksheets/_rels/sheet1.xml.rels')).toBe(true);
    expect(globToRegExp('customXml/**').test('customXml/_rels/item1.xml.rels')).toBe(true);
  });

  it('has a rule for the parts Office writes', () => {
    for (const p of ['word/document.xml', 'word/header3.xml', 'word/glossary/footnotes.xml', 'word/media/image1.png', 'word/embeddings/Microsoft_Excel_Worksheet.xlsx'])
      expect(findRule(DOCX_POLICY, p), p).toBeDefined();
    for (const p of ['xl/worksheets/sheet1.xml', 'xl/richData/rdrichvalue.xml', 'xl/metadata.xml', 'xl/threadedComments/threadedComment1.xml', 'xl/pivotCache/pivotCacheRecords1.xml'])
      expect(findRule(XLSX_POLICY, p), p).toBeDefined();
    for (const p of ['ppt/slides/slide3.xml', 'ppt/comments/modernComment_12C_3A2B4C5D.xml', 'ppt/tags/tag7.xml', 'ppt/charts/chart2.xml'])
      expect(findRule(PPTX_POLICY, p), p).toBeDefined();
    expect(findRule(DOCX_POLICY, 'customXml/_rels/item1.xml.rels')?.policy).toBe('drop');
    expect(findRule(XLSX_POLICY, 'xl/model/item.data')).toBeUndefined();
    expect(isMacroPart('xl/vbaProject.bin')).toBe(true);
  });

  it('normalises part names for the inventory', () => {
    expect(normalizePartName('ppt/slides/slide12.xml')).toBe('ppt/slides/slide#.xml');
    expect(normalizePartName('ppt/comments/modernComment_12C_3A2B4C5D.xml')).toBe('ppt/comments/modernComment_#_#.xml');
    expect(normalizePartName('xl/worksheets/_rels/sheet2.xml.rels')).toBe('xl/worksheets/_rels/sheet#.xml.rels');
  });
});

describe('relationships', () => {
  it('resolves targets and rels names', () => {
    expect(resolveTarget('xl/worksheets/sheet1.xml', '../drawings/drawing1.xml')).toBe('xl/drawings/drawing1.xml');
    expect(resolveTarget('', 'word/document.xml')).toBe('word/document.xml');
    expect(resolveTarget('word/document.xml', '/customXml/item1.xml')).toBe('customXml/item1.xml');
    expect(relsPartFor('word/document.xml')).toBe('word/_rels/document.xml.rels');
    expect(relsPartFor('')).toBe('_rels/.rels');
    expect(sourceOfRels('word/_rels/document.xml.rels')).toBe('word/document.xml');
    expect(sourceOfRels('_rels/.rels')).toBe('');
  });
});

describe('removing a relationship', () => {
  it('removes an embedded object from a sheet, its compatibility branches and the containers it leaves empty', () => {
    const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
    const ole = (id: string) =>
      '<oleObjects><mc:AlternateContent><mc:Choice Requires="x14"><oleObject progId="Word.Document.12" shapeId="1025" r:id="' + id + '"><objectPr r:id="rId4"/></oleObject></mc:Choice>' +
      '<mc:Fallback><oleObject progId="Word.Document.12" shapeId="1025" r:id="' + id + '"/></mc:Fallback></mc:AlternateContent></oleObjects>';
    const sheet = (rest: string) => `<worksheet ${ns}><sheetData/><drawing r:id="rId1"/>${rest}</worksheet>`;
    const px = new XmlPart('xl/worksheets/sheet1.xml', strToU8(sheet(ole('rId3'))));
    removeReferences(px, new Set(['rId3']));
    expect(new TextDecoder().decode(px.toBytes())).toBe(sheet(''));
    // a second object keeps the container
    const two = sheet(ole('rId3').replace('</oleObjects>', '<oleObject progId="Paint" shapeId="1026" r:id="rId5"/></oleObjects>'));
    const px2 = new XmlPart('xl/worksheets/sheet1.xml', strToU8(two));
    removeReferences(px2, new Set(['rId3']));
    expect(new TextDecoder().decode(px2.toBytes())).toBe(sheet('<oleObjects><oleObject progId="Paint" shapeId="1026" r:id="rId5"/></oleObjects>'));
  });
});

describe('edit distribution', () => {
  const pieces = (...texts: (string | null)[]): Piece[] => {
    let at = 0;
    return texts.map((t, i) => {
      const text = t ?? '\t';
      const p: Piece = { type: t === null ? 'atom' : 'text', tok: i, start: at, end: at + text.length, text };
      at += text.length;
      return p;
    });
  };
  it('puts the replacement where the edit starts and removes the rest', () => {
    const local = distributeEdits(pieces('An', 'na Sch', 'midt'), [{ start: 0, end: 12, text: 'Petra Wagner' }], isTextPiece);
    expect(local.get(0)).toEqual([{ start: 0, end: 2, text: 'Petra Wagner' }]);
    expect(local.get(1)).toEqual([{ start: 0, end: 6, text: '' }]);
    expect(local.get(2)).toEqual([{ start: 0, end: 4, text: '' }]);
  });
  it('moves an edit starting on an atom into the next text piece and removes covered atoms', () => {
    const local = distributeEdits(pieces('a', null, 'bc'), [{ start: 1, end: 3, text: 'X' }], isTextPiece);
    expect(local.get(1)).toEqual([{ start: 0, end: 1, text: '' }]);
    expect(local.get(2)).toEqual([{ start: 0, end: 1, text: 'X' }]);
  });
  it('handles insertions', () => {
    const local = distributeEdits(pieces('ab', 'cd'), [{ start: 2, end: 2, text: 'X' }], isTextPiece);
    expect(local.get(0)).toEqual([{ start: 2, end: 2, text: 'X' }]);
  });
});

describe('escaped strings', () => {
  it('decodes and encodes _xHHHH_', () => {
    expect(decodeXstr('a_x000B_b', true)).toBe('a\nb');
    expect(decodeXstr('a_x000D_b', false)).toBe('a\rb');
    expect(encodeXstr('a\nb', true)).toBe('a_x000B_b');
    expect(encodeXstr('_x0041_', false)).toBe('_x005F_x0041_');
  });
});

describe('formulas', () => {
  it('finds string literals and sheet references', () => {
    expect(stringLiterals('IF(A1="Anna ""A"" Schmidt","x",B1)').map((l) => l.value)).toEqual(['Anna "A" Schmidt', 'x']);
    const parts = tokenizeFormula("SUM('Team Müller'!A1:B2,Daten!C3,[1]Ext!A1,Sheet1:Sheet3!A1)");
    expect(parts.filter((p) => p.type === 'sheet').map((p) => [p.ext, p.names])).toEqual([
      [undefined, ['Team Müller']],
      [undefined, ['Daten']],
      ['[1]', ['Ext']],
      [undefined, ['Sheet1', 'Sheet3']],
    ]);
  });
  it('rewrites literals, sheets and table columns', () => {
    const f = "IF('Team Müller'!A1=\"Anna\",Daten!B2,SUM(T[Notiz],T[[#This Row],[Notiz]]))";
    const out = rewriteFormula(f, {
      literals: new Map([[0, 'Pe"tra']]),
      sheet: (n) => (n === 'Team Müller' ? 'Team Kaiser' : n === 'Daten' ? 'Daten 2' : undefined),
      column: (n) => (n === 'Notiz' ? 'Bemerkung' : undefined),
    });
    expect(out).toBe("IF('Team Kaiser'!A1=\"Pe\"\"tra\",'Daten 2'!B2,SUM(T[Bemerkung],T[[#This Row],[Bemerkung]]))");
    expect(rewriteFormula('A1', { sheet: () => 'X' })).toBe('A1');
    expect(rewriteFormula('Daten!A1', { sheet: () => 'A1' })).toBe("'A1'!A1");
  });
  it('converts cell references', () => {
    expect(colName(0)).toBe('A');
    expect(colName(27)).toBe('AB');
    expect(parseRef('$AB$12')).toEqual({ col: 27, row: 12 });
  });
});

describe('default shape names', () => {
  it('knows the names Office gives new shapes, and nothing a person typed', async () => {
    const { isDefaultShapeName } = await import('./parts.ts');
    for (const n of ['Footer Placeholder 3', 'Inhaltsplatzhalter 2', 'Fußzeilenplatzhalter 4', 'Rechteck 5', 'Gerade Verbindung mit Pfeil 7', 'TextBox 12', 'Freeform: Shape 14', 'Rechteck: abgerundete Ecken 15', 'Titel 1'])
      expect(isDefaultShapeName(n), n).toBe(true);
    for (const n of ['Foto Müller', 'Quaschning 3', 'Bild Anna Schmidt 2', 'Footer', 'Logo Helix 1'])
      expect(isDefaultShapeName(n), n).toBe(false);
  });
});

describe('attribute values', () => {
  it('keep line breaks and tabs when written back', async () => {
    const { encodeAttr, parseAttrs } = await import('../xml.ts');
    expect(encodeAttr('Foto\nvon\r\nAnna\tSchmidt "A"')).toBe('Foto&#10;von&#13;&#10;Anna&#9;Schmidt &quot;A&quot;');
    expect(parseAttrs(`<a b="${encodeAttr('x\ny\tz')}"/>`)[0]!.value).toBe('x\ny\tz');
  });
});

describe('declared encoding', () => {
  it('reads a part in the encoding its declaration names and writes it back in it', async () => {
    const { applyUnit, elementUnit } = await import('./xmlpart.ts');
    const { encode1252 } = await import('../encoding.ts');
    const bytes = encode1252('<?xml version="1.0" encoding="ISO-8859-1"?><a>MÃ¼ller</a>');
    const px = new XmlPart('a.xml', bytes);
    expect(px.textOf(1)).toBe('MÃ¼ller');
    expect(px.toBytes()).toEqual(bytes);
    const u = elementUnit(px, 1, 'a', { kind: 'text' });
    applyUnit(px, u, [{ start: 0, end: u.text.length, text: 'Łukasz' }]);
    expect(new TextDecoder('windows-1252').decode(px.toBytes())).toBe('<?xml version="1.0" encoding="ISO-8859-1"?><a>&#321;ukasz</a>');
  });
});
