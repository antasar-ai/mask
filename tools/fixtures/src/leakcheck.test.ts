import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ibanValid } from './cast.ts';
import CFB from 'cfb';
import { extractViews, lzfuDecompress, rtfText } from './extract.ts';
import { generate } from './generate.ts';
import { leakCheck } from './leakcheck.ts';
import type { GroundTruth } from './truth.ts';

let dir: string;
let corpus: string;
let truth: GroundTruth;

function walk(root: string): string[] {
  const out: string[] = [];
  const rec = (d: string) => {
    for (const e of readdirSync(d)) {
      const abs = join(d, e);
      if (statSync(abs).isDirectory()) rec(abs);
      else out.push(relative(root, abs));
    }
  };
  rec(root);
  return out;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'leakcheck-test-'));
  corpus = join(dir, 'corpus');
  truth = await generate({ seed: 3, out: corpus, scale: 0.25, quiet: true });
}, 60_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('generator', () => {
  it('is deterministic', async () => {
    const again = await generate({ seed: 3, out: join(dir, 'again'), scale: 0.25, quiet: true });
    expect(JSON.stringify(again.files)).toBe(JSON.stringify(truth.files));
  });

  it('plants every type and writes valid IBANs', () => {
    const types = new Set(truth.files.flatMap((f) => f.planted.map((p) => p.type)));
    for (const t of ['person', 'email', 'phone', 'org', 'address', 'iban', 'custom']) expect(types).toContain(t);
    for (const i of truth.ibans) expect(ibanValid(i)).toBe(true);
  });
});

describe('leak checker', () => {
  it('reports every planted value when the masker changes nothing', async () => {
    const out = join(dir, 'identity');
    cpSync(corpus, out, { recursive: true });
    const r = await leakCheck({ truth, out });
    expect(r.missing).toEqual([]);
    expect(r.summary.planted).toBeGreaterThan(300);
    const notFound = truth.files.flatMap((f) => f.planted.length).reduce((a, b) => a + b, 0) - r.leaks.length;
    expect(notFound).toBe(0);
    expect(r.summary.recall).toBe(0);
    expect(r.keep.rate).toBe(1);
  });

  it('reports nothing leaked and every file missing for an empty output folder', async () => {
    const out = join(dir, 'empty');
    mkdirSync(out);
    const r = await leakCheck({ truth, out });
    expect(r.summary.leaked).toBe(0);
    expect(r.summary.recall).toBe(1);
    expect(r.missing.length).toBe(truth.files.length);
  });

  it('finds only file-name leaks when every file is blanked but keeps its name', async () => {
    const out = join(dir, 'blank');
    for (const rel of walk(corpus)) {
      if (rel === 'ground-truth.json') continue;
      mkdirSync(join(out, rel, '..'), { recursive: true });
      writeFileSync(join(out, rel), '');
    }
    const r = await leakCheck({ truth, out });
    expect(r.missing).toEqual([]);
    for (const [where, b] of Object.entries(r.byWhere)) {
      if (where === 'filename') continue;
      expect(b.leaked, where).toBe(0);
    }
    // File-name plantings in the file's own path stay visible; those inside files (attachments, ZIP entries) do not.
    const onPath = truth.files.flatMap((f) => f.planted.filter((p) => p.where === 'filename' && f.path.includes(p.value)));
    expect(r.byWhere.filename?.leaked).toBe(onPath.length);
  });

  it('reports (almost) nothing for a perfect masker: same corpus, other names and numbers', async () => {
    const out = join(dir, 'perfect');
    await generate({ seed: 3, out, scale: 0.25, quiet: true, perfectMask: true });
    rmSync(join(out, 'ground-truth.json'));
    const r = await leakCheck({ truth, out });
    expect(r.missing).toEqual([]);
    // Only two-letter initials can collide by chance with a substitute's initials.
    const nonInitials = r.leaks.filter((l) => l.form !== 'initials');
    expect(nonInitials).toEqual([]);
    expect(r.summary.recall).toBeGreaterThan(0.99);
    expect(r.keep.rate).toBe(1);
    expect(r.pathLeaks).toEqual([]);
  });
});

describe('extractors', () => {
  it('reads an attached ZIP in an Outlook file as a ZIP, not as random bytes', async () => {
    const { zipSync } = await import('fflate');
    const zip = zipSync({ 'a.txt': new TextEncoder().encode('Hallo '.repeat(50)) });
    const cfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(cfb, '__attach_version1.0_#00000000/__substg1.0_37010102', zip);
    const views = extractViews(Uint8Array.from(CFB.write(cfb, { type: 'array' }) as ArrayLike<number>), 'a.msg');
    expect(views.some((v) => v.includes('Hallo Hallo'))).toBe(true);
    expect(views).not.toContain(new TextDecoder('latin1').decode(zip));
  });

  it('draws a letter WinAnsi lacks as its base letter, so the truth is a name', async () => {
    const { winAnsiSafe } = await import('./office.ts');
    expect(winAnsiSafe('DURSUNOĞLU, Łukasz Müller → x')).toBe('DURSUNOGLU, Lukasz Müller -> x');
  });

  it('decompresses LZFu (MS-OXRTFCP example)', () => {
    // Compressed form of "{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\\r\\n" from the spec, section 4.1.
    const bytes = new Uint8Array(
      Buffer.from(
        '2d 00 00 00 2b 00 00 00 4c 5a 46 75 f1 c5 c7 a7 03 00 0a 00 72 63 70 67 31 32 35 42 32 0a f3 20 68 65 6c 09 00 20 62 77 05 b0 6c 64 7d 0a 80 0f a0'.replace(/ /g, ''),
        'hex',
      ),
    );
    const out = lzfuDecompress(bytes);
    expect(out).not.toBeNull();
    const s = Buffer.from(out as Uint8Array).toString('latin1');
    expect(s).toBe('{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n');
  });

  it('reads .msg-like CFB streams as UTF-16LE and decompresses the RTF body', () => {
    const doc = CFB.utils.cfb_new();
    CFB.utils.cfb_add(doc, '/__substg1.0_0037001F', Buffer.from('Freigabe Brückner', 'utf16le'));
    const rtf = Buffer.from(
      '2d 00 00 00 2b 00 00 00 4c 5a 46 75 f1 c5 c7 a7 03 00 0a 00 72 63 70 67 31 32 35 42 32 0a f3 20 68 65 6c 09 00 20 62 77 05 b0 6c 64 7d 0a 80 0f a0'.replace(/ /g, ''),
      'hex',
    );
    CFB.utils.cfb_add(doc, '/__substg1.0_10090102', rtf);
    const bytes = new Uint8Array(CFB.write(doc, { type: 'buffer' }) as Buffer);
    const text = extractViews(bytes, 'x.msg').join('\n');
    expect(text).toContain('Freigabe Brückner');
    expect(text).toContain('hello world');
  });

  it('decodes RTF escapes', () => {
    expect(rtfText("{\\rtf1 M\\'fcller \\u8364? Stra\\'dfe\\par}")).toBe('Müller € Straße\n');
  });
});
