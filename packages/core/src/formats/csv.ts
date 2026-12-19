// CSV and TSV (RFC 4180): delimiter detection, quoted fields with delimiters, quotes and line breaks,
// Excel's "sep=;" line and UTF-16 "Unicode text". Only changed cells are written back.

import { SkipFileError, type FormatHandler, type HandlerContext, type SegmentContext } from '../types.ts';
import { decodeBytes, extOf } from './encoding.ts';
import { checkSize, finishText, rewriteRaw, withLimits } from './text.ts';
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
  return [...csvRows(src, delim, from, maxRows)];
}

// Keep only the current row and header alive while scanning a spreadsheet export.
function* csvRows(src: string, delim: string, from = 0, maxRows = Infinity, sniff = false): Generator<CsvCell[]> {
  let row: CsvCell[] = [];
  let i = from;
  const n = src.length;
  if (i >= n) return;
  while (maxRows > 0) {
    const start = i;
    let value: string;
    let end: number;
    const quoted = src[i] === '"';
    if (quoted) {
      let v = '';
      i++;
      for (;;) {
        const q = src.indexOf('"', i);
        if (q < 0) {
          if (!sniff) throw new SkipFileError('invalid-csv', 'Unclosed quoted field in the table.');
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
      // Some exporters leave spaces after the closing quote. Keep them outside the field.
      const close = i;
      while (i < n && src[i] !== delim && (src[i] === ' ' || src[i] === '\t')) i++;
      if (i < n && src[i] !== delim && src[i] !== '\n' && src[i] !== '\r') {
        if (!sniff) throw new SkipFileError('invalid-csv', 'Unexpected text after a quoted field.');
        while (i < n && src[i] !== delim && src[i] !== '\n' && src[i] !== '\r') i++;
      }
      end = close;
      value = v;
    } else {
      let j = i;
      while (j < n && src[j] !== delim && src[j] !== '\n' && src[j] !== '\r') j++;
      value = src.slice(i, j);
      end = i = j;
    }
    row.push({ start, end, quoted, value });
    if (i >= n) {
      yield row;
      break;
    }
    if (src[i] === delim) {
      i++;
      if (i >= n) {
        row.push({ start: i, end: i, quoted: false, value: '' });
        yield row;
        break;
      }
      continue;
    }
    // Line break.
    i += src[i] === '\r' && src[i + 1] === '\n' ? 2 : 1;
    yield row;
    maxRows--;
    row = [];
    if (i >= n) break;
  }
}

export function detectDelimiter(src: string, from: number, preferred: string): string {
  let best = preferred;
  let bestScore = 0;
  for (const d of [preferred, ...CANDIDATES.filter((c) => c !== preferred)]) {
    const rows = [...csvRows(src, d, from, 30, true)].filter((r) => !(r.length === 1 && r[0]!.value === ''));
    const width = rows[0]?.length ?? 0;
    if (width < 2) continue;
    const same = rows.filter((r) => r.length === width).length;
    // An explicit TSV and consistently separated tabs outweigh punctuation inside descriptions.
    if (d === '\t' && preferred === '\t' && same === rows.length) return d;
    const score = (same / rows.length) * 100 + (d === '\t' ? 1 : 0) + Math.min(width, 50) / 100;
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
  let crlf = 0, lf = 0;
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) {
    if (src[i - 1] === '\r') crlf++;
    else lf++;
  }
  return crlf >= lf && crlf > 0 ? '\r\n' : '\n';
}

function dialect(src: string, path: string, encoding: string) {
  const sep = /^(?:sep=([^"\r\n])|"sep=([^"\r\n])")(?:\r\n|\n|\r)/i.exec(src);
  if (sep) return { delim: (sep[1] ?? sep[2])!, from: sep[0].length };
  const preferred = /^(tsv|tab)$/.test(extOf(path)) || encoding.startsWith('utf-16') ? '\t' : ',';
  return { delim: detectDelimiter(src, 0, preferred), from: 0 };
}

// The original may have empty or uneven rows. Check each width in order, even
// when a quoted replacement adds line breaks. Store runs, not a copy of the table.
type Width = { columns: number; rows: number };
const expected = new WeakMap<Uint8Array, { delim: string; from: number; widths: Width[] }>();

async function processCsv(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input);
  const src = dec.text;
  const rewrite = withLimits(ctx.rewrite, dec);
  const { delim, from } = dialect(src, ctx.path, dec.encoding);
  const widths: Width[] = [];
  const eol = majorityEol(src);
  const rows = csvRows(src, delim, from);
  const splices: Splice[] = [];
  let header: string[] | undefined;
  const needsQuote = (s: string) => s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r');
  let r = -1;
  for (const row of rows) {
    r++;
    if (ctx.mode === 'write') {
      const previous = widths.at(-1);
      if (previous?.columns === row.length) previous.rows++;
      else widths.push({ columns: row.length, rows: 1 });
    }
    const isHeader = !header;
    if (!header && row.some((c) => c.value.trim())) header = row.map((c) => c.value.trim());
    const record = `row${r + 1}`;
    row.forEach((cell, c) => {
      const loc = `${colName(c)}${r + 1}`;
      let segCtx: SegmentContext;
      if (isHeader) segCtx = { kind: 'header-cell' };
      else {
        segCtx = { kind: 'cell', record };
        const field = header?.[c];
        if (field) segCtx.field = field;
        if (NUMBER.test(cell.value.trim())) segCtx.valueType = 'number';
      }
      const out = rewriteRaw(rewrite, cell.value, loc, segCtx, (s) => s, eol);
      if (out === undefined) return;
      const text = cell.quoted || needsQuote(out) ? `"${out.replace(/"/g, '""')}"` : out;
      splices.push({ start: cell.start, end: cell.end, text });
    });
  }
  const output = finishText(input, ctx, dec, splices);
  if (ctx.mode === 'write') expected.set(output, { delim, from, widths });
  return output;
}

export const csvHandler: FormatHandler = {
  id: 'csv',
  accepts: (name) => {
    const ext = extOf(name);
    return ext === 'csv' || ext === 'tsv' || ext === 'tab';
  },
  process: processCsv,
  async verify(output, ctx) {
    const { text, encoding } = decodeBytes(output);
    const shape = expected.get(output);
    const { delim, from } = shape ?? dialect(text, ctx?.path ?? '', encoding);
    let run = 0, used = 0;
    const changed = { ok: false, problems: ['The number of rows or columns changed.'] };
    try {
      for (const row of csvRows(text, delim, from)) {
        if (!shape) continue;
        const width = shape.widths[run];
        if (width?.columns !== row.length) return changed;
        if (++used === width.rows) {
          run++;
          used = 0;
        }
      }
      if (shape && run !== shape.widths.length) return changed;
      return { ok: true, problems: [] };
    } catch (e) {
      return { ok: false, problems: [(e as Error).message] };
    }
  },
};
