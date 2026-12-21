import { describe, expect, it } from 'vitest';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { HandlerRegistry } from './registry.ts';
import { collectSegments, rewriteWith } from '../testing.ts';
import { fromUtf8, utf8 } from './encoding.ts';
import { textFamilyHandlers, textFallbackHandler } from './text-family.ts';
import { readZip, ZIP_LIMITS, zipHandler } from './zip.ts';
import { crc32, ZipOutput } from './zipio.ts';

const latin1Text = (b: Uint8Array) => new TextDecoder('latin1').decode(b);
import { SkipFileError } from '../types.ts';
import { claimSize } from './ooxml/testkit.ts';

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

  it('writes the same entries without edits, and returns the input when scanning', async () => {
    const input = outer();
    const { output } = await rewriteWith(zipHandler, input, { Nobody: 'x' }, 'a.zip', registry);
    expect(readZip(output).entries.map((e) => [e.name, e.data])).toEqual(readZip(input).entries.map((e) => [e.name, e.data]));
    expect(await zipHandler.process(input, registry.context('a.zip', 'scan', () => undefined, () => {}))).toBe(input);
  });

  it('writes every archive anew: no comments, nothing before or between its entries', async () => {
    const z = zipSync({ 'a.txt': [utf8('Hallo'), { mtime, comment: 'von Max Mustermann' }] });
    const note = utf8('Archiv von Max Mustermann');
    // a self-extractor stub before the archive, a comment after it
    const input = new Uint8Array([...utf8('MZ Max Mustermann '), ...z.subarray(0, z.length - 2), note.length, 0, ...note]);
    expect(readZip(input).comment).toEqual(note);
    for (const map of [{}, { Hallo: 'Tag' }]) {
      const { output } = await rewriteWith(zipHandler, input, map, 'a.zip', registry);
      expect(latin1Text(output)).not.toContain('Mustermann');
      expect(Object.keys(unzipSync(output))).toEqual(['a.txt']);
    }
  });

  it('stores a stripped picture instead of packing it again', async () => {
    // JPEG with a comment segment
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xfe, 0, 7, 0x4d, 0x61, 0x78, 0x20, 0x4d, 0xff, 0xda, 0, 2, 1, 0xff, 0xd9]);
    const input = zipSync({ 'a.jpg': [jpeg, { mtime, level: 6 }] });
    const { output } = await rewriteWith(zipHandler, input, {}, 'a.zip', registry);
    expect(readZip(output).entries.map((e) => [e.name, e.method])).toEqual([['a.jpg', 0]]);
    expect((await zipHandler.verify(output, {} as never)).ok).toBe(true);
  });

  it('reads backslashes in entry names as folders', async () => {
    const input = zipSync({ 'Projekt\\Max Mustermann.txt': [utf8('x'), { mtime }] });
    const { output } = await rewriteWith(zipHandler, input, { 'Max Mustermann': 'Person A' }, 'a.zip', registry);
    expect(Object.keys(unzipSync(output))).toEqual(['Projekt/Person A.txt']);
  });

  it('leaves out entries no handler accepts or their handler refuses, and says so without their names', async () => {
    const input = zipSync({ 'a.bin': new Uint8Array([0, 1, 2, 0, 5]), 'Max.rtf': utf8('{\\rtf1 Max{\\pict 1234}}'), 'b.txt': utf8('Max') });
    const { output, issues } = await rewriteWith(zipHandler, input, { Max: 'Ben' }, 'a.zip', registry);
    expect(issues).toEqual([expect.objectContaining({ level: 'warn', code: 'entry-left-out', message: '2 files in the archive were left out: they cannot be checked' })]);
    expect(Object.keys(unzipSync(output))).toEqual(['b.txt']);
    expect(fromUtf8(unzipSync(output)['b.txt']!)).toBe('Ben');
    // nesting too deep still fails the archive
    let deep = zipSync({ 'x.txt': utf8('Max') });
    for (let i = 0; i < 5; i++) deep = zipSync({ 'in.zip': deep });
    expect((await rewriteWith(zipHandler, deep, { Max: 'Ben' }, 'a.zip', registry)).issues.some((i) => i.level === 'fail' && i.code === 'nesting')).toBe(true);
  });

  it('skips encrypted archives and zip bombs', async () => {
    const enc = zipSync({ 'a.txt': strToU8('x') });
    // Set the encryption flag in the central directory entry.
    const cd = enc.findIndex((_, i) => enc[i] === 0x50 && enc[i + 1] === 0x4b && enc[i + 2] === 1 && enc[i + 3] === 2);
    enc[cd + 8]! |= 1;
    await expect(collectSegments(zipHandler, enc, 'a.zip', registry)).rejects.toMatchObject({ reason: 'zip-password' });
    const bomb = claimSize(zipSync({ 'zeros.txt': new Uint8Array(100_000) }), ZIP_LIMITS.ratioMinTotal + 1);
    const err = await collectSegments(zipHandler, bomb, 'a.zip', registry).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkipFileError);
    expect((err as SkipFileError).reason).toBe('zip-too-large');
  });

  it('reads the Unicode Path name of an entry and writes the entry back under that one name', async () => {
    const unicodePath = (stored: string, name: string) => {
      const n = utf8(name);
      const f = new Uint8Array(5 + n.length);
      f[0] = 1;
      new DataView(f.buffer).setUint32(1, crc32(utf8(stored)), true);
      f.set(n, 5);
      return { 0x7075: f };
    };
    const input = zipSync({ 'a.txt': [utf8('Hallo'), { mtime, extra: unicodePath('a.txt', 'Max Mustermann.txt') }], 'b.txt': [utf8('x'), { mtime, extra: unicodePath('B.TXT', 'wrong.txt') }] });
    expect(readZip(input).entries.map((e) => e.name)).toEqual(['Max Mustermann.txt', 'b.txt']);
    const { output } = await rewriteWith(zipHandler, input, { Mustermann: 'Kurz' }, 'a.zip', registry);
    expect(readZip(output).entries.map((e) => [e.name, fromUtf8(e.rawName), e.centralExtra.length])).toEqual([['Max Kurz.txt', 'Max Kurz.txt', 0], ['b.txt', 'b.txt', 4 + 5 + 9]]);
    expect(latin1Text(output)).not.toContain('Mustermann');
    // nothing to mask: written anew all the same, so no reader sees the stored name
    const same = await rewriteWith(zipHandler, input, {}, 'a.zip', registry);
    expect(latin1Text(same.output)).not.toContain('a.txt');
  });

  it('accepts an entry that packs very well in an archive that stays small', () => {
    // a 4 MB EMF drawing of mostly empty records packs to a few KB
    const z = zipSync({ 'ppt/media/image2.emf': new Uint8Array(4 * 1024 * 1024) }, { level: 9 });
    expect(readZip(z).entries[0]!.usize / readZip(z).entries[0]!.csize).toBeGreaterThan(ZIP_LIMITS.maxRatio);
    expect(readZip(z).entries).toHaveLength(1);
  });
});

