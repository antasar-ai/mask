// Excel (.xlsx, .xlsm, .xltx). Cells become segments with the column header as field and the row as
// record. Shared strings are scanned per cell but rewritten once (the replacement is context-free in
// write mode). Sheet renames are carried into formulas, defined names, charts and pivot sources; table
// column names follow their header cells.

import type { HandlerContext, SegmentContext } from '../types.ts';
import { encodeText, localName } from './xml.ts';
import { cleanSheetName, colName, parseRef, rewriteFormula, SHEET_LIMITS, stringLiterals } from './ooxml/formula.ts';
import { makeOoxmlHandler, SHARED_PROCESSORS, type OoxmlFormat, type PlannedPart } from './ooxml/handler.ts';
import { OoxmlPackage, parseRels } from './ooxml/package.ts';
import {
  appUnits,
  attributeUnits,
  byOrder,
  chartUnits,
  commonAttrs,
  COMMON_ATTR_HINTS,
  drawingUnits,
  emitUnit,
  emitUnits,
  genericUnits,
  relsUnits,
  vmlUnits,
  type AttrMatcher,
} from './ooxml/parts.ts';
import { XLSX_POLICY } from './ooxml/policy.ts';
import { attrUnit, elementUnit, encodeXstr, isNumeric, setElementText, UnitBuilder, type Unit, type XmlPart } from './ooxml/xmlpart.ts';

interface SheetInfo {
  name: string;
  part?: string;
  tok: number;
  newName?: string;
}

interface SstItem {
  open: number;
  text: string;
  unit: Unit;
  emitted: boolean;
}

interface HeaderCell {
  old: string;
  now: () => string;
}

interface FormulaRef {
  px: XmlPart;
  /** Element whose text is the formula, or tag holding the formula attribute. */
  tok: number;
  attr?: string;
  text: string;
  /** The value is a bare sheet name, not a formula. */
  bare?: boolean;
  /** Written before the formula: '#' of a link to a place in the workbook. */
  prefix?: string;
  literals: Map<number, string>;
}

class XlsxRun {
  readonly pkg: OoxmlPackage;
  readonly ctx: HandlerContext;
  readonly write: boolean;
  sheets: SheetInfo[] = [];
  sheetByPart = new Map<string, SheetInfo>();
  renames = new Map<string, string>();
  extRenames = new Map<string, string>();
  colRenames = new Map<string, string>();
  sst?: { px: XmlPart; items: SstItem[] };
  dateStyles = new Set<number>();
  formulas: FormulaRef[] = [];
  /** Header cells of tables, by sheet part (lowercase) and cell reference. */
  tableHeaders = new Map<string, Map<string, HeaderCell | null>>();
  externalIndex = new Map<string, number>();

  constructor(pkg: OoxmlPackage, ctx: HandlerContext) {
    this.pkg = pkg;
    this.ctx = ctx;
    this.write = ctx.mode === 'write';
  }

  // --- formulas -------------------------------------------------------------------------------------

  /** Units for the string literals of a formula, and a deferred rewrite for sheet and column renames. */
  formula(px: XmlPart, tok: number, text: string, loc: string, attr?: string): Unit[] {
    if (!text) return [];
    const lits = stringLiterals(text);
    const needs = lits.length > 0 || text.includes('!') || text.includes('[');
    if (!needs) return [];
    const ref: FormulaRef = { px, tok, text, literals: new Map() };
    if (attr) ref.attr = attr;
    this.defer(ref);
    return lits.map((l, k) => ({
      text: l.value!,
      loc: `${loc}#f${k}`,
      ctx: { kind: 'text', field: 'formula' } as SegmentContext,
      pieces: [],
      order: tok + k / 1000,
      apply: (_e, newText) => {
        ref.literals.set(k, newText);
      },
    }));
  }

  bareSheet(px: XmlPart, tok: number, attr: string, value: string): void {
    this.defer({ px, tok, attr, text: value, bare: true, literals: new Map() });
  }

  /** A formula to rewrite once all renames are known; a scan rewrites none. */
  defer(ref: FormulaRef): void {
    if (this.write) this.formulas.push(ref);
  }

  finishFormulas(): void {
    const renamed = this.renames.size > 0 || this.extRenames.size > 0 || this.colRenames.size > 0;
    const sheet = (name: string, ext: string | undefined) => {
      if (ext !== undefined) {
        const m = /^\[(\d+)\]$/.exec(ext);
        return m ? this.extRenames.get(`${m[1]}|${name.toLowerCase()}`) : undefined;
      }
      return this.renames.get(name.toLowerCase());
    };
    const column = this.colRenames.size ? (name: string) => this.colRenames.get(name.toLowerCase()) : undefined;
    for (const f of this.formulas) {
      // without renames only a formula with a new literal changes
      if (!renamed && !f.literals.size) continue;
      let next: string;
      if (f.bare) next = this.renames.get(f.text.toLowerCase()) ?? f.text;
      else {
        const rw: Parameters<typeof rewriteFormula>[1] = { literals: f.literals, sheet };
        if (column) rw.column = column;
        next = rewriteFormula(f.text, rw);
      }
      if (next === f.text) continue;
      if (f.attr) f.px.setAttr(f.tok, f.attr, (f.prefix ?? '') + next);
      else setElementText(f.px, f.tok, encodeText(next));
    }
  }

  // --- workbook -------------------------------------------------------------------------------------

