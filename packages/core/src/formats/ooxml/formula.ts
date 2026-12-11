// Excel formulas: find string literals and sheet references, and rebuild a formula with new literals,
// renamed sheets and renamed table columns. Not an evaluator; it only knows enough syntax to tell
// literals, quoted sheet names and structured references from everything else.

/** What Excel allows in a sheet name. */
export const SHEET_LIMITS = { maxLength: 31, forbidden: '[]:*?/\\' };

/** A replacement made into a valid sheet name; empty when nothing is left of it. */
export function cleanSheetName(s: string): string {
  return s.replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').slice(0, 31).trim();
}

export interface FormulaPart {
  type: 'str' | 'sheet' | 'struct' | 'text';
  start: number;
  end: number;
  /** 'str': the unescaped literal. */
  value?: string;
  /** 'sheet': external prefix ("[1]" or a path with "[Book.xlsx]"), sheet names (two for 3D references), quoted. */
  ext?: string;
  names?: string[];
  quoted?: boolean;
}

const IDENT_START = /[A-Za-z_\\ -￿]/;
const IDENT = /[A-Za-z0-9_.\\ -￿]/;

export function tokenizeFormula(f: string): FormulaPart[] {
  const out: FormulaPart[] = [];
  let i = 0;
  let textStart = 0;
  const n = f.length;
  const flush = (to: number) => {
    if (to > textStart) out.push({ type: 'text', start: textStart, end: to });
  };
  while (i < n) {
    const c = f[i]!;
    if (c === '"') {
      let j = i + 1;
      let v = '';
      for (;;) {
        const q = f.indexOf('"', j);
        if (q < 0) {
          v += f.slice(j);
          j = n;
          break;
        }
        v += f.slice(j, q);
        if (f[q + 1] === '"') {
          v += '"';
          j = q + 2;
        } else {
          j = q + 1;
          break;
        }
      }
      flush(i);
      out.push({ type: 'str', start: i, end: j, value: v });
      i = textStart = j;
    } else if (c === "'") {
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < n) {
        const q = f.indexOf("'", j);
        if (q < 0) break;
        inner += f.slice(j, q);
        if (f[q + 1] === "'") {
          inner += "'";
          j = q + 2;
        } else {
          j = q + 1;
          closed = true;
          break;
        }
      }
      if (closed && f[j] === '!') {
        flush(i);
        const { ext, names } = splitSheet(inner);
        out.push({ type: 'sheet', start: i, end: j + 1, ext, names, quoted: true });
        i = textStart = j + 1;
      } else i = closed ? j : n;
    } else if (c === '[') {
      const m = /^\[(\d+)\]/.exec(f.slice(i, i + 12));
      if (m) {
        const after = i + m[0].length;
        const id = readIdent(f, after);
        if (id && f[id.end] === '!') {
          flush(i);
          out.push({ type: 'sheet', start: i, end: id.end + 1, ext: m[0], names: id.names, quoted: false });
          i = textStart = id.end + 1;
          continue;
        }
        i = after;
        continue;
      }
      // Structured reference: balanced brackets with ' as escape character.
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        const d = f[j]!;
        if (d === "'") {
          j++;
          continue;
        }
        if (d === '[') depth++;
        else if (d === ']') {
          depth--;
          if (depth === 0) break;
        }
      }
      flush(i);
      out.push({ type: 'struct', start: i, end: Math.min(j + 1, n) });
      i = textStart = Math.min(j + 1, n);
    } else if (IDENT_START.test(c) && (i === 0 || !IDENT.test(f[i - 1]!))) {
      const id = readIdent(f, i);
      if (id && f[id.end] === '!') {
        flush(i);
        out.push({ type: 'sheet', start: i, end: id.end + 1, names: id.names, quoted: false });
        i = textStart = id.end + 1;
      } else i = id ? id.end : i + 1;
    } else i++;
  }
  flush(n);
  return out;
}

