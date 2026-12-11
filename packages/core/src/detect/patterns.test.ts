import { describe, expect, it } from 'vitest';
import { findPatterns } from './patterns.ts';

describe('phone numbers', () => {
  it('pass over long digit runs quickly, and still find a phone next to them', () => {
    const ids = ('0' + '1'.repeat(40) + 'x ').repeat(1000);
    const t = performance.now();
    const hits = findPatterns(`${ids}Tel. 089 1234567`);
    expect(performance.now() - t).toBeLessThan(200);
    expect(hits.map((h) => `${h.type} ${h.text}`)).toEqual(['phone 089 1234567']);
  });
});