  workbook(part: string): void {
    const px = this.pkg.xml(part);
    const rels = new Map(this.pkg.rels(part).map((r) => [r.id, r]));
    const units: Unit[] = [];
    let ext = 0;
    let dn = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:sheet') {
        const attrs = px.attrs(i);
        const name = attrs.find((a) => a.canon === 'name');
        const rid = attrs.find((a) => a.canon === 'r:id')?.value;
        const rel = rid ? rels.get(rid) : undefined;
        const info: SheetInfo = { name: name?.value ?? '', tok: i };
        if (rel?.resolved) {
          info.part = this.pkg.actual(rel.resolved) ?? rel.resolved;
          this.sheetByPart.set(info.part.toLowerCase(), info);
        }
        this.sheets.push(info);
        if (name && name.value) {
          const u = attrUnit(px, i, name, `${part}#sheet${this.sheets.length - 1}`, { kind: 'subject', field: 'sheet', limits: SHEET_LIMITS });
          u.apply = (_e, newText) => {
            info.newName = newText;
          };
          units.push(u);
        }
      } else if (c === 'x:externalReference') {
        const rid = px.attr(i, 'r:id')?.value;
        const rel = rid ? rels.get(rid) : undefined;
        ext++;
        if (rel?.resolved) this.externalIndex.set(rel.resolved.toLowerCase(), ext);
      } else if (c === 'x:definedName' && t.type === 'open') {
        units.push(...this.formula(px, i, px.textOf(i), `${part}#definedName${dn++}`));
      }
    }
    units.push(...attributeUnits(px, workbookAttrs, [...COMMON_ATTR_HINTS, 'url='], new Set(['x:customWorkbookView', 'x15ac:absPath'])));
    emitUnits(px, byOrder(units), this.ctx);
    this.resolveSheetNames(px);
  }

  /** Makes new sheet names valid and unique, then writes them. */
  private resolveSheetNames(px: XmlPart): void {
    if (!this.write) return;
    const taken = new Set(this.sheets.filter((s) => s.newName === undefined).map((s) => s.name.toLowerCase()));
    for (const s of this.sheets) {
      if (s.newName === undefined) continue;
      let n = cleanSheetName(s.newName) || 'Sheet';
      let k = 2;
      const base = n;
      while (taken.has(n.toLowerCase()) || n.toLowerCase() === 'history') {
        const suffix = ` (${k++})`;
        n = base.slice(0, 31 - suffix.length) + suffix;
      }
      taken.add(n.toLowerCase());
      if (n === s.name) continue;
      s.newName = n;
      px.setAttr(s.tok, 'name', n);
      this.renames.set(s.name.toLowerCase(), n);
      this.ctx.issue({ level: 'info', code: 'sheet-renamed', message: 'A sheet name was masked; references in this file were updated', part: 'xl/workbook.xml' });
    }
  }

  // --- styles -------------------------------------------------------------------------------------------

  /** Date styles, and the text a person typed into styles: quoted text of number formats, cell style names. */
  styles(): void {
    const part = this.pkg.actual('xl/styles.xml');
    if (!part) return;
    const px = this.pkg.xml(part);
    const custom = new Map<number, string>();
    const xfs: number[] = [];
    const units: Unit[] = [];
    const formats: { tok: number; code: string; literals: Map<number, string> }[] = [];
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:numFmt') {
        const id = parseInt(px.attr(i, 'numFmtId')?.value ?? '', 10);
        const code = px.attr(i, 'formatCode')?.value ?? '';
        if (Number.isFinite(id)) custom.set(id, code);
        const f = { tok: i, code, literals: new Map<number, string>() };
        [...code.matchAll(FORMAT_LITERAL)].forEach((m, k) => {
          if (!/\p{L}/u.test(m[1]!)) return;
          units.push({ text: m[1]!, loc: `${part}#numFmt${n}#${k}`, ctx: { kind: 'text', field: 'numFmt' }, pieces: [], order: i + k / 1000, apply: (_e, next) => void f.literals.set(k, next) });
        });
        formats.push(f);
        n++;
      } else if (c === 'x:xf' && px.parentName(i) === 'x:cellXfs') {
        xfs.push(parseInt(px.attr(i, 'numFmtId')?.value ?? '0', 10) || 0);
      } else if (c === 'x:cellStyle' && !px.attr(i, 'builtinId')) {
        const name = px.attr(i, 'name');
        if (name?.value) units.push(attrUnit(px, i, name, `${part}#cellStyle${i}`, { kind: 'text', field: 'cellStyle' }));
      }
    }
    xfs.forEach((id, idx) => {
      const code = custom.get(id);
      if (code !== undefined ? isDateFormat(code) : isBuiltinDate(id)) this.dateStyles.add(idx);
    });
    emitUnits(px, byOrder(units), this.ctx);
    for (const f of formats) {
      if (!f.literals.size) continue;
      let k = 0;
      px.setAttr(f.tok, 'formatCode', f.code.replace(FORMAT_LITERAL, (m) => {
        const next = f.literals.get(k++);
        return next === undefined ? m : `"${next.replace(/"/g, '')}"`;
      }));
    }
  }

  // --- shared strings -------------------------------------------------------------------------------

  sharedStrings(part: string): void {
    const px = this.pkg.xml(part);
    const items: SstItem[] = [];
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (px.canon[i] !== 'x:si') continue;
      if (t.type === 'selfclose') items.push({ open: i, text: '', unit: emptyUnit(i), emitted: false });
      else if (t.type === 'open') {
        const u = richText(px, i, '', { kind: 'cell' });
        items.push({ open: i, text: u.text, unit: u, emitted: false });
      }
    }
    this.sst = { px, items };
  }

  // --- tables (header cells must be known before sheets are read) -----------------------------------------

  prepareTables(): void {
    for (const s of this.sheets) {
      if (!s.part || !this.pkg.has(s.part)) continue;
      const cells = new Map<string, HeaderCell | null>();
      for (const tp of this.pkg.targets(s.part, 'table')) {
        if (!this.pkg.has(tp)) continue;
        const px = this.pkg.xml(tp);
        const root = px.canon.findIndex((c) => c === 'x:table');
        if (root < 0) continue;
        const ref = px.attr(root, 'ref')?.value ?? '';
        const hrc = px.attr(root, 'headerRowCount')?.value;
        if (hrc === '0') continue;
        const [a, b] = ref.split(':');
        const p = a ? parseRef(a) : undefined;
        const q = b ? parseRef(b) : p;
        if (!p || !q) continue;
        for (let col = p.col; col <= q.col; col++) cells.set(`${colName(col)}${p.row}`, null);
      }
      if (cells.size) this.tableHeaders.set(s.part.toLowerCase(), cells);
    }
  }

  // --- worksheets -------------------------------------------------------------------------------------------

  sheet(part: string): void {
    const px = this.pkg.xml(part);
    const info = this.sheetByPart.get(part.toLowerCase());
    const sheetName = info?.name ?? part;
    const headers = this.tableHeaders.get(part.toLowerCase());
    const sst = this.sst;
    interface CellUnit {
      unit: Unit;
      row: number;
      col: number;
      sst?: number;
      isString: boolean;
    }
    const cells: CellUnit[] = [];
    const other: Unit[] = [];
    const inline = new Map<Unit, number>();
    const rowStats = new Map<number, { nonEmpty: number; strings: number }>();
    let row = 0;
    let col = -1;
    let k = 0;
    const toks = px.tokens;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:row') {
        const r = parseInt(px.attr(i, 'r')?.value ?? '', 10);
        row = Number.isFinite(r) ? r : row + 1;
        col = -1;
        continue;
      }
      if (c === 'x:c') {
        const attrs = px.attrs(i);
        const rAttr = attrs.find((a) => a.canon === 'r')?.value;
        const pr = rAttr ? parseRef(rAttr) : undefined;
        if (pr) {
          col = pr.col;
          row = pr.row;
        } else col++;
        if (t.type === 'selfclose') continue;
        const type = attrs.find((a) => a.canon === 't')?.value ?? 'n';
        const style = parseInt(attrs.find((a) => a.canon === 's')?.value ?? '0', 10) || 0;
        const ref = `${colName(col)}${row}`;
        const loc = `${sheetName}!${ref}`;
        const end = px.match[i]!;
        let vOpen = -1;
        let fOpen = -1;
        let isOpen = -1;
        for (let j = i + 1; j < end; j++) {
          if (px.parent[j] !== i) continue;
          const cj = px.canon[j];
          const tj = toks[j]!;
          if (tj.type !== 'open' && tj.type !== 'selfclose') continue;
          if (cj === 'x:v' && tj.type === 'open') vOpen = j;
          else if (cj === 'x:f' && tj.type === 'open') fOpen = j;
          else if (cj === 'x:is' && tj.type === 'open') isOpen = j;
        }
        if (fOpen >= 0) other.push(...this.formula(px, fOpen, px.textOf(fOpen), loc));
        let unit: Unit | undefined;
        let sstIdx: number | undefined;
        let isString = false;
        const vText = vOpen >= 0 ? px.textOf(vOpen) : '';
        if (type === 's' && vOpen >= 0 && sst) {
          const idx = parseInt(vText, 10);
          const item = sst.items[idx];
          if (item) {
            sstIdx = idx;
            isString = true;
            unit = { text: item.text, loc, ctx: { kind: 'cell', valueType: 'string' }, pieces: [], order: i };
          }
        } else if (type === 'inlineStr' && isOpen >= 0) {
          unit = richText(px, isOpen, loc, { kind: 'cell', valueType: 'string' });
          unit.order = i;
          isString = true;
          inline.set(unit, isOpen);
        } else if (type === 'str' && vOpen >= 0) {
          unit = elementUnit(px, vOpen, loc, { kind: 'cell', valueType: fOpen >= 0 ? 'formula' : 'string' }, 'xstr');
          unit.order = i;
          isString = true;
        } else if (type === 'd' && vOpen >= 0) {
          unit = elementUnit(px, vOpen, loc, { kind: 'cell', valueType: 'date' });
          unit.order = i;
        } else if (type === 'n' && vOpen >= 0 && vText.trim()) {
          unit = elementUnit(px, vOpen, loc, { kind: 'cell', valueType: this.dateStyles.has(style) ? 'date' : 'number' });
          unit.order = i;
          unit.apply = numberApply(px, i, vOpen, fOpen >= 0);
        }
        const st = rowStats.get(row) ?? { nonEmpty: 0, strings: 0 };
        if (unit && unit.text.trim()) {
          st.nonEmpty++;
          if (isString) st.strings++;
        } else if (vText.trim()) st.nonEmpty++;
        rowStats.set(row, st);
        if (unit) {
          const cu: CellUnit = { unit, row, col, isString };
          if (sstIdx !== undefined) cu.sst = sstIdx;
          cells.push(cu);
          if (headers?.has(ref) && isString) {
            const old = unit.text;
            const u = unit;
            const idx = sstIdx;
            headers.set(ref, { old, now: () => (idx !== undefined ? (sst!.items[idx]!.unit.result ?? old) : (u.result ?? old)) });
          }
        }
        i = end >= 0 ? end : i;
        continue;
      }
      if (c === 'x:formula' || c === 'x:formula1' || c === 'x:formula2' || c === 'xm:f') {
        if (t.type === 'open') other.push(...this.formula(px, i, px.textOf(i), `${part}#${localName(c)}${k++}`));
        continue;
      }
      if (c === 'x:hyperlink') {
        const loc = px.attr(i, 'location');
        if (loc?.value) this.defer({ px, tok: i, attr: 'location', text: loc.value, literals: new Map() });
        continue;
      }
      if (c === 'x:dataRef') {
        const s = px.attr(i, 'sheet');
        if (s?.value) this.bareSheet(px, i, 'sheet', s.value);
        continue;
      }
      if (t.type === 'open' && c && HEADER_FOOTER.has(c)) {
        other.push(elementUnit(px, i, `${part}#${localName(c)}`, { kind: 'text', field: localName(c) }));
      }
    }
    other.push(...attributeUnits(px, sheetAttrs, COMMON_ATTR_HINTS, SHEET_ATTR_ELEMENTS));

    // Header row: the first row where most non-empty cells are strings.
    let headerRow = -1;
    const rows = [...rowStats.keys()].sort((a, b) => a - b);
    for (const r of rows) {
      const s = rowStats.get(r)!;
      if (s.nonEmpty >= 2 && s.strings * 2 > s.nonEmpty) {
        headerRow = r;
        break;
      }
    }
    const headerText = new Map<number, string>();
    if (headerRow >= 0) for (const cu of cells) if (cu.row === headerRow && cu.isString && cu.unit.text.trim()) headerText.set(cu.col, cu.unit.text.trim());
    for (const cu of cells) {
      const ctx = cu.unit.ctx;
      ctx.record = `${sheetName}!r${cu.row}`;
      if (cu.row === headerRow && cu.isString) ctx.kind = 'header-cell';
      else if (headerRow >= 0 && cu.row > headerRow) {
        const f = headerText.get(cu.col);
        if (f) ctx.field = f;
      }
    }

    const all: { unit: Unit; sst?: number }[] = [...cells.map((c) => (c.sst !== undefined ? { unit: c.unit, sst: c.sst } : { unit: c.unit })), ...other.map((u) => ({ unit: u }))];
    all.sort((a, b) => a.unit.order - b.unit.order);
    for (const x of all) {
      if (x.sst !== undefined && this.write) {
        const item = sst!.items[x.sst]!;
        if (item.emitted) continue;
        item.emitted = true;
        item.unit.loc = x.unit.loc;
        item.unit.ctx = x.unit.ctx;
        emitUnit(sst!.px, item.unit, this.ctx);
        dropPhonetic(sst!.px, item.unit, item.open);
        continue;
      }
      if (x.sst !== undefined) sst!.items[x.sst]!.emitted = true;
      emitUnit(px, x.unit, this.ctx);
      const is = inline.get(x.unit);
      if (is !== undefined) dropPhonetic(px, x.unit, is);
    }
  }

  /** Shared strings no cell refers to still hold text. */
  orphanStrings(): void {
    if (!this.sst) return;
    this.emitOrphans();
    const { px, items } = this.sst;
    if (!px.modified) return;
    const root = px.canon.findIndex((c) => c === 'x:sst');
    const uc = root >= 0 ? px.attr(root, 'uniqueCount')?.value : undefined;
    if (uc !== undefined && uc !== String(items.length)) px.setAttr(root, 'uniqueCount', String(items.length));
  }

  private emitOrphans(): void {
    if (!this.sst) return;
    const part = this.sst.px.name;
    this.sst.items.forEach((item, idx) => {
      if (item.emitted) return;
      item.unit.loc = `${part}#si${idx}`;
      item.unit.ctx = { kind: 'cell', valueType: 'string' };
      emitUnit(this.sst!.px, item.unit, this.ctx);
      dropPhonetic(this.sst!.px, item.unit, item.open);
    });
  }

  // --- tables ---------------------------------------------------------------------------------------------------

  table(part: string, sheetPart: string | undefined): void {
    const px = this.pkg.xml(part);
    const headers = sheetPart ? this.tableHeaders.get(sheetPart.toLowerCase()) : undefined;
    const units: Unit[] = [];
    let start: { col: number; row: number } | undefined;
    let col = 0;
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:table') {
        const ref = px.attr(i, 'ref')?.value ?? '';
        if (px.attr(i, 'headerRowCount')?.value !== '0') start = parseRef(ref.split(':')[0] ?? '');
      } else if (c === 'x:tableColumn') {
        const name = px.attr(i, 'name');
        const cell = start ? headers?.get(`${colName(start.col + col)}${start.row}`) : undefined;
        col++;
        if (!name || !name.value) continue;
        const asText = name.value.replace(/_x000[aA]_/g, '\n').replace(/_x000[dD]_/g, '\r');
        if (cell && norm(cell.old) === norm(asText)) {
          if (this.write) {
            const now = cell.now();
            if (now !== cell.old) {
              const next = now.replace(/\r?\n/g, '_x000a_');
              px.setAttr(i, 'name', next);
              this.colRenames.set(name.value.toLowerCase(), next);
            }
          }
        } else {
          const u = attrUnit(px, i, name, `${part}#tableColumn${n}@name`, { kind: 'header-cell' });
          const old = name.value;
          // formulas name the column too ("Tabelle1[Max Müller]")
          u.apply = (_e, next) => {
            px.setAttr(i, 'name', next);
            this.colRenames.set(old.toLowerCase(), next);
          };
          units.push(u);
        }
        n++;
      } else if ((c === 'x:calculatedColumnFormula' || c === 'x:totalsRowFormula') && t.type === 'open') {
        units.push(...this.formula(px, i, px.textOf(i), `${part}#${localName(c)}${n}`));
      }
    }
    units.push(...attributeUnits(px, tableAttrs, COMMON_ATTR_HINTS, new Set(['x:tableColumn', 'x:filter', 'x:customFilter', 'x14:filter', 'x14:customFilter'])));
    emitUnits(px, byOrder(units), this.ctx);
  }

  queryTable(part: string): void {
    const px = this.pkg.xml(part);
    const units: Unit[] = [];
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      if (px.canon[i] !== 'x:queryTableField') continue;
      const name = px.attr(i, 'name');
      if (!name?.value) continue;
      const renamed = this.colRenames.get(name.value.toLowerCase());
      if (renamed !== undefined) {
        if (this.write) px.setAttr(i, 'name', renamed);
      } else units.push(attrUnit(px, i, name, `${part}#queryTableField${n}@name`, { kind: 'header-cell' }));
      n++;
    }
    emitUnits(px, byOrder(units), this.ctx);
  }

  // --- comments ---------------------------------------------------------------------------------------------------

  comments(part: string): void {
    const px = this.pkg.xml(part);
    const units: Unit[] = [];
    let a = 0;
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      if (px.tokens[i]!.type !== 'open') continue;
      const c = px.canon[i];
      if (c === 'x:author') units.push(elementUnit(px, i, `${part}#author${a++}`, { kind: 'author', field: 'author' }, 'xstr'));
      else if (c === 'x:text' && px.parentName(i) === 'x:comment') {
        const ref = px.attr(px.parent[i]!, 'ref')?.value;
        const u = richText(px, i, `${part}#comment${n++}`, ref ? { kind: 'paragraph', field: ref } : { kind: 'paragraph' });
        units.push(u);
      }
    }
    emitUnits(px, byOrder(units), this.ctx);
  }

  threadedComments(part: string): void {
    const px = this.pkg.xml(part);
    const units: Unit[] = [];
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      if (px.tokens[i]!.type !== 'open' || px.canon[i] !== 'tc:text') continue;
      const tc = px.parent[i]!;
      const u = elementUnit(px, i, `${part}#threadedComment${n++}`, { kind: 'paragraph' });
      const textToks = px.textTokens(i);
      const mentions: number[] = [];
      const end = tc >= 0 ? px.match[tc]! : -1;
      for (let j = tc + 1; j < end; j++) if (px.canon[j] === 'tc:mention' && px.tokens[j]!.type !== 'close') mentions.push(j);
      u.apply = (edits, newText) => {
        textToks.forEach((tok, k) => {
          px.tokens[tok]!.raw = k === 0 ? encodeText(newText) : '';
          px.tokens[tok]!.type = 'text';
        });
        for (const m of mentions) {
          const s = parseInt(px.attr(m, 'startIndex')?.value ?? '', 10);
          const l = parseInt(px.attr(m, 'length')?.value ?? '', 10);
          if (!Number.isFinite(s) || !Number.isFinite(l)) continue;
          const ns = mapPos(s, edits, false);
          const ne = mapPos(s + l, edits, true);
          px.setAttr(m, 'startIndex', String(ns));
          px.setAttr(m, 'length', String(Math.max(0, ne - ns)));
        }
      };
      units.push(u);
    }
    emitUnits(px, byOrder(units), this.ctx);
  }

  persons(part: string): void {
    const px = this.pkg.xml(part);
    const match: AttrMatcher = (el, a, p, i) => {
      if (el === 'tc:person' && a.canon === 'displayName') return { kind: 'author', field: 'displayName' };
      return commonAttrs(el, a, p, i);
    };
    emitUnits(px, attributeUnits(px, match, COMMON_ATTR_HINTS, new Set(['tc:person'])), this.ctx);
  }

  // --- pivot tables -------------------------------------------------------------------------------------------------

  pivotFieldNames = new Map<string, string[]>();

  pivotCacheDefinition(part: string): void {
    const px = this.pkg.xml(part);
    const units: Unit[] = [];
    const names: string[] = [];
    let field = '';
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:cacheField') {
        const name = px.attr(i, 'name');
        field = name?.value ?? '';
        names.push(field);
        if (name?.value) units.push(attrUnit(px, i, name, `${part}#cacheField${names.length - 1}@name`, { kind: 'header-cell' }));
        const f = px.attr(i, 'formula');
        if (f?.value) units.push(...this.formula(px, i, f.value, `${part}#cacheField${names.length - 1}`, 'formula'));
      } else if (c === 'x:s' && px.hasAncestor(i, SHARED_ITEMS)) {
        const v = px.attr(i, 'v');
        if (v?.value) units.push(attrUnit(px, i, v, `${part}#s${n++}`, field ? { kind: 'cell', field } : { kind: 'cell' }));
      } else if (c === 'x:worksheetSource') {
        const s = px.attr(i, 'sheet');
        if (s?.value) this.bareSheet(px, i, 'sheet', s.value);
      } else if (c === 'x:calculatedItem') {
        const f = px.attr(i, 'formula');
        if (f?.value) units.push(...this.formula(px, i, f.value, `${part}#calculatedItem${n++}`, 'formula'));
      }
    }
    units.push(...attributeUnits(px, pivotCacheAttrs, [...COMMON_ATTR_HINTS, 'caption=', 'refreshedBy='], undefined));
    this.pivotFieldNames.set(part.toLowerCase(), names);
    emitUnits(px, byOrder(units), this.ctx);
  }

  pivotCacheRecords(part: string, definition: string | undefined): void {
    const px = this.pkg.xml(part);
    const names = definition ? (this.pivotFieldNames.get(definition.toLowerCase()) ?? []) : [];
    const units: Unit[] = [];
    let rec = -1;
    let pos = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:r' && px.parentName(i) === 'x:pivotCacheRecords') {
        rec++;
        pos = 0;
        continue;
      }
      if (px.parentName(i) !== 'x:r') continue;
      const p = pos++;
      if (c !== 'x:s') continue;
      const v = px.attr(i, 'v');
      if (!v?.value) continue;
      const ctx: SegmentContext = { kind: 'cell', record: `${part}#r${rec}` };
      if (names[p]) ctx.field = names[p];
      units.push(attrUnit(px, i, v, `${part}#r${rec}c${p}`, ctx));
    }
    emitUnits(px, units, this.ctx);
  }

  pivotTable(part: string): void {
    const px = this.pkg.xml(part);
    emitUnits(px, attributeUnits(px, pivotTableAttrs, [...COMMON_ATTR_HINTS, 'Caption=', ' n=', 'caption='], undefined), this.ctx);
  }

  // --- external links, connections, slicers, controls ---------------------------------------------------------------

  externalLink(part: string): void {
    const px = this.pkg.xml(part);
    const idx = this.externalIndex.get(part.toLowerCase());
    const units: Unit[] = [];
    let sn = 0;
    let sheetIdx = -1;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if (c === 'x:sheetName') {
        const v = px.attr(i, 'val');
        if (!v?.value) continue;
        const u = attrUnit(px, i, v, `${part}#sheetName${sn++}`, { kind: 'subject', field: 'sheet', limits: SHEET_LIMITS });
        const old = v.value;
        u.apply = (_e, newText) => {
          const next = newText.replace(/[[\]:*?/\\]/g, '_').slice(0, 31) || old;
          px.setAttr(i, 'val', next);
          if (idx !== undefined && next !== old) this.extRenames.set(`${idx}|${old.toLowerCase()}`, next);
        };
        units.push(u);
      } else if (c === 'x:sheetData') {
        sheetIdx = parseInt(px.attr(i, 'sheetId')?.value ?? '', 10);
      } else if (c === 'x:cell' && t.type === 'open') {
        const type = px.attr(i, 't')?.value ?? 'n';
        if (type !== 's' && type !== 'str' && type !== 'inlineStr') continue;
        const ref = px.attr(i, 'r')?.value ?? String(i);
        const end = px.match[i]!;
        for (let j = i + 1; j < end; j++) {
          if (px.canon[j] === 'x:v' && px.tokens[j]!.type === 'open') {
            units.push(elementUnit(px, j, `${part}#${sheetIdx}!${ref}`, { kind: 'cell', valueType: 'string' }, 'xstr'));
            break;
          }
        }
      }
    }
    units.push(...attributeUnits(px, externalAttrs, COMMON_ATTR_HINTS, new Set(['x:ddeLink', 'x:oleLink'])));
    emitUnits(px, byOrder(units), this.ctx);
  }

  connections(part: string): void {
    const px = this.pkg.xml(part);
    emitUnits(px, attributeUnits(px, connectionAttrs, COMMON_ATTR_HINTS, CONNECTION_ELEMENTS), this.ctx);
  }

  slicer(part: string): void {
    const px = this.pkg.xml(part);
    emitUnits(px, attributeUnits(px, slicerAttrs, [...COMMON_ATTR_HINTS, 'caption=', 'sourceName=', 'sourceCaption=', ' c=', ' n='], undefined), this.ctx);
  }

  ctrlProp(part: string): void {
    const px = this.pkg.xml(part);
    const units: Unit[] = [];
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      if (px.canon[i] === 'x:formControlPr') {
        for (const a of px.attrs(i)) if (/^fmla/.test(a.canon) && a.value) units.push(...this.formula(px, i, a.value, `${part}#${a.canon}`, a.name));
      } else if (px.canon[i] === 'x:item') {
        const v = px.attr(i, 'val');
        if (v?.value) units.push(attrUnit(px, i, v, `${part}#item${n++}`, { kind: 'text', field: 'item' }));
      }
    }
    emitUnits(px, byOrder(units), this.ctx);
  }

  /** Charts, drawings and VML: shared processing plus formula references to sheets. */
  withFormulas(part: string, base: Unit[], px: XmlPart): void {
    const units = [...base];
    let n = 0;
    for (let i = 0; i < px.tokens.length; i++) {
      const t = px.tokens[i]!;
      if (t.type !== 'open' && t.type !== 'selfclose') continue;
      const c = px.canon[i];
      if ((c === 'c:f' || c === 'cx:f' || c === 'c15:f' || c === 'c15:sqref' || (c && c.startsWith('xv:Fmla'))) && t.type === 'open') {
        units.push(...this.formula(px, i, px.textOf(i), `${part}#f${n++}`));
      } else if (c === 'xdr:sp') {
        const tl = px.attr(i, 'textlink');
        if (tl?.value) units.push(...this.formula(px, i, tl.value, `${part}#textlink${n++}`, 'textlink'));
      }
    }
    emitUnits(px, byOrder(units), this.ctx);
  }

  /** Relationships: external targets are text; a link to a place in the workbook ("#'Sheet'!A1") follows sheet renames. */
  rels(part: string): void {
    const px = this.pkg.xml(part);
    emitUnits(px, relsUnits(px), this.ctx);
    for (const r of parseRels(px, '')) {
      if (r.external || !r.target.startsWith('#')) continue;
      this.defer({ px, tok: r.tok, attr: 'Target', text: r.target.slice(1), prefix: '#', literals: new Map() });
    }
  }

  /** app.xml: TitlesOfParts entries that are sheet names follow the sheet renames. */
  app(part: string): void {
    const px = this.pkg.xml(part);
    const units = appUnits(px);
    const oldText = new Map(units.map((u) => [u, u.text]));
    emitUnits(px, units, this.ctx);
    if (!this.write || !this.renames.size) return;
    for (const u of units) {
      if (u.ctx.field !== 'TitlesOfParts') continue;
      const old = oldText.get(u)!;
      const renamed = this.renames.get(old.toLowerCase());
      let next: string | undefined;
      if (renamed !== undefined) next = renamed;
      else if (old.includes('!')) next = rewriteFormula(old, { sheet: (nm, ext) => (ext ? undefined : this.renames.get(nm.toLowerCase())) });
      // A reference to a sheet that was not renamed keeps whatever the rewrite made of the entry.
      if (next === undefined || next === old || next === (u.result ?? old)) continue;
      const tok = u.pieces[0]?.tok;
      if (tok === undefined) continue;
      const open = px.parent[tok]!;
      setElementText(px, open, encodeText(next));
    }
  }
}

