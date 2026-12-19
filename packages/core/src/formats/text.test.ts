import { describe, expect, it } from 'vitest';
import { collectSegments, rewriteWith } from '../testing.ts';
import { encodeString, fromUtf8, utf8 } from './encoding.ts';
import { editPieces, textFallbackHandler, textHandler } from './text.ts';

describe('text handler', () => {
  it('splits paragraphs at blank lines and keeps CRLF', async () => {
    const src = 'Hallo Max Mustermann,\r\nwie geht es?\r\n\r\nGruß\r\nErika\r\n';
    const segs = await collectSegments(textHandler, utf8(src), 'a.txt');
    expect(segs.map((s) => s.text)).toEqual(['Hallo Max Mustermann,\nwie geht es?', 'Gruß\nErika']);
    expect(segs.every((s) => s.ctx.kind === 'paragraph')).toBe(true);
    expect(new Set(segs.map((s) => s.loc)).size).toBe(2);
    const { output } = await rewriteWith(textHandler, utf8(src), { Mustermann: 'Muster', Erika: 'Person B' }, 'a.txt');
    expect(fromUtf8(output)).toBe('Hallo Max Muster,\r\nwie geht es?\r\n\r\nGruß\r\nPerson B\r\n');
  });

  it('returns identical bytes without edits', async () => {
    const input = utf8('﻿Nothing here\n\n\nat all\n');
    const { output } = await rewriteWith(textHandler, input, { Max: 'X' }, 'a.txt');
    expect(output).toBe(input);
  });

  it('keeps windows-1252 and a UTF-8 BOM', async () => {
    const w = encodeString('Grüße von Jürgen Müller\n', 'windows-1252');
    const segs = await collectSegments(textHandler, w, 'a.txt');
    expect(segs[0]!.text).toBe('Grüße von Jürgen Müller');
    expect(segs[0]!.ctx.limits?.charset).toBe('cp1252');
    const { output } = await rewriteWith(textHandler, w, { Müller: 'Schäfer' }, 'a.txt');
    expect(Array.from(output)).toEqual(Array.from(encodeString('Grüße von Jürgen Schäfer\n', 'windows-1252')));
    const bom = encodeString('Max\n', 'utf-8', true);
    const r = await rewriteWith(textHandler, bom, { Max: 'Ben' }, 'a.txt');
    expect(Array.from(r.output)).toEqual(Array.from(encodeString('Ben\n', 'utf-8', true)));
  });

  it('reads Markdown tables and front matter', async () => {
    const md = [
      '---',
      'title: Statusbericht',
      'author: "Max Mustermann"',
      'reviewers:',
      "  - 'Erika Musterfrau'",
      '---',
      '# Projekt',
      '',
      '| Name | Rolle |',
      '|------|:-----:|',
      '| Max Mustermann | PL |',
      '| Erika Musterfrau | QA |',
      '',
    ].join('\n');
    const segs = await collectSegments(textHandler, utf8(md), 'r.md');
    const author = segs.find((s) => s.text === 'Max Mustermann' && s.ctx.kind === 'json-value');
    expect(author?.ctx.field).toBe('author');
    expect(segs.find((s) => s.text === 'Erika Musterfrau' && s.ctx.kind === 'json-value')?.ctx.field).toBe('reviewers');
    expect(segs.filter((s) => s.ctx.kind === 'header-cell').map((s) => s.text)).toEqual(['Name', 'Rolle']);
    const cell = segs.find((s) => s.ctx.kind === 'cell' && s.text === 'Max Mustermann')!;
    expect(cell.ctx.field).toBe('Name');
    expect(cell.ctx.record).toBe(segs.find((s) => s.text === 'PL')!.ctx.record);
    const { output } = await rewriteWith(textHandler, utf8(md), { 'Max Mustermann': 'Person A', 'Erika Musterfrau': "O'Brien|X" }, 'r.md');
    const out = fromUtf8(output);
    expect(out).toContain('author: "Person A"');
    expect(out).toContain("  - 'O''Brien|X'");
    expect(out).toContain('| Person A | PL |');
    expect(out).toContain('| O\'Brien\\|X | QA |');
  });

  it('splits long blocks into lines', async () => {
    const log = Array.from({ length: 100 }, (_, i) => `line ${i} user=max`).join('\n');
    const segs = await collectSegments(textHandler, utf8(log), 'x.log');
    expect(segs.length).toBe(100);
  });
});

describe('text fallback', () => {
  it('accepts text and rejects binary', () => {
    expect(textFallbackHandler.accepts('x.conf', utf8('key = value\n'))).toBe(true);
    expect(textFallbackHandler.accepts('x.bin', new Uint8Array([1, 0, 2, 3]))).toBe(false);
    expect(textFallbackHandler.accepts('x.dat', utf8('%PDF-1.7\n'))).toBe(false);
    expect(textFallbackHandler.accepts('x.dat', encodeString('Hallo Jürgen', 'utf-16le', true))).toBe(true);
  });
});

describe('editPieces', () => {
  it('spreads an edit over pieces and keeps virtual pieces', () => {
    const out = editPieces(
      [
        { text: 'Max ', editable: true },
        { text: '\n', editable: false },
        { text: 'Mustermann!', editable: true },
      ],
      [{ start: 0, end: 15, text: 'Person A' }],
    );
    expect(out).toEqual(['Person A', '\n', '!']);
  });
});

it('labels aligned text columns without splitting ordinary paragraphs', async () => {
  const table = 'Product   Owner\r\nServer    Anna Schmidt\r\nClient    Eva Meyer';
  const paragraph = 'Notes  from yesterday\r\nA longer sentence here.\r\nEnd.';
  const bytes = utf8(table + '\r\n\r\n' + paragraph);
  const segments = await collectSegments(textHandler, bytes, 'report.txt');
  expect(segments.filter((s) => s.ctx.field === 'Owner').map((s) => s.text)).toEqual(['Anna Schmidt', 'Eva Meyer']);
  expect(segments.at(-1)?.ctx.kind).toBe('paragraph');
  const { output } = await rewriteWith(textHandler, bytes, { Schmidt: 'Meyer' }, 'report.txt');
  expect(fromUtf8(output)).toEqual(fromUtf8(bytes).replace('Schmidt', 'Meyer'));
});