function readIdent(f: string, from: number): { end: number; names: string[] } | undefined {
  let j = from;
  if (j >= f.length || !IDENT_START.test(f[j]!)) {
    // Sheet names may start with a digit only when quoted; accept digits for external refs like [1]2024!A1? No.
    return undefined;
  }
  while (j < f.length && IDENT.test(f[j]!)) j++;
  const first = f.slice(from, j);
  if (f[j] === ':' && j + 1 < f.length && IDENT_START.test(f[j + 1]!)) {
    let k = j + 1;
    while (k < f.length && IDENT.test(f[k]!)) k++;
    if (f[k] === '!') return { end: k, names: [first, f.slice(j + 1, k)] };
  }
  return { end: j, names: [first] };
}

function splitSheet(inner: string): { ext?: string; names: string[] } {
  let ext: string | undefined;
  let rest = inner;
  const close = inner.lastIndexOf(']');
  if (close >= 0 && inner.includes('[')) {
    ext = inner.slice(0, close + 1);
    rest = inner.slice(close + 1);
  }
  const names = rest.includes(':') ? rest.split(':') : [rest];
  return ext !== undefined ? { ext, names } : { names };
}

export function stringLiterals(f: string): FormulaPart[] {
  if (!f.includes('"')) return [];
  return tokenizeFormula(f).filter((p) => p.type === 'str');
}

const PLAIN_SHEET = /^[A-Za-z_ -￿][A-Za-z0-9_. -￿]*$/;
const CELL_LIKE = /^([A-Za-z]{1,3}[0-9]+|[Rr][0-9]*[Cc][0-9]*|TRUE|FALSE)$/i;

export function formatSheetPrefix(ext: string | undefined, names: readonly string[], quoted: boolean): string {
  const needQuote = quoted || names.some((n) => !PLAIN_SHEET.test(n) || CELL_LIKE.test(n)) || (ext !== undefined && !/^\[\d+\]$/.test(ext));
  const body = (ext ?? '') + names.join(':');
  return needQuote ? `'${body.replace(/'/g, "''")}'!` : `${body}!`;
}

export interface FormulaRewrite {
  /** New values for string literals, by literal index. */
  literals?: ReadonlyMap<number, string>;
  /** New name of a sheet, or undefined to keep it. ext is the external prefix, if any. */
  sheet?: (name: string, ext: string | undefined) => string | undefined;
  /** New name of a table column, or undefined to keep it. */
  column?: (name: string) => string | undefined;
}

export function rewriteFormula(f: string, rw: FormulaRewrite): string {
  const parts = tokenizeFormula(f);
  let out = '';
  let lit = 0;
  for (const p of parts) {
    const raw = f.slice(p.start, p.end);
    if (p.type === 'str') {
      const v = rw.literals?.get(lit++);
      out += v === undefined ? raw : `"${v.replace(/"/g, '""')}"`;
    } else if (p.type === 'sheet' && rw.sheet) {
      let changed = false;
      const names = p.names!.map((n) => {
        const r = rw.sheet!(n, p.ext);
        if (r !== undefined && r !== n) changed = true;
        return r ?? n;
      });
      out += changed ? formatSheetPrefix(p.ext, names, p.quoted ?? false) : raw;
    } else if (p.type === 'struct' && rw.column) {
      out += raw.replace(/\[((?:'.|[^[\]'])*)\]/g, (m, inner: string) => {
        if (inner.startsWith('#')) return m;
        const at = inner.startsWith('@') ? '@' : '';
        const name = inner.slice(at.length).replace(/'(.)/g, '$1');
        const r = rw.column!(name);
        return r === undefined || r === name ? m : `[${at}${r.replace(/(['[\]#])/g, "'$1")}]`;
      });
    } else out += raw;
  }
  return out;
}

/** Excel column letters for a 0-based index. */
export function colName(i: number): string {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Parses "B12" into 0-based column and 1-based row. */
export function parseRef(ref: string): { col: number; row: number } | undefined {
  const m = /^\$?([A-Za-z]{1,3})\$?([0-9]+)$/.exec(ref);
  if (!m) return undefined;
  let col = 0;
  for (const ch of m[1]!.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: parseInt(m[2]!, 10) };
}