// --- helpers --------------------------------------------------------------------------------------------------------

const FORMAT_LITERAL = /"([^"]*)"/g;
const HEADER_FOOTER = new Set(['x:oddHeader', 'x:oddFooter', 'x:evenHeader', 'x:evenFooter', 'x:firstHeader', 'x:firstFooter']);
const SHARED_ITEMS = new Set(['x:sharedItems', 'x:groupItems']);

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

function emptyUnit(order: number): Unit {
  return { text: '', loc: '', ctx: { kind: 'cell' }, pieces: [], order };
}

/** Rich text of si, is and comment text: t directly or inside r; phonetic runs (rPh) are left out. */
function richText(px: XmlPart, open: number, loc: string, ctx: SegmentContext): Unit {
  const b = new UnitBuilder();
  const end = px.match[open]!;
  for (let k = open + 1; k < end; k++) {
    const t = px.tokens[k]!;
    if (t.type !== 'text' && t.type !== 'cdata') continue;
    const tp = px.parent[k]!;
    if (px.canon[tp] !== 'x:t') continue;
    const tpp = px.parent[tp]!;
    if (tpp !== open && !(px.canon[tpp] === 'x:r' && px.parent[tpp] === open)) continue;
    b.addText(px, k, 'xstr', tp);
  }
  return { text: b.text, loc, ctx, pieces: b.pieces, order: open };
}

