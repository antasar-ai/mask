import { describe, expect, it } from 'vitest';
import { OutputPaths, safePart } from './paths.ts';

describe('output paths', () => {
  it('keep a directory entry a directory and give a file renamed to nothing a name', () => {
    const p = new OutputPaths();
    expect(p.claim('d/', 'd/')).toBe('d/');
    expect(p.claim('f', '')).toBe('_');
  });

  it('keep folders that differ only in case together, and number files that collide', () => {
    const p = new OutputPaths();
    expect(p.claim('report/x.txt', 'report/x.txt')).toBe('report/x.txt');
    expect(p.claim('REPORT/y.txt', 'REPORT/y.txt')).toBe('report/y.txt');
    expect(p.claim('a.txt', 'a.txt')).toBe('a.txt');
    expect(p.claim('b.txt', 'A.TXT')).toBe('A (2).TXT');
  });

  it('make reserved and unsafe names safe', () => {
    expect(safePart('CON.txt', false)).toBe('_CON.txt');
    expect(safePart('a:b. ', false)).toBe('a_b');
  });
});
