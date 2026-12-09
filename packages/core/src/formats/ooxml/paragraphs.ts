// Paragraphs and tables of WordprocessingML (w:p, w:tbl) and DrawingML (a:p, a:tbl).
// A paragraph's visible text is joined across runs, hyperlinks, insertions, smart tags and content
// controls; deleted text and field codes become separate units. Table cells get kind 'cell' with the
// column header as field when the first row looks like a header.

import type { SegmentKind } from '../../types.ts';
import { isNumeric, UnitBuilder, type PieceEncoding, type Unit, type XmlPart } from './xmlpart.ts';

type Role = 'main' | 'del' | 'instr';

const TEXT: Record<string, { role: Role; enc: PieceEncoding }> = {
  'w:t': { role: 'main', enc: 'xml' },
  'm:t': { role: 'main', enc: 'xml' },
  'a:t': { role: 'main', enc: 'xstr-dml' },
  'w:delText': { role: 'del', enc: 'xml' },
  'w:instrText': { role: 'instr', enc: 'xml' },
  'w:delInstrText': { role: 'instr', enc: 'xml' },
};

/** Inline elements that stand for a character, keyed by name, with the parent they must have. */
const ATOMS: Record<string, { parent: string; ch: string }> = {
  'w:tab': { parent: 'w:r', ch: '\t' },
  'w:br': { parent: 'w:r', ch: '\n' },
  'w:cr': { parent: 'w:r', ch: '\n' },
  'w:noBreakHyphen': { parent: 'w:r', ch: '-' },
  'a:br': { parent: 'a:p', ch: '\n' },
};

const PARA = new Set(['w:p', 'a:p']);
// Text boxes inside a table cell start a new flow: their paragraphs are not cell text.
const ISOLATE = new Set(['w:txbxContent']);

interface TableState {
  id: number;
  row: number;
  col: number;
  cellCol: number;
  cellSpan: number;
  inCell: boolean;
  headerFlag: boolean;
}

interface Para {
  open: number;
  index: number;
  main: UnitBuilder;
  del: UnitBuilder;
  instr: UnitBuilder;
  cell?: { table: number; row: number; col: number; span: number };
}

export interface CellMeta {
  table: number;
  row: number;
  col: number;
  span: number;
}

/**
 * Units for every paragraph in the part. Table cells are resolved to kind 'cell' / 'header-cell'.
 * Paragraph locs are "<part>#p<n>" in document order; deleted text "#p<n>/del", field codes "#p<n>/instr".
 */
export function paragraphUnits(px: XmlPart): Unit[] {
  const part = px.name;
  const units: Unit[] = [];
  const paras: Para[] = [];
  // null marks a text box boundary: tables outside it do not apply inside.
  const tables: (TableState | null)[] = [];
  const headerFlags = new Map<number, boolean>();
  let tableCount = 0;
  let paraCount = 0;
  let delDepth = 0;
  const toks = px.tokens;
  const curTable = () => {
    const t = tables[tables.length - 1];
    return t ?? undefined;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const type = t.type;
    if (type === 'text' || type === 'cdata') {
      const p = paras[paras.length - 1];
      if (!p) continue;
      const pn = px.parentName(i);
      const spec = pn ? TEXT[pn] : undefined;
      if (!spec) continue;
      const b = spec.role === 'main' ? p.main : spec.role === 'del' ? p.del : p.instr;
      b.addText(px, i, spec.enc, px.parent[i]!);
      continue;
    }
    const name = px.canon[i];
    if (!name) continue;
    if (type === 'open' || type === 'selfclose') {
      if (PARA.has(name)) {
        if (type === 'selfclose') {
          paraCount++;
          continue;
        }
        const p: Para = { open: i, index: paraCount++, main: new UnitBuilder(), del: new UnitBuilder(), instr: new UnitBuilder() };
        const tb = curTable();
        if (tb && tb.inCell) p.cell = { table: tb.id, row: tb.row, col: tb.cellCol, span: tb.cellSpan };
        paras.push(p);
        continue;
      }
      const atom = ATOMS[name];
      if (atom) {
        const p = paras[paras.length - 1];
        if (p && px.parentName(i) === atom.parent) (delDepth > 0 ? p.del : p.main).addAtom(i, atom.ch);
        continue;
      }
      if (type === 'open' && ISOLATE.has(name)) {
        tables.push(null);
        continue;
      }
      switch (name) {
        case 'w:del':
          if (type === 'open') delDepth++;
          break;
        case 'w:tbl':
        case 'a:tbl':
          if (type === 'open') tables.push({ id: tableCount++, row: -1, col: 0, cellCol: 0, cellSpan: 1, inCell: false, headerFlag: false });
          break;
        case 'w:tr':
        case 'a:tr': {
          const tb = curTable();
          if (tb && type === 'open') {
            tb.row++;
            tb.col = 0;
          }
          break;
        }
        case 'w:gridBefore': {
          const tb = curTable();
          if (tb) tb.col += intAttr(px, i, 'w:val', 0);
          break;
        }
        case 'w:tblHeader': {
          const tb = curTable();
          const v = px.attr(i, 'w:val')?.value;
          if (tb && tb.row === 0 && v !== '0' && v !== 'false' && v !== 'off') headerFlags.set(tb.id, true);
          break;
        }
        case 'w:tc':
        case 'a:tc': {
          const tb = curTable();
          if (tb && type === 'open') {
            tb.cellCol = tb.col;
            tb.cellSpan = name === 'a:tc' ? Math.max(1, intAttr(px, i, 'gridSpan', 1)) : 1;
            tb.inCell = true;
          } else if (tb) tb.col += 1;
          break;
        }
        case 'w:gridSpan': {
          const tb = curTable();
          if (tb && tb.inCell) tb.cellSpan = Math.max(1, intAttr(px, i, 'w:val', 1));
          break;
        }
      }
      continue;
    }
    if (type === 'close') {
      if (PARA.has(name)) {
        const p = paras.pop();
        if (p) finishPara(part, p, units);
        continue;
      }
      if (ISOLATE.has(name)) {
        if (tables[tables.length - 1] === null) tables.pop();
        continue;
      }
      switch (name) {
        case 'w:del':
          delDepth = Math.max(0, delDepth - 1);
          break;
        case 'w:tbl':
        case 'a:tbl':
          if (tables[tables.length - 1]) tables.pop();
          break;
        case 'w:tc':
        case 'a:tc': {
          const tb = curTable();
          if (tb) {
            tb.col = tb.cellCol + tb.cellSpan;
            tb.inCell = false;
          }
          break;
        }
      }
    }
  }
  // Unclosed paragraphs (broken markup) still get their units.
  while (paras.length) finishPara(part, paras.pop()!, units);
  resolveTables(part, units, headerFlags);
  units.sort((a, b) => a.order - b.order);
  return units;
}