/** A masked string loses its phonetic reading (rPh): it spells the old text and its offsets no longer fit. */
function dropPhonetic(px: XmlPart, u: Unit, open: number): void {
  if (u.result === undefined || u.result === u.text) return;
  const end = px.match[open]!;
  for (let k = open + 1; k < end; k++) if (px.parent[k] === open && px.canon[k] === 'x:rPh' && px.tokens[k]!.type !== 'close') px.removeElement(k);
}

/** Numeric cells keep numbers; a non-numeric replacement turns the cell into a string cell. */
function numberApply(px: XmlPart, cTok: number, vOpen: number, hasFormula: boolean) {
  return (_edits: unknown, newText: string) => {
    const v = newText.trim();
    if (isNumeric(v)) {
      setElementText(px, vOpen, encodeText(v));
      return;
    }
    if (hasFormula) {
      px.setAttr(cTok, 't', 'str');
      setElementText(px, vOpen, encodeText(encodeXstr(newText, false)));
      return;
    }
    const name = px.tokens[cTok]!.name!;
    const prefix = name.includes(':') ? name.slice(0, name.indexOf(':') + 1) : '';
    const vClose = px.match[vOpen]!;
    for (let k = vOpen; k <= vClose; k++) px.tokens[k]!.raw = '';
    px.tokens[vOpen]!.raw = `<${prefix}is><${prefix}t xml:space="preserve">${encodeText(encodeXstr(newText, false))}</${prefix}t></${prefix}is>`;
    px.setAttr(cTok, 't', 'inlineStr');
  };
}