it('handles ./ prefixes and avoids overwriting duplicate paths on extraction', async () => {
  const input = zipSync({ './Data/file.txt': utf8('first'), 'Data/FILE.txt': utf8('second') });
  const { output } = await rewriteWith(zipHandler, input, {}, 'a.zip', registry);
  expect(Object.keys(unzipSync(output))).toEqual(['Data/file.txt', 'Data/FILE (2).txt']);
  await expect(rewriteWith(zipHandler, zipSync({ '../private.txt': utf8('x') }), {}, 'a.zip', registry)).rejects.toMatchObject({ reason: 'unsafe' });
});

it('blanks image attachments and omits recovery keys inside archives', async () => {
  const reg = new HandlerRegistry(registry.handlers, true);
  const input = zipSync({ 'private.png': utf8('private pixels'), 'key.antasar': utf8('secret'), 'doc.txt': utf8('hello') });
  const { output, issues } = await rewriteWith(zipHandler, input, {}, 'a.zip', reg);
  expect(issues.map((i) => i.code)).toEqual(['image-blanked', 'entry-left-out']);
  const files = unzipSync(output);
  expect(Object.keys(files)).toEqual(['private.png', 'doc.txt']);
  expect([...files['private.png']!.slice(0, 4)]).toEqual([137, 80, 78, 71]);
  expect(latin1Text(files['private.png']!)).not.toContain('private');
});