function intAttr(px: XmlPart, i: number, canon: string, dflt: number): number {
  const v = px.attr(i, canon)?.value;
  const n = v === undefined ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? n : dflt;
}

function finishPara(part: string, p: Para, units: Unit[]): void {
  const base = `${part}#p${p.index}`;
  if (p.main.hasText) {
    units.push({ text: p.main.text, loc: base, ctx: { kind: 'paragraph' }, pieces: p.main.pieces, order: p.open, meta: p.cell });
  }
  if (p.del.hasText) units.push({ text: p.del.text, loc: `${base}/del`, ctx: { kind: 'paragraph', field: 'w:delText' }, pieces: p.del.pieces, order: p.open + 0.1 });
  if (p.instr.hasText) units.push({ text: p.instr.text, loc: `${base}/instr`, ctx: { kind: 'text', field: 'w:instrText' }, pieces: p.instr.pieces, order: p.open + 0.2 });
}

/** Sets kind, field and record of cell paragraphs once whole tables are known. */
function resolveTables(part: string, units: Unit[], headerFlags: Map<number, boolean>): void {
  const byTable = new Map<number, Unit[]>();
  for (const u of units) {
    const c = u.meta as CellMeta | undefined;
    if (!c) continue;
    let l = byTable.get(c.table);
    if (!l) byTable.set(c.table, (l = []));
    l.push(u);
  }
  for (const [table, list] of byTable) {
    let maxRow = 0;
    const first = new Map<number, { span: number; text: string }>();
    for (const u of list) {
      const c = u.meta as CellMeta;
      maxRow = Math.max(maxRow, c.row);
      if (c.row === 0) {
        const prev = first.get(c.col);
        first.set(c.col, { span: c.span, text: prev ? `${prev.text} ${u.text}` : u.text });
      }
    }
    const cells = [...first.values()].map((x) => x.text.trim());
    const looksLikeHeader =
      maxRow >= 1 &&
      cells.length >= 2 &&
      cells.every((s) => s.length > 0 && s.length <= 60 && !isNumeric(s.replace(/[.,%€$\s]/g, '')) && !s.includes('\n'));
    const header = headerFlags.get(table) || looksLikeHeader;
    const headers = new Map<number, string>();
    if (header) for (const [col, x] of first) for (let k = 0; k < x.span; k++) headers.set(col + k, x.text.trim());
    for (const u of list) {
      const c = u.meta as CellMeta;
      const kind: SegmentKind = header && c.row === 0 ? 'header-cell' : 'cell';
      u.ctx = { kind, record: `${part}#tbl${table}/r${c.row}` };
      if (kind === 'cell' && header) {
        const f = headers.get(c.col);
        if (f) u.ctx.field = f;
      }
    }
  }
}
