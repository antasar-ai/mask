import { describe, expect, it } from 'vitest';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { HandlerRegistry } from './registry.ts';
import { collectSegments, rewriteWith } from '../testing.ts';
import { fromUtf8, utf8 } from './encoding.ts';
import { textFamilyHandlers, textFallbackHandler } from './text-family.ts';
import { readZip, ZIP_LIMITS, zipHandler } from './zip.ts';
import { SkipFileError } from '../types.ts';

const registry = new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]);
const mtime = new Date(2021, 4, 6, 10, 20, 30);

function inner(): Uint8Array {
  return zipSync({ 'Max Mustermann.txt': [utf8('Notiz von Max Mustermann'), { mtime }] });
}

function outer(): Uint8Array {
  return zipSync({
    'Projekt/': [new Uint8Array(0), { mtime }],
    'Projekt/Max Mustermann/': [new Uint8Array(0), { mtime }],
    'Projekt/Max Mustermann/bericht.md': [utf8('# Bericht\n\nErstellt von Max Mustermann.\n'), { mtime }],
    'Projekt/kontakte.csv': [utf8('Name,Ort\nMax Mustermann,Berlin\n'), { mtime, level: 0 }],
    'Projekt/logo.png': [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]), { mtime }],
    'Projekt/alt.zip': [inner(), { mtime }],
  });
}

describe('zip handler', () => {
  it('recurses into entries, nested folders and nested ZIPs', async () => {
    const segs = await collectSegments(zipHandler, outer(), 'a.zip', registry);
    expect(segs.filter((s) => s.ctx.kind === 'file-name').map((s) => s.text)).toEqual([
      'Projekt',
      'Max Mustermann',
      'bericht.md',
      'kontakte.csv',
      'logo.png',
      'alt.zip',
      'Max Mustermann.txt',
    ]);
    expect(segs.find((s) => s.ctx.kind === 'file-name')!.ctx.limits?.forbidden).toBe('/\\:*?"<>|');
    expect(segs.some((s) => s.text === 'Erstellt von Max Mustermann.')).toBe(true);
    expect(segs.some((s) => s.text === 'Notiz von Max Mustermann')).toBe(true);
    expect(segs.find((s) => s.text === 'Max Mustermann' && s.ctx.kind === 'cell')!.ctx.field).toBe('Name');
  });

  it('rewrites contents and names, keeps order, times and the image', async () => {
    const input = outer();
    const { output, issues } = await rewriteWith(zipHandler, input, { 'Max Mustermann': 'Person A' }, 'a.zip', registry);
    expect(issues).toEqual([expect.objectContaining({ level: 'info', code: 'not-checked', part: 'Projekt/logo.png' })]);
    expect(readZip(output).entries.map((e) => e.name)).toEqual([
      'Projekt/',
      'Projekt/Person A/',
      'Projekt/Person A/bericht.md',
      'Projekt/kontakte.csv',
      'Projekt/logo.png',
      'Projekt/alt.zip',
    ]);
    const before = readZip(input).entries;
    readZip(output).entries.forEach((e, i) => {
      expect([e.time, e.date]).toEqual([before[i]!.time, before[i]!.date]);
    });
    const files = unzipSync(output);
    expect(fromUtf8(files['Projekt/Person A/bericht.md']!)).toBe('# Bericht\n\nErstellt von Person A.\n');
    expect(fromUtf8(files['Projekt/kontakte.csv']!)).toBe('Name,Ort\nPerson A,Berlin\n');
    expect(Array.from(files['Projekt/logo.png']!)).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]);
    const nested = unzipSync(files['Projekt/alt.zip']!);
    expect(fromUtf8(nested['Person A.txt']!)).toBe('Notiz von Person A');
    expect((await zipHandler.verify(output, {} as never)).ok).toBe(true);
  });

  it('returns identical bytes without edits', async () => {
    const input = outer();
    expect((await rewriteWith(zipHandler, input, { Nobody: 'x' }, 'a.zip', registry)).output).toBe(input);
  });

  it('fails entries no handler accepts', async () => {
    const input = zipSync({ 'a.bin': new Uint8Array([0, 1, 2, 0, 5]), 'b.txt': utf8('Max') });
    const { output, issues } = await rewriteWith(zipHandler, input, { Max: 'Ben' }, 'a.zip', registry);
    expect(issues).toEqual([expect.objectContaining({ level: 'fail', part: 'a.bin' })]);
    expect(Object.keys(unzipSync(output))).toEqual(['b.txt']);
  });

  it('skips encrypted archives and zip bombs', async () => {
    const enc = zipSync({ 'a.txt': strToU8('x') });
    // Set the encryption flag in the central directory entry.
    const cd = enc.findIndex((_, i) => enc[i] === 0x50 && enc[i + 1] === 0x4b && enc[i + 2] === 1 && enc[i + 3] === 2);
    enc[cd + 8]! |= 1;
    await expect(collectSegments(zipHandler, enc, 'a.zip', registry)).rejects.toMatchObject({ reason: 'zip-password' });
    const bomb = zipSync({ 'zeros.txt': new Uint8Array(ZIP_LIMITS.ratioMinSize * 4) });
    const err = await collectSegments(zipHandler, bomb, 'a.zip', registry).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkipFileError);
    expect((err as SkipFileError).reason).toBe('zip-too-large');
  });
});
