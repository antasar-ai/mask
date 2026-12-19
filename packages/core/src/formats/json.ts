// JSON and JSON Lines. A tokenizer with offsets: only changed strings are re-escaped and spliced in,
// the rest of the file keeps its bytes.

import { SkipFileError } from '../types.ts';
import type { FormatHandler, HandlerContext, SegmentContext, VerifyResult } from '../types.ts';
import { decodeBytes, extOf } from './encoding.ts';
import { rewriteHtml } from './html.ts';
import { checkSize, finishText, rewriteText, withLimits } from './text.ts';
import type { Splice } from './text.ts';

export interface JsonString {
  /** Raw span including the quotes. */
  start: number;
  end: number;
  value: string;
  isKey: boolean;
  /** Key path with [] for array elements, e.g. "issues[].fields.assignee.displayName". */
  path: string;
  /** Same with real indices, e.g. "issues[3].fields.assignee.displayName". Unique per value: a repeated key gets ~2, ~3. */
  loc: string;
  /** Path of the object the string belongs to, with indices. */
  record: string;
  /** A number, not a string: a phone or staff number can be written without quotes. */
  number?: boolean;
}

interface Frame {
  type: 'obj' | 'arr';
  path: string;
  loc: string;
  expectKey: boolean;
  key: string;
  /** The key as it appears in loc: a repeated key is numbered. */
  locKey: string;
  /** Keys seen in this object, with their count. */
  keys?: Map<string, number>;
  index: number;
}

const join = (base: string, key: string) => (base ? `${base}.${key}` : key);

/** Walks every string of one or more concatenated JSON values (JSON Lines). Throws on malformed input. */
export function scanJson(src: string, visit: (s: JsonString) => void, multi = false): void {
  const stack: Frame[] = [];
  let doc = 0;
  let i = 0;
  const n = src.length;
  const fail = (msg: string): never => {
    throw new SkipFileError('invalid-json', `${msg} at offset ${i}`);
  };
  // Path of a value about to start in the current frame.
  const valuePath = (): { path: string; loc: string } => {
    const top = stack[stack.length - 1];
    if (!top) return multi || doc > 0 ? { path: '', loc: `[${doc}]` } : { path: '', loc: '' };
    if (top.type === 'arr') return { path: `${top.path}[]`, loc: `${top.loc}[${top.index}]` };
    return { path: join(top.path, top.key), loc: join(top.loc, top.locKey) };
  };
  while (i < n) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿') {
      i++;
      continue;
    }
    const top = stack[stack.length - 1];
    if (c === '{' || c === '[') {
      const p = valuePath();
      stack.push({ type: c === '{' ? 'obj' : 'arr', path: p.path, loc: p.loc, expectKey: c === '{', key: '', locKey: '', index: 0 });
      i++;
    } else if (c === '}' || c === ']') {
      if (!top || (c === '}') !== (top.type === 'obj')) fail(`unexpected ${c}`);
      stack.pop();
      i++;
      if (!stack.length) doc++;
    } else if (c === ',') {
      if (!top) fail('unexpected ,');
      if (top!.type === 'obj') top!.expectKey = true;
      else top!.index++;
      i++;
    } else if (c === ':') {
      if (!top || top.type !== 'obj') fail('unexpected :');
      i++;
    } else if (c === '"') {
      const start = i;
      i++;
      let escaped = false;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\') {
          escaped = true;
          i++;
        }
        i++;
      }
      if (i >= n) fail('unterminated string');
      i++;
      const raw = src.slice(start, i);
      let value: string;
      try {
        value = escaped ? (JSON.parse(raw) as string) : raw.slice(1, -1);
      } catch {
        value = fail('bad string escape');
      }
      if (top && top.type === 'obj' && top.expectKey) {
        const keys = (top.keys ??= new Map());
        const count = (keys.get(value) ?? 0) + 1;
        keys.set(value, count);
        let locKey = value;
        if (count > 1) {
          locKey = `${value}~${count}`;
          keys.set(locKey, (keys.get(locKey) ?? 0) + 1); // a later key spelled "a~2" gets numbered too
        }
        visit({ start, end: i, value, isKey: true, path: top.path, loc: `${join(top.loc, locKey)}#key`, record: top.loc });
        top.key = value;
        top.locKey = locKey;
        top.expectKey = false;
      } else {
        const p = valuePath();
        const record = top ? top.loc : '';
        visit({ start, end: i, value, isKey: false, path: p.path, loc: p.loc, record });
        if (!top) doc++;
      }
    } else {
      // number, true, false, null
      const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(src.slice(i, i + 64));
      if (!m) fail(`unexpected ${JSON.stringify(c)}`);
      if (/^\d{3}/.test(m![0]) && (!top || top.type === 'arr' || !top.expectKey)) {
        const p = valuePath();
        visit({ start: i, end: i + m![0].length, value: m![0], isKey: false, path: p.path, loc: p.loc, record: top ? top.loc : '', number: true });
      }
      i += m![0].length;
      if (!top) doc++;
    }
  }
  if (stack.length) fail('unexpected end');
}

