import { describe, expect, it } from 'vitest';
import { distinctFiles, suggestPassword } from './parts.tsx';

describe('distinctFiles', () => {
  const f = (path: string) => ({ path, file: new File([path], path.split('/').pop()!) });

  it('gives a second file of the same path a name of its own, as files dragged from search results can share one', () => {
    const a = f('Mails/Angebot.eml');
    const b = f('Mails/Angebot.eml');
    const out = distinctFiles([a, f('Mails/Angebot (2).eml'), b, f('Mails/README')]);
    expect(out.map((x) => x.path)).toEqual(['Mails/Angebot (2).eml', 'Mails/Angebot (3).eml', 'Mails/Angebot.eml', 'Mails/README']);
    expect(out.find((x) => x.path === 'Mails/Angebot.eml')!.file).toBe(a.file);
    expect(out.find((x) => x.path === 'Mails/Angebot (3).eml')!.file).toBe(b.file);
    expect(distinctFiles([f('notes'), f('notes')]).map((x) => x.path)).toEqual(['notes', 'notes (2)']);
  });

  it('sorts by path, however the files were picked', () => {
    expect(distinctFiles([f('b/2.txt'), f('a.txt'), f('b/1.txt')]).map((x) => x.path)).toEqual(['a.txt', 'b/1.txt', 'b/2.txt']);
  });
});

describe('suggestPassword', () => {
  it('gives four groups of four signs that cannot be mixed up: 80 bits', () => {
    for (let i = 0; i < 100; i++) expect(suggestPassword()).toMatch(/^[2-9A-HJ-NP-Z]{4}(-[2-9A-HJ-NP-Z]{4}){3}$/);
  });

  it('never repeats itself', () => {
    expect(new Set(Array.from({ length: 1000 }, suggestPassword)).size).toBe(1000);
  });

  it('uses every sign about as often', () => {
    const count = new Map<string, number>();
    for (let i = 0; i < 2000; i++) for (const c of suggestPassword().replace(/-/g, '')) count.set(c, (count.get(c) ?? 0) + 1);
    // 32 000 signs over 32: 1 000 each expected; a biased pick would leave some far off
    expect(count.size).toBe(32);
    for (const n of count.values()) expect(n).toBeGreaterThan(800), expect(n).toBeLessThan(1200);
  });
});
