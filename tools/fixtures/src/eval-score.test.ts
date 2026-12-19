import { expect, it } from 'vitest';
import { coverage, readExample } from './eval-score.ts';

it('counts split replacements once, including short names, and exposes partial edits and overreach', () => {
  const example = { text: 'Li Ho, Atlas AG, 123', spans: [
    { start: 0, end: 5, label: 'person' },
    { start: 7, end: 15, label: 'org' },
    { start: 17, end: 20, label: 'id' },
  ] };
  const { results, outside } = coverage(example, [{ start: 0, end: 2 }, { start: 3, end: 6 }, { start: 7, end: 12 }]);
  expect(results.map((r) => r.status)).toEqual(['full', 'partial', 'missed']);
  expect(outside).toBe(1);
  expect(coverage({ ...example, spans: [] }, [{ start: 0, end: 5 }]).outside).toBe(4);
});

it('checks external annotations against the text and converts offsets after emoji', () => {
  const line = (start: number) => JSON.stringify({ text: '😀 Zoë', entities: [{ start, end: 5, type: 'person_name', text: 'Zoë' }] });
  expect(readExample(line(2), 0).spans).toEqual([{ start: 3, end: 6, label: 'person_name' }]);
  expect(() => readExample(line(1), 1)).toThrow('line 2');
  expect(() => readExample('{"text":"missing labels"}', 0)).toThrow('line 1');
});
