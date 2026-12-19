import { describe, expect, it } from 'vitest';
import { collectSegments, rewriteWith } from '../testing.ts';
import { decodeBytes, encodeString, fromUtf8, utf8 } from './encoding.ts';
import { csvHandler, detectDelimiter } from './csv.ts';

describe('csv handler', () => {
  it('reads header and data cells with fields and records', async () => {
    const src = 'Vorname;Nachname;Betrag\r\nMax;Mustermann;1.200,50\r\nErika;Musterfrau;7\r\n';
    const segs = await collectSegments(csvHandler, utf8(src), 'a.csv');
    expect(segs.filter((s) => s.ctx.kind === 'header-cell').map((s) => s.text)).toEqual(['Vorname', 'Nachname', 'Betrag']);
    const max = segs.find((s) => s.text === 'Max')!;
    expect(max.ctx).toMatchObject({ kind: 'cell', field: 'Vorname', record: 'row2' });
    expect(max.loc).toBe('A2');
    expect(segs.find((s) => s.text === 'Mustermann')!.ctx.record).toBe('row2');
    expect(segs.find((s) => s.text === '1.200,50')!.ctx.valueType).toBe('number');
  });

  it('handles quoted cells with delimiters, quotes and line breaks', async () => {
    const src = 'Name,Notiz\n"Mustermann, Max","Sagte ""Hallo""\r\nund ging"\nErika,plain\n';
    const segs = await collectSegments(csvHandler, utf8(src), 'a.csv');
    expect(segs.map((s) => s.text)).toEqual(['Name', 'Notiz', 'Mustermann, Max', 'Sagte "Hallo"\nund ging', 'Erika', 'plain']);
    expect(segs[3]!.ctx.field).toBe('Notiz');
    const { output } = await rewriteWith(csvHandler, utf8(src), { Mustermann: 'Muster', Hallo: 'Tschüss', Erika: 'A, B' }, 'a.csv');
    expect(fromUtf8(output)).toBe('Name,Notiz\n"Muster, Max","Sagte ""Tschüss""\r\nund ging"\n"A, B",plain\n');
  });

  it('honours sep= and returns identical bytes without edits', async () => {
    const input = utf8('sep=;\nName;Ort\nMax;Berlin\n');
    const segs = await collectSegments(csvHandler, input, 'a.csv');
    expect(segs.map((s) => s.text)).toEqual(['Name', 'Ort', 'Max', 'Berlin']);
    const { output } = await rewriteWith(csvHandler, input, { Nobody: 'X' }, 'a.csv');
    expect(output).toBe(input);
  });

  it('keeps a UTF-8 BOM and windows-1252', async () => {
    const bom = encodeString('Name,Ort\nJürgen,Köln\n', 'utf-8', true);
    const r1 = await rewriteWith(csvHandler, bom, { Jürgen: 'Björn' }, 'a.csv');
    expect(Array.from(r1.output)).toEqual(Array.from(encodeString('Name,Ort\nBjörn,Köln\n', 'utf-8', true)));
    const w = encodeString('Name;Ort\nJürgen;Köln\n', 'windows-1252');
    const r2 = await rewriteWith(csvHandler, w, { Jürgen: 'Björn' }, 'a.csv');
    expect(Array.from(r2.output)).toEqual(Array.from(encodeString('Name;Ort\nBjörn;Köln\n', 'windows-1252')));
  });

  it('reads Excel "Unicode text" (UTF-16LE, tab-separated)', async () => {
    const input = encodeString('Name\tE-Mail\r\nMax Müller\tmax@example.com\r\n', 'utf-16le', true);
    const segs = await collectSegments(csvHandler, input, 'export.csv');
    expect(segs.find((s) => s.text === 'max@example.com')!.ctx.field).toBe('E-Mail');
    const { output } = await rewriteWith(csvHandler, input, { Müller: 'Meier' }, 'export.csv');
    const dec = decodeBytes(output);
    expect(dec).toEqual({ text: 'Name\tE-Mail\r\nMax Meier\tmax@example.com\r\n', encoding: 'utf-16le', bom: true });
  });

  it('detects delimiters', () => {
    expect(detectDelimiter('a|b|c\n1|2|3\n', 0, ',')).toBe('|');
    expect(detectDelimiter('a;b\n1;2\n', 0, ',')).toBe(';');
    expect(detectDelimiter('a,b\n"x;y",2\n', 0, ',')).toBe(',');
  });
});

it('keeps the Excel preamble, spacing, repeated columns, leading zeroes and embedded quotes', async () => {
  const src = '"sep=;"\r\nKey;Comment;Comment;Code;\r\nABC-1;"Hallo Max"  ;"Max\nTest";003;\r\n';
  const { output } = await rewriteWith(csvHandler, utf8(src), { Max: 'A; "B"' }, 'jira.csv');
  expect(fromUtf8(output)).toBe(src.replaceAll('Max', 'A; ""B""'));
  expect((await csvHandler.verify(output, {} as never)).ok).toBe(true);
  // A missing delimiter may still be perfectly decodable text.
  output[output.length - 3] = 0x20;
  expect((await csvHandler.verify(output, {} as never)).ok).toBe(false);
});

it('refuses malformed quotes and reads explicit tab exports with commas in every field', async () => {
  for (const src of ['A,B\r\n1,"unfinished\r\n2,hidden', 'A,B\n"closed"oops,2']) {
    await expect(collectSegments(csvHandler, utf8(src), 'test.csv')).rejects.toMatchObject({ reason: 'invalid-csv' });
    expect((await csvHandler.verify(utf8(src), {} as never)).ok).toBe(false);
  }
  const src = 'Name, role\tCity, country\nAnna, PM\tBerlin, DE\n';
  const { output } = await rewriteWith(csvHandler, utf8(src), { Anna: 'A\tB' }, 'a.tab');
  expect(fromUtf8(output)).toBe('Name, role\tCity, country\n"A\tB, PM"\tBerlin, DE\n');
});