function mapPos(pos: number, edits: readonly { start: number; end: number; text: string }[], isEnd: boolean): number {
  let delta = 0;
  for (const e of edits) {
    if (e.end <= pos && !(e.start === e.end && e.start === pos && !isEnd)) delta += e.text.length - (e.end - e.start);
    else if (e.start < pos) return isEnd ? e.start + delta + e.text.length : e.start + delta;
    else break;
  }
  return pos + delta;
}

function isBuiltinDate(id: number): boolean {
  return (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58);
}

function isDateFormat(code: string): boolean {
  const s = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, '')
    .split(';')[0]!;
  return /[dmyhs]/i.test(s) && !/^General$/i.test(s.trim());
}

// --- attribute rules ---------------------------------------------------------------------------------------------------

const workbookAttrs: AttrMatcher = (el, a, px, i) => {
  if (el === 'x:customWorkbookView' && a.canon === 'name') return { kind: 'author', field: 'customWorkbookView' };
  if (el === 'x15ac:absPath' && a.canon === 'url') return { kind: 'attribute', field: 'absPath' };
  return commonAttrs(el, a, px, i);
};

// x14:filter: the newer filter of a column, written next to the old one (a filter on a column of names)
const SHEET_ATTR_ELEMENTS = new Set(['x:hyperlink', 'x:dataValidation', 'x14:dataValidation', 'x:filter', 'x:customFilter', 'x14:filter', 'x14:customFilter', 'x:scenario', 'x:inputCells', 'x:cfRule', 'x14:cfRule']);

