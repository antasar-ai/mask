// CSV and TSV (RFC 4180): delimiter detection, quoted fields with delimiters, quotes and line breaks,
// Excel's "sep=;" line and UTF-16 "Unicode text". Only changed cells are written back.

import type { FormatHandler, HandlerContext, SegmentContext } from '../types.ts';
import { decodeBytes, extOf } from './encoding.ts';
import { checkSize, finishText, rewriteRaw, verifyDecodes, withLimits } from './text.ts';
import type { Splice } from './text.ts';

export interface CsvCell {
  /** Raw span in the text, including quotes. */
  start: number;
  end: number;
  quoted: boolean;
  /** Unquoted value; line breaks as in the file. */
  value: string;
}

const CANDIDATES = [',', ';', '\t', '|'] as const;

/** Parses rows starting at `from`. Stops after maxRows rows. */
export function parseCsv(src: string, delim: string, from = 0, maxRows = Infinity): CsvCell[][] {
  const rows: CsvCell[][] = [];
  let row: CsvCell[] = [];
  let i = from;
  const n = src.length;
  if (i >= n) return rows;
  while (rows.length < maxRows) {
    const start = i;
    let value: string;
    let quoted = false;
    if (src[i] === '"') {
      quoted = true;
      let v = '';
      i++;
      for (;;) {
        const q = src.indexOf('"', i);
        if (q < 0) {
          // Unterminated quote: take the rest as the value.
          v += src.slice(i);
          i = n;
          break;
        }
        v += src.slice(i, q);
        if (src[q + 1] === '"') {
          v += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
      // Tolerate junk between the closing quote and the delimiter.
      while (i < n && src[i] !== delim && src[i] !== '\n' && src[i] !== '\r') v += src[i++];
      value = v;
    } else {
      let j = i;
      while (j < n && src[j] !== delim && src[j] !== '\n' && src[j] !== '\r') j++;
      value = src.slice(i, j);
      i = j;
    }
    row.push({ start, end: i, quoted, value });
    if (i >= n) {
      rows.push(row);
      break;
    }
    if (src[i] === delim) {
      i++;
      if (i >= n) {
        row.push({ start: i, end: i, quoted: false, value: '' });
        rows.push(row);
        break;
      }
      continue;
    }
    // Line break.
    i += src[i] === '\r' && src[i + 1] === '\n' ? 2 : 1;
    rows.push(row);
    row = [];
    if (i >= n) break;
  }
  return rows;
}

export function detectDelimiter(src: string, from: number, preferred: string): string {
  let best = preferred;
  let bestScore = 0;
  for (const d of [preferred, ...CANDIDATES.filter((c) => c !== preferred)]) {
    const rows = parseCsv(src, d, from, 30).filter((r) => !(r.length === 1 && r[0]!.value === ''));
    const width = rows[0]?.length ?? 0;
    if (width < 2) continue;
    const same = rows.filter((r) => r.length === width).length;
    const score = (same / rows.length) * 100 + Math.min(width, 50) / 100;
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

const NUMBER = /^[+-]?(?:\d{1,3}(?:[.,' ]\d{3})+|[1-9]\d{0,14}|0)(?:[.,]\d+)?%?$/;

function colName(i: number): string {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function majorityEol(src: string): string {
  const crlf = src.split('\r\n').length - 1;
  const lf = src.split('\n').length - 1 - crlf;
  return crlf >= lf && crlf > 0 ? '\r\n' : '\n';
}

async function processCsv(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input);
  const src = dec.text;
  const rewrite = withLimits(ctx.rewrite, dec);
  let from = 0;
  let delim = '';
  const sep = /^sep=(.)(\r\n|\n|\r)/i.exec(src);
  if (sep) {
    delim = sep[1]!;
    from = sep[0].length;
  }
  if (!delim) delim = detectDelimiter(src, from, extOf(ctx.path) === 'tsv' || dec.encoding.startsWith('utf-16') ? '\t' : ',');
  const eol = majorityEol(src);
  const rows = parseCsv(src, delim, from);
  const splices: Splice[] = [];
  const header = rows[0]?.map((c) => c.value.trim()) ?? [];
  const needsQuote = (s: string) => s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r');
  rows.forEach((row, r) => {
    const record = `row${r + 1}`;
    row.forEach((cell, c) => {
      const loc = `${colName(c)}${r + 1}`;
      let segCtx: SegmentContext;
      if (r === 0) segCtx = { kind: 'header-cell' };
      else {
        segCtx = { kind: 'cell', record };
        const field = header[c];
        if (field) segCtx.field = field;
        if (NUMBER.test(cell.value.trim())) segCtx.valueType = 'number';
      }
      const out = rewriteRaw(rewrite, cell.value, loc, segCtx, (s) => s, eol);
      if (out === undefined) return;
      const text = cell.quoted || needsQuote(out) ? `"${out.replace(/"/g, '""')}"` : out;
      splices.push({ start: cell.start, end: cell.end, text });
    });
  });
  return finishText(input, ctx, dec, splices);
}

export const csvHandler: FormatHandler = {
  id: 'csv',
  accepts: (name) => {
    const ext = extOf(name);
    return ext === 'csv' || ext === 'tsv' || ext === 'tab';
  },
  process: processCsv,
  verify: async (output) => verifyDecodes(output),
};