/** Escapes like the original string: keeps \u escapes for non-ASCII and \/ when the source used them. */
const NON_ASCII_ESCAPE = /\\u00[89a-fA-F][0-9a-fA-F]|\\u0[1-9a-fA-F][0-9a-fA-F]{2}|\\u[1-9a-fA-F][0-9a-fA-F]{3}/;

/** Whether the file writes all non-ASCII characters as \u escapes (Python's json.dumps default). */
export function asciiOnlyJson(src: string): boolean {
  return NON_ASCII_ESCAPE.test(src) && !/[^\x00-\x7f\ufeff]/.test(src);
}

export function escapeJson(value: string, originalRaw: string, asciiOnly = false): string {
  let s = JSON.stringify(value);
  if (asciiOnly || NON_ASCII_ESCAPE.test(originalRaw)) {
    s = s.replace(/[\u0080-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
  if (originalRaw.includes('\\/')) s = s.replace(/\//g, '\\/');
  return s;
}

async function processJson(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input);
  const src = dec.text;
  const multi = MULTI_EXTS.has(extOf(ctx.path));
  validateJson(src, multi);
  // ADF mentions and Jira history objects carry their meaning in a sibling
  // property. Resolve it independently of key order. Other node IDs stay IDs.
  const mentions = new Set<string>();
  const changes = new Set<string>();
  if (src.includes('mention') || src.includes('changelog') || src.includes('histories')) {
    scanJson(src, (s) => {
      if (s.isKey) return;
      if (s.value === 'mention' && /(?:^|\.)type$/.test(s.path)) mentions.add(join(s.record, 'attrs'));
      if (/(?:^|\.)histories\[\]\.items\[\]\.field(?:Id)?$/.test(s.path) && /^(assignee|reporter|creator)$/i.test(s.value)) changes.add(s.record);
    }, multi);
  }
  const rewrite = withLimits(ctx.rewrite, dec);
  const splices: Splice[] = [];
  const asciiOnly = asciiOnlyJson(src);
  scanJson(src, (s) => {
    const loc = s.loc || '$';
    const segCtx: SegmentContext = s.isKey ? { kind: 'json-key' } : { kind: 'json-value', record: s.record || '$' };
    if (s.path) segCtx.field = s.path;
    if (s.number) segCtx.valueType = 'number';
    if (!s.isKey && mentions.has(s.record)) {
      if (s.path.endsWith('.id')) segCtx.field = 'mention.accountId';
      if (s.path.endsWith('.text')) segCtx.field = 'mention.displayName';
    }
    if (!s.isKey && changes.has(s.record)) {
      if (/\.(from|to)$/.test(s.path)) segCtx.field = 'user.accountId';
      if (/\.(from|to)String$/.test(s.path)) segCtx.field = 'user.displayName';
    }
    // Rendered Jira fields contain HTML. Decode entities and inline runs for the
    // model, then escape edits back into their original nodes before JSON quoting.
    const html = !s.isKey && /(?:^|\.)renderedFields\./.test(s.path) && /<[a-z][^>]*>/i.test(s.value);
    if (html && /data:image\//i.test(s.value)) ctx.issue({ level: 'info', code: 'image-not-checked', message: 'Images in rendered HTML were not checked.' });
    const out = html ? rewriteHtml(s.value, { loc, record: s.record, rewrite }) : rewriteText(rewrite, s.value, loc, segCtx);
    // a replaced number is written as a string: a stand-in is no number
    if (out !== undefined) splices.push({ start: s.start, end: s.end, text: s.number ? JSON.stringify(out) : escapeJson(out, src.slice(s.start, s.end), asciiOnly) });
  }, multi);
  return finishText(input, ctx, dec, splices);
}

const MULTI_EXTS = new Set(['jsonl', 'ndjson']);
const JSON_EXTS = new Set(['json', 'jsonl', 'ndjson', 'geojson', 'har', 'ipynb', 'webmanifest']);

// The streaming walker locates values but does not enforce commas, colons or number
// syntax. Check the actual grammar without serialising numbers through JavaScript.
function validateJson(text: string, multi: boolean) {
  try {
    if (!multi) JSON.parse(text);
    else {
      for (const line of text.matchAll(/[^\r\n]+/g)) if (line[0].trim()) JSON.parse(line[0]);
    }
  } catch {
    throw new SkipFileError('invalid-json', 'The JSON is incomplete or malformed.');
  }
}

export const jsonHandler: FormatHandler = {
  id: 'json',
  accepts: (name) => JSON_EXTS.has(extOf(name)),
  process: processJson,
  verify: async (output, ctx): Promise<VerifyResult> => {
    try {
      validateJson(decodeBytes(output).text, MULTI_EXTS.has(extOf(ctx.path ?? '')));
      return { ok: true, problems: [] };
    } catch (e) {
      return { ok: false, problems: [(e as Error).message] };
    }
  },
};