const sheetAttrs: AttrMatcher = (el, a, px, i) => {
  const ln = localName(el);
  if (el === 'x:hyperlink' && (a.canon === 'display' || a.canon === 'tooltip')) return { kind: 'attribute', field: a.canon };
  if (ln === 'dataValidation' && ['prompt', 'promptTitle', 'error', 'errorTitle'].includes(a.canon)) return { kind: 'text', field: a.canon };
  if ((ln === 'filter' || ln === 'customFilter') && a.canon === 'val') return { kind: 'text', field: 'filter' };
  if (el === 'x:scenario' && a.canon === 'user') return { kind: 'author', field: 'user' };
  if (el === 'x:scenario' && (a.canon === 'comment' || a.canon === 'name')) return { kind: 'text', field: a.canon };
  if (el === 'x:inputCells' && a.canon === 'val') return { kind: 'cell', field: 'scenario' };
  // "cell contains …": the text is also a literal of the rule's formula
  if (ln === 'cfRule' && a.canon === 'text') return { kind: 'text', field: 'cfRule' };
  return commonAttrs(el, a, px, i);
};

const tableAttrs: AttrMatcher = (el, a, px, i) => {
  if (el === 'x:tableColumn' && a.canon === 'totalsRowLabel') return { kind: 'text', field: 'totalsRowLabel' };
  if ((localName(el) === 'filter' || localName(el) === 'customFilter') && a.canon === 'val') return { kind: 'text', field: 'filter' };
  if (el === 'x:tableColumn') return undefined;
  return commonAttrs(el, a, px, i);
};

