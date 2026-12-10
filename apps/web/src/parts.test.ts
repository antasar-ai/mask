import { describe, expect, it } from 'vitest';
import { suggestPassword } from './parts.tsx';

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
