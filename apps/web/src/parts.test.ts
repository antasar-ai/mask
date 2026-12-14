import { describe, expect, it } from 'vitest';
import { distinctFiles } from './parts.tsx';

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