const pivotCacheAttrs: AttrMatcher = (el, a, px, i) => {
  if (el === 'x:pivotCacheDefinition' && a.canon === 'refreshedBy') return { kind: 'author', field: 'refreshedBy' };
  if ((el === 'x:cacheField' || el === 'x:cacheHierarchy') && a.canon === 'caption') return { kind: 'text', field: 'caption' };
  if (el === 'x:cacheField' || el === 'x:s') return undefined;
  return commonAttrs(el, a, px, i);
};

const PIVOT_CAPTIONS = new Set(['dataCaption', 'grandTotalCaption', 'rowHeaderCaption', 'colHeaderCaption', 'errorCaption', 'missingCaption']);
const pivotTableAttrs: AttrMatcher = (el, a, px, i) => {
  if (el === 'x:pivotTableDefinition' && PIVOT_CAPTIONS.has(a.canon)) return { kind: 'text', field: a.canon };
  if ((el === 'x:pivotField' || el === 'x:dataField') && a.canon === 'name') return { kind: 'header-cell', field: el };
  if (el === 'x:item' && a.canon === 'n') return { kind: 'cell', field: 'item' };
  if (el === 'x:pivotHierarchy' && a.canon === 'caption') return { kind: 'text', field: 'caption' };
  return commonAttrs(el, a, px, i);
};

const externalAttrs: AttrMatcher = (el, a, px, i) => {
  if (el === 'x:ddeLink' && (a.canon === 'ddeService' || a.canon === 'ddeTopic')) return { kind: 'attribute', field: a.canon };
  return commonAttrs(el, a, px, i);
};

const CONNECTION_ELEMENTS = new Set(['x:connection', 'x:dbPr', 'x:olapPr', 'x:webPr', 'x:textPr', 'x:parameter', 'x:textField']);
const CONNECTION_FIELDS: Record<string, readonly string[]> = {
  'x:connection': ['name', 'description', 'odcFile', 'sourceFile', 'singleSignOnId'],
  'x:dbPr': ['connection', 'command'],
  'x:webPr': ['url', 'post', 'editPage'],
  'x:textPr': ['sourceFile'],
  'x:parameter': ['name', 'prompt', 'string'],
};
const connectionAttrs: AttrMatcher = (el, a, px, i) => {
  if (CONNECTION_FIELDS[el]?.includes(a.canon)) return { kind: 'attribute', field: a.canon };
  return commonAttrs(el, a, px, i);
};

const slicerAttrs: AttrMatcher = (el, a, px, i) => {
  const ln = localName(el);
  if (a.canon === 'caption' || a.canon === 'sourceCaption') return { kind: 'text', field: a.canon };
  if (a.canon === 'sourceName' && (ln === 'slicerCacheDefinition' || ln === 'timelineCacheDefinition')) return { kind: 'header-cell', field: 'sourceName' };
  if (ln === 'i' && (a.canon === 'c' || a.canon === 'n')) return { kind: 'cell', field: 'slicer' };
  return commonAttrs(el, a, px, i);
};

// --- the run --------------------------------------------------------------------------------------------------------------

