import { describe, expect, it } from 'vitest';
import { skipRule } from './settings.ts';

describe('skipRule', () => {
  const out = (rules: string[], paths: string[]) => paths.filter(skipRule(rules));
  const paths = ['Deal/Contract.PDF', 'Deal/Drafts/old.docx', 'Deal/notes.txt', 'Deal/Invoice 2024.xlsx', 'Deal/pdf-guide.txt', 'drafts.txt'];

  it('leaves out a file type', () => expect(out(['.pdf'], paths)).toEqual(['Deal/Contract.PDF']));
  it('leaves out a folder at any depth, not a file of that name', () => expect(out(['Drafts/'], paths)).toEqual(['Deal/Drafts/old.docx']));
  it('matches a name with a star', () => expect(out(['invoice*'], paths)).toEqual(['Deal/Invoice 2024.xlsx']));
  it('matches a plain word in a folder or a file name', () => expect(out(['drafts'], paths)).toEqual(['Deal/Drafts/old.docx', 'drafts.txt']));
  it('takes several rules and leaves the rest', () => expect(out(['.pdf', 'notes'], paths)).toEqual(['Deal/Contract.PDF', 'Deal/notes.txt']));
  it('treats dots and brackets in a rule as plain text', () => expect(out(['*(1).txt'], ['a/b(1).txt', 'a/b1.txt'])).toEqual(['a/b(1).txt']));
  it('leaves out nothing without rules', () => expect(out([], paths)).toEqual([]));
});
