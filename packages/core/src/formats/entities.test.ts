import { describe, expect, it } from 'vitest';
import { decodeEntities, decodeHtml, decodeHtmlEntities } from './entities.ts';

describe('character references', () => {
  it('XML: five names, numeric references, and out-of-range references stay as written', () => {
    expect(decodeEntities('&lt;M&#252;ller&gt; &amp; &#x4D;ax &nbsp; &uuml;')).toBe('<Müller> & Max &nbsp; &uuml;');
    expect(decodeEntities('a &#99999999; b &#x110000; c')).toBe('a &#99999999; b &#x110000; c');
  });

  it('HTML: names from both former tables, windows-1252 for 128-159, U+FFFD for invalid code points', () => {
    expect(decodeHtmlEntities('J&uuml;rgen &Yuml; &check; &hyphen; &oline; &#150; &#99999999; &#xD800;')).toBe('Jürgen Ÿ ✓ ‐ ‾ – � �');
    expect(decodeHtmlEntities('a&amp b &uuml c &#252 &notanentity;')).toBe('a& b &uuml c ü &notanentity;');
  });

  it('keeps the raw offset of every decoded unit', () => {
    const d = decodeHtml('x&amp;y&#x1F600;z');
    expect(d.text).toBe('x&y\u{1F600}z');
    expect([...d.pos]).toEqual([0, 1, 6, 7, 7, 16, 17]);
  });
});