const ORDER: Record<string, number> = {
  workbook: 0,
  sst: 1,
  sheet: 2,
  table: 3,
  'query-table': 4,
  'pivot-cache-definition': 5,
  'pivot-cache-records': 6,
};

function rewriteXlsx(pkg: OoxmlPackage, parts: PlannedPart[], ctx: HandlerContext): void {
  const run = new XlsxRun(pkg, ctx);
  const wb = parts.find((p) => p.rule.as === 'workbook');
  if (wb) run.workbook(wb.name);
  run.styles();
  const sst = parts.find((p) => p.rule.as === 'sst');
  if (sst) run.sharedStrings(sst.name);
  run.prepareTables();
  // Sheets in workbook order, then any sheet part the workbook does not list.
  const sheetParts = parts.filter((p) => p.rule.as === 'sheet');
  const ordered = [
    ...run.sheets.map((s) => sheetParts.find((p) => s.part && p.name.toLowerCase() === s.part.toLowerCase())).filter((p): p is PlannedPart => !!p),
  ];
  for (const p of sheetParts) if (!ordered.includes(p)) ordered.push(p);
  for (const p of ordered) run.sheet(p.name);
  run.orphanStrings();
  // Which sheet owns each table, which definition owns each record part.
  const tableSheet = new Map<string, string>();
  for (const s of run.sheets) if (s.part && pkg.has(s.part)) for (const t of pkg.targets(s.part, 'table')) tableSheet.set(t.toLowerCase(), s.part);
  const recordDef = new Map<string, string>();
  for (const p of parts) {
    if (p.rule.as !== 'pivot-cache-definition') continue;
    for (const t of pkg.targets(p.name, 'pivotCacheRecords')) recordDef.set(t.toLowerCase(), p.name);
  }
  const rest = parts
    .filter((p) => p.rule.as !== 'workbook' && p.rule.as !== 'sst' && p.rule.as !== 'sheet')
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (ORDER[a.p.rule.as!] ?? 9) - (ORDER[b.p.rule.as!] ?? 9) || a.i - b.i)
    .map((x) => x.p);
  let appPart: string | undefined;
  for (const p of rest) {
    const name = p.name;
    switch (p.rule.as) {
      case 'table':
        run.table(name, tableSheet.get(name.toLowerCase()));
        break;
      case 'query-table':
        run.queryTable(name);
        break;
      case 'comments':
        run.comments(name);
        break;
      case 'threaded-comments':
        run.threadedComments(name);
        break;
      case 'persons':
        run.persons(name);
        break;
      case 'pivot-cache-definition':
        run.pivotCacheDefinition(name);
        break;
      case 'pivot-cache-records':
        run.pivotCacheRecords(name, recordDef.get(name.toLowerCase()));
        break;
      case 'pivot-table':
        run.pivotTable(name);
        break;
      case 'external-link':
        run.externalLink(name);
        break;
      case 'connections':
        run.connections(name);
        break;
      case 'slicer':
        run.slicer(name);
        break;
      case 'ctrl-prop':
        run.ctrlProp(name);
        break;
      case 'chart': {
        const px = pkg.xml(name);
        run.withFormulas(name, chartUnits(px), px);
        break;
      }
      case 'drawingml': {
        const px = pkg.xml(name);
        run.withFormulas(name, drawingUnits(px), px);
        break;
      }
      case 'vml': {
        const px = pkg.xml(name);
        run.withFormulas(name, vmlUnits(px), px);
        break;
      }
      case 'generic': {
        const px = pkg.xml(name);
        emitUnits(px, genericUnits(px), ctx);
        break;
      }
      case 'app':
        appPart = name;
        break;
      case 'rels':
        run.rels(name);
        break;
      case 'styles':
        break; // read with the workbook
      default: {
        const proc = SHARED_PROCESSORS[p.rule.as!];
        if (!proc) throw new Error(`no processor for ${p.rule.as}`);
        const px = pkg.xml(name);
        emitUnits(px, proc(px, pkg, ctx), ctx);
      }
    }
  }
  if (appPart) run.app(appPart);
  run.finishFormulas();
}

/** Shared string counts and indices must agree with the cells that use them (in sheets a write changed). */
function verifyXlsx(pkg: OoxmlPackage, problems: string[], changed: ReadonlySet<string> | undefined): void {
  const sstName = pkg.actual('xl/sharedStrings.xml');
  const all = !changed || (sstName !== undefined && changed.has(sstName.toLowerCase()));
  const sheets = pkg.parts().filter((p) => /^xl\/worksheets\/[^/]+\.xml$/i.test(p) && (all || changed?.has(p.toLowerCase())));
  if (!sheets.length) return;
  let count = -1;
  if (sstName) {
    const px = pkg.xml(sstName);
    count = 0;
    let root = -1;
    for (let i = 0; i < px.tokens.length; i++) {
      const c = px.canon[i];
      if (c === 'x:sst' && root < 0) root = i;
      if (c === 'x:si' && px.tokens[i]!.type !== 'close') count++;
    }
    // uniqueCount is not checked: inputs disagree with it often and Excel ignores it; process() keeps it
    // as read and corrects it when it rewrites the part.
  }
  for (const part of sheets) {
    const px = pkg.xml(part);
    for (let i = 0; i < px.tokens.length; i++) {
      if (px.canon[i] !== 'x:c' || px.tokens[i]!.type !== 'open') continue;
      if (px.attr(i, 't')?.value !== 's') continue;
      const end = px.match[i]!;
      for (let j = i + 1; j < end; j++) {
        if (px.canon[j] !== 'x:v' || px.tokens[j]!.type !== 'open') continue;
        const idx = parseInt(px.textOf(j), 10);
        if (!(idx >= 0 && idx < count)) {
          problems.push(`${part}: shared string index ${px.textOf(j)} out of range`);
          return;
        }
      }
    }
  }
}

export const XLSX_FORMAT: OoxmlFormat = {
  id: 'xlsx',
  extensions: ['xlsx', 'xlsm', 'xltx', 'xltm', 'xlam'],
  policy: XLSX_POLICY,
  mainPart: 'xl/workbook.xml',
  processors: {},
  rewriteParts: rewriteXlsx,
  verifyExtra: verifyXlsx,
};

export const xlsxHandler = makeOoxmlHandler(XLSX_FORMAT);
