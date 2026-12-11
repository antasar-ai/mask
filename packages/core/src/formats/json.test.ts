import { describe, expect, it } from 'vitest';
import { collectSegments, rewriteWith } from '../testing.ts';
import { fromUtf8, utf8 } from './encoding.ts';
import { jsonHandler } from './json.ts';

const jira = JSON.stringify(
  {
    issues: [
      { key: 'P-1', fields: { assignee: { displayName: 'Max Müller', emailAddress: 'max@example.com' }, points: 3 } },
      { key: 'P-2', fields: { assignee: { displayName: 'Erika Musterfrau' }, done: true, x: null } },
    ],
  },
  null,
  2,
);

describe('json handler', () => {
  it('emits values with grouped key paths and keys', async () => {
    const segs = await collectSegments(jsonHandler, utf8(jira), 'a.json');
    const max = segs.find((s) => s.text === 'Max Müller')!;
    expect(max.ctx).toMatchObject({ kind: 'json-value', field: 'issues[].fields.assignee.displayName', record: 'issues[0].fields.assignee' });
    expect(max.loc).toBe('issues[0].fields.assignee.displayName');
    expect(segs.find((s) => s.text === 'max@example.com')!.ctx.record).toBe(max.ctx.record);
    expect(segs.find((s) => s.text === 'Erika Musterfrau')!.loc).toBe('issues[1].fields.assignee.displayName');
    const key = segs.find((s) => s.text === 'displayName' && s.ctx.kind === 'json-key')!;
    expect(key.ctx.field).toBe('issues[].fields.assignee');
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('numbers repeated keys per object, so every loc stays unique', async () => {
    const src = '{"a":{"b":"Max"},"a":{"b":"Max"},"a~2":"x","c":[{"a":1},{"a":2}]}';
    const segs = await collectSegments(jsonHandler, utf8(src), 'a.json');
    expect(segs.map((s) => s.loc)).toEqual(['a#key', 'a.b#key', 'a.b', 'a~2#key', 'a~2.b#key', 'a~2.b', 'a~2~2#key', 'a~2~2', 'c#key', 'c[0].a#key', 'c[1].a#key']);
    const { output } = await rewriteWith(jsonHandler, utf8(src), { Max: 'Ben' }, 'a.json');
    expect(fromUtf8(output)).toBe(src.replaceAll('Max', 'Ben'));
  });

  it('unescapes for the segment and re-escapes on write', async () => {
    const src = '{"name":"J\\u00fcrgen \\"Max\\" M\\u00fcller","url":"http:\\/\\/x.de\\/Max","Max M\\u00fcller":1,"plain":"Max ü"}';
    const segs = await collectSegments(jsonHandler, utf8(src), 'a.json');
    expect(segs.map((s) => s.text)).toContain('Jürgen "Max" Müller');
    expect(segs.find((s) => s.ctx.kind === 'json-key' && s.text === 'Max Müller')).toBeTruthy();
    const { output } = await rewriteWith(jsonHandler, utf8(src), { Max: 'Björn' }, 'a.json');
    const out = fromUtf8(output);
    expect(out).toBe('{"name":"J\\u00fcrgen \\"Bj\\u00f6rn\\" M\\u00fcller","url":"http:\\/\\/x.de\\/Björn","Bj\\u00f6rn M\\u00fcller":1,"plain":"Björn ü"}');
    expect(JSON.parse(out).name).toBe('Jürgen "Björn" Müller');
  });

  it('keeps ASCII-only files ASCII', async () => {
    const src = '{"a":"J\\u00fcrgen","b":"Max"}';
    const { output } = await rewriteWith(jsonHandler, utf8(src), { Max: 'Björn' }, 'a.json');
    expect(fromUtf8(output)).toBe('{"a":"J\\u00fcrgen","b":"Bj\\u00f6rn"}');
  });

  it('returns identical bytes without edits and handles JSON Lines', async () => {
    const input = utf8('{"user":"Max"}\n{"user":"Erika"}\n');
    expect((await rewriteWith(jsonHandler, input, { Nobody: 'x' }, 'a.jsonl')).output).toBe(input);
    const segs = await collectSegments(jsonHandler, input, 'a.jsonl');
    expect(segs.filter((s) => s.ctx.kind === 'json-value').map((s) => [s.loc, s.ctx.field])).toEqual([
      ['[0].user', 'user'],
      ['[1].user', 'user'],
    ]);
    const { output } = await rewriteWith(jsonHandler, input, { Erika: 'Person B' }, 'a.jsonl');
    expect(fromUtf8(output)).toBe('{"user":"Max"}\n{"user":"Person B"}\n');
  });

  it('verifies output', async () => {
    expect((await jsonHandler.verify(utf8('{"a":[1,2]}'), {} as never)).ok).toBe(true);
    expect((await jsonHandler.verify(utf8('{"a":[1,2}'), {} as never)).ok).toBe(false);
  });
});

describe('json numbers', () => {
  it('are segments too, so a phone or staff number under a cued key is replaced', async () => {
    const src = '{"name": "Max", "phone": 491711234567, "personalnummer": 4711, "points": 3}';
    const segs = await collectSegments(jsonHandler, utf8(src), 'a.json');
    expect(segs.find((s) => s.text === '491711234567')!.ctx).toMatchObject({ kind: 'json-value', field: 'phone', valueType: 'number' });
    const { output } = await rewriteWith(jsonHandler, utf8(src), { '491711234567': '[phone]' });
    expect(JSON.parse(fromUtf8(output))).toEqual({ name: 'Max', phone: '[phone]', personalnummer: 4711, points: 3 });
  });
});