it('streams ZIP64 counts beyond the 16-bit entry limit', () => {
  let end: DataView | undefined;
  const zip = new ZipOutput((b) => {
    if (b.length === 76) end = new DataView(b.buffer, b.byteOffset, b.length);
  });
  for (let i = 0; i < 65536; i++) zip.add(String(i), new Uint8Array());
  zip.end();
  expect(end?.getUint32(0, true)).toBe(0x06064b50);
  expect(end?.getBigUint64(32, true)).toBe(65536n);
  expect(end?.getUint32(56, true)).toBe(0x07064b50);
});

describe('dates of the masked copy', () => {
  const collect = (add: (zip: ZipOutput) => void) => {
    const parts: Uint8Array[] = [];
    const zip = new ZipOutput((b) => void parts.push(b.slice()));
    add(zip);
    zip.end();
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((o, p) => (out.set(p, o), o + p.length), 0);
    return readZip(out);
  };
  const unix = (extra: Uint8Array) => {
    const v = new DataView(extra.buffer, extra.byteOffset, extra.length);
    return { id: v.getUint16(0, true), size: v.getUint16(2, true), flags: v.getUint8(4), seconds: v.getUint32(5, true) };
  };

  it('keeps the original modified time, in local DOS time and in UTC seconds', () => {
    const modified = new Date(2019, 10, 22, 14, 37, 58).getTime();
    const [e] = collect((z) => z.add('Bericht.docx', utf8('x'), modified)).entries;
    expect(e!.date).toBe(((2019 - 1980) << 9) | (11 << 5) | 22);
    expect(e!.time).toBe((14 << 11) | (37 << 5) | 29);
    for (const extra of [e!.centralExtra, e!.localExtra]) expect(unix(extra)).toEqual({ id: 0x5455, size: 5, flags: 1, seconds: modified / 1000 });
  });

  it('stays readable for other ZIP readers', () => {
    const modified = new Date(2020, 0, 2, 3, 4, 6).getTime();
    const parts: Uint8Array[] = [];
    const zip = new ZipOutput((b) => void parts.push(b.slice()));
    zip.add('a.txt', utf8('hello'), modified);
    zip.end();
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((o, p) => (out.set(p, o), o + p.length), 0);
    expect(fromUtf8(unzipSync(out)['a.txt']!)).toBe('hello');
  });

  it('uses now without a time, and clamps what DOS time cannot hold', () => {
    const before = Date.now();
    const [now, old] = collect((z) => {
      z.add('now.txt', utf8('x'));
      z.add('old.txt', utf8('x'), new Date(1975, 5, 1).getTime());
    }).entries;
    expect(unix(now!.centralExtra).seconds).toBeGreaterThanOrEqual(Math.floor(before / 1000));
    expect(old!.date).toBe((1 << 5) | 1);
    expect(old!.time).toBe(0);
    expect(unix(old!.centralExtra).seconds).toBe(new Date(1975, 5, 1).getTime() / 1000);
  });

  it('leaves the UTC field out for times before 1970', () => {
    const [e] = collect((z) => z.add('a.txt', utf8('x'), Date.UTC(1960, 0, 1))).entries;
    expect(e!.centralExtra.length).toBe(0);
    expect(e!.date).toBe((1 << 5) | 1);
  });
});
