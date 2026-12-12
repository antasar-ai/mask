// Processors shared by Word, Excel and PowerPoint: relationships, document properties, charts,
// DrawingML shapes, VML and a generic fallback. Each returns the units of one part.

import type { HandlerContext, SegmentContext, SegmentKind } from '../../types.ts';
import { utf8 } from '../encoding.ts';
import { encodeText, localName } from '../xml.ts';
import { cleanSheetName, rewriteFormula, SHEET_LIMITS, tokenizeFormula } from './formula.ts';
import { relType } from './package.ts';
import { paragraphUnits } from './paragraphs.ts';
import { applyUnit, attrUnit, elementUnit, isNumeric, setElementText, UnitBuilder, type CanonAttr, type Unit, type XmlPart } from './xmlpart.ts';

// --- emitting -----------------------------------------------------------------------------------

/** Calls ctx.rewrite for each unit in order and applies the edits in write mode. */
export function emitUnits(px: XmlPart, units: Unit[], ctx: HandlerContext): void {
  for (const u of units) emitUnit(px, u, ctx);
}

export function emitUnit(px: XmlPart, u: Unit, ctx: HandlerContext): void {
  if (!u.text || !u.text.trim()) return;
  const seg = { text: u.text, loc: u.loc, ctx: u.ctx };
  const edits = ctx.rewrite(seg);
  if (ctx.mode !== 'write' || !edits || edits.length === 0) return;
  applyUnit(px, u, edits);
}

export function byOrder(units: Unit[]): Unit[] {
  return units.sort((a, b) => a.order - b.order);
}

// --- attributes -----------------------------------------------------------------------------------

export interface AttrHit {
  kind: SegmentKind;
  field?: string;
}

/** Decides whether an attribute of an element is text to rewrite. */
export type AttrMatcher = (el: string, a: CanonAttr, px: XmlPart, i: number) => AttrHit | undefined;

/**
 * Units for attributes chosen by `match`. `hints` are substrings of the raw tag that must occur for
 * the tag to be inspected at all, which keeps big parts fast.
 */
export function attributeUnits(px: XmlPart, match: AttrMatcher, hints: readonly string[], elements?: ReadonlySet<string>): Unit[] {
  const units: Unit[] = [];
  const counters = new Map<string, number>();
  const toks = px.tokens;
  // one search for all hints instead of one per hint
  const hint = hints.length ? new RegExp(hints.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')) : undefined;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.type !== 'open' && t.type !== 'selfclose') continue;
    const el = px.canon[i]!;
    if (!(elements?.has(el) || hint?.test(t.raw))) continue;
    let n = -1;
    for (const a of px.attrs(i)) {
      if (!a.value) continue;
      const m = match(el, a, px, i);
      if (!m) continue;
      if (n < 0) {
        const key = localName(el);
        n = counters.get(key) ?? 0;
        counters.set(key, n + 1);
      }
      const ctx: SegmentContext = { kind: m.kind };
      if (m.field) ctx.field = m.field;
      units.push(attrUnit(px, i, a, `${px.name}#${localName(el)}${n}@${a.canon}`, ctx));
    }
  }
  return units;
}

// Words of the names Office gives new shapes ("Footer Placeholder 3", "Inhaltsplatzhalter 2", "Gerade Verbindung mit Pfeil 7").
const SHAPE_WORDS = new Set(
  (
    'title subtitle content text picture image footer header slide number date chart table media online smartart rectangle textbox box ' +
    'graphic oval straight arrow connector elbow curved group diagram freeform shape rounded corners corner isosceles triangle right left up down ' +
    'line object ink notes vertical ellipse callout star cloud heart pentagon hexagon octagon plus cross frame flowchart process decision ' +
    'chevron brace bracket snip single same side diagonal round speech bubble wordart video audio icon graphic model zoom section summary ' +
    'control button of with and the 3d ' +
    'titel untertitel inhalt textfeld rechteck grafik bild ellipse gerade verbindung mit pfeil gewinkelte gekrümmte gruppieren gruppe ' +
    'tabelle diagramm freihandform form abgerundete ecken ecke gleichschenkliges dreieck nach rechts links oben unten gerader verbinder ' +
    'objekt freihand vertikaler vertikale sprechblase legende stern wolke herz fünfeck sechseck achteck kreuz rahmen flussdiagramm ' +
    'prozess verzweigung eckige klammer geschweifte abgeschnittene symbol piktogramm abschnitt zusammenfassung steuerelement schaltfläche ' +
    'für und der die das von'
  ).split(' '),
);

/** A shape name Office made up (words from its vocabulary and a number), not one a person typed. */
export function isDefaultShapeName(v: string): boolean {
  const m = /^([\p{L}\d][\p{L}\d .:,-]*?)\s+\d+$/u.exec(v.trim());
  if (!m) return false;
  const words = m[1]!.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean);
  return words.length > 0 && words.every((w) => SHAPE_WORDS.has(w) || /(platzhalter|placeholder)$/.test(w));
}

/** Attributes found in every Office XML part: authors and user IDs, alt text, tooltips, signers, WordArt. */
export const COMMON_ATTR_HINTS = ['author=', 'initials=', 'userId=', 'userName=', 'descr=', 'title=', 'name=', 'tooltip=', 'alt=', 'suggestedsigner', 'signinginstructions=', 'string='];

/** A signature line names who signs, with title and address, and what they are told. */
const SIGNER_ATTRS = new Set(['o:suggestedsigner', 'o:suggestedsigner2', 'o:suggestedsigneremail', 'o:signinginstructions']);

export const commonAttrs: AttrMatcher = (el, a) => {
  const ln = localName(a.canon);
  if (ln === 'author' || ln === 'initials' || ln === 'userId' || ln === 'userName') return { kind: 'author', field: a.canon };
  const el0 = localName(el);
  if ((el0 === 'cNvPr' || el0 === 'docPr') && (a.canon === 'descr' || a.canon === 'title' || a.canon === 'name')) {
    if (a.canon === 'name' && isDefaultShapeName(a.value)) return undefined;
    return { kind: 'attribute', field: a.canon };
  }
  if ((el === 'a:hlinkClick' || el === 'a:hlinkHover' || el === 'w:hyperlink') && (a.canon === 'tooltip' || a.canon === 'w:tooltip')) {
    return { kind: 'attribute', field: a.canon };
  }
  if (el.startsWith('v:') && (a.canon === 'alt' || a.canon === 'o:title')) return { kind: 'attribute', field: a.canon };
  if (el === 'o:signatureline' && SIGNER_ATTRS.has(a.canon)) return { kind: 'author', field: a.canon };
  // WordArt: the text of a VML text path
  if (el === 'v:textpath' && a.canon === 'string') return { kind: 'text', field: 'textpath' };
  return undefined;
};

// --- relationships ----------------------------------------------------------------------------------

/** External relationship targets: hyperlinks (mailto:), linked files and templates. */
export function relsUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [];
  for (let i = 0; i < px.tokens.length; i++) {
    const c = px.canon[i];
    if (c !== 'rel:Relationship' && c !== 'Relationship') continue;
    if (!px.tokens[i]!.raw || px.tokens[i]!.type === 'close') continue;
    const attrs = px.attrs(i);
    if ((attrs.find((a) => a.name === 'TargetMode')?.value ?? '').toLowerCase() !== 'external') continue;
    const target = attrs.find((a) => a.name === 'Target');
    if (!target || !target.value) continue;
    const id = attrs.find((a) => a.name === 'Id')?.value ?? String(i);
    const type = relType(attrs.find((a) => a.name === 'Type')?.value ?? '');
    units.push(decodedLink(px, attrUnit(px, i, target, `${px.name}#${id}`, { kind: 'attribute', field: type === 'hyperlink' ? 'hyperlink' : type })));
  }
  return units;
}

const ESCAPE = /%[0-9A-Fa-f]{2}/;
const ESCAPES = /(?:%[0-9A-Fa-f]{2})+/y;
const LATIN1 = new TextDecoder('windows-1252');

/**
 * A link with %XX escapes as the text it stands for: "Max%20M%C3%BCller" reads "Max Müller". The
 * replacement goes back escaped; what no edit touches keeps its escapes as they were.
 */
export function decodedLink(px: XmlPart, u: Unit): Unit {
  if (!ESCAPE.test(u.text)) return u;
  const { text, at } = percentDecode(u.text);
  return { ...u, text, pieces: [], apply: (edits) => applyUnit(px, u, edits.map((e) => ({ start: at[e.start]!, end: at[e.end]!, text: percentEncode(e.text) }))) };
}

/** Escapes decoded as UTF-8, a byte that is no UTF-8 as Windows-1252; at[k] is the raw offset of text offset k. */
function percentDecode(s: string): { text: string; at: number[] } {
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < s.length; ) {
    ESCAPES.lastIndex = i;
    const run = ESCAPES.exec(s);
    if (!run) {
      at.push(i);
      text += s[i++];
      continue;
    }
    const bytes = Uint8Array.from(run[0].slice(1).split('%'), (h) => parseInt(h, 16));
    for (let b = 0; b < bytes.length; ) {
      const lead = bytes[b]!;
      const n = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
      let ch: string | undefined;
      if (n && b + n <= bytes.length) {
        try {
          ch = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(b, b + n));
        } catch {
          ch = undefined;
        }
      }
      const len = ch === undefined ? 1 : n;
      ch ??= LATIN1.decode(bytes.subarray(b, b + 1));
      // both halves of a surrogate pair start where the character starts: an edit never splits an escape
      for (let k = 0; k < ch.length; k++) at.push(i + b * 3);
      text += ch;
      b += len;
    }
    i += run[0].length;
  }
  at.push(s.length);
  return { text, at };
}

/** Escapes what a URL cannot hold as it is: spaces, non-ASCII letters, %. */
function percentEncode(s: string): string {
  return s.replace(/[^A-Za-z0-9\-._~!$&'()*+,;=:@/\\?#]+/g, (m) => [...utf8(m)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
}

// --- document properties --------------------------------------------------------------------------------

const CORE_SKIP = new Set(['dcterms:created', 'dcterms:modified', 'cp:lastPrinted', 'cp:revision']);

/** docProps/core.xml: creator, last modified by, title, subject, keywords, description, category. */
export function coreUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [];
  for (let i = 0; i < px.tokens.length; i++) {
    if (px.tokens[i]!.type !== 'open') continue;
    if (px.parentName(i) !== 'cp:coreProperties') continue;
    const name = px.canon[i]!;
    if (CORE_SKIP.has(name)) continue;
    units.push(elementUnit(px, i, `${px.name}#${name}`, { kind: 'metadata', field: name }));
  }
  return units;
}

const APP_FIELDS = new Set(['Company', 'Manager', 'Template', 'HyperlinkBase']);

/** docProps/app.xml: company, manager, template, and the titles of parts (sheet names, slide titles). */
export function appUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [];
  let n = 0;
  const vectorOf = new Set(['ep:TitlesOfParts', 'ep:HLinks']);
  for (let i = 0; i < px.tokens.length; i++) {
    if (px.tokens[i]!.type !== 'open') continue;
    const name = px.canon[i]!;
    const ln = localName(name);
    if (px.parentName(i) === 'ep:Properties' && APP_FIELDS.has(ln)) {
      units.push(elementUnit(px, i, `${px.name}#${ln}`, { kind: 'metadata', field: ln }));
    } else if ((name === 'vt:lpstr' || name === 'vt:lpwstr') && px.hasAncestor(i, vectorOf)) {
      const field = px.hasAncestor(i, new Set(['ep:HLinks'])) ? 'HLinks' : 'TitlesOfParts';
      const u = elementUnit(px, i, `${px.name}#${field}${n++}`, { kind: 'metadata', field });
      units.push(field === 'HLinks' ? decodedLink(px, u) : u);
    }
  }
  return units;
}

// --- DrawingML, charts, VML ---------------------------------------------------------------------------------

/** Shapes, text boxes, tables, SmartArt and chart text: paragraphs plus alt text and authors. */
export function drawingUnits(px: XmlPart): Unit[] {
  return byOrder([...paragraphUnits(px), ...attributeUnits(px, commonAttrs, COMMON_ATTR_HINTS)]);
}

const NUMERIC_CACHE = new Set(['c:numCache', 'c:numLit', 'cx:numDim']);
const STR_DIM = new Set(['cx:strDim']);

/** Chart parts: rich text (titles, labels), string caches (categories, series names), chartex data. */
export function chartUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [...paragraphUnits(px), ...attributeUnits(px, commonAttrs, COMMON_ATTR_HINTS)];
  let n = 0;
  for (let i = 0; i < px.tokens.length; i++) {
    if (px.tokens[i]!.type !== 'open') continue;
    const name = px.canon[i];
    let take = false;
    if (name === 'c:v' || name === 'cx:v') take = !px.hasAncestor(i, NUMERIC_CACHE);
    else if (name === 'cx:pt') take = px.hasAncestor(i, STR_DIM);
    if (!take) continue;
    const u = elementUnit(px, i, `${px.name}#v${n++}`, { kind: 'cell', field: 'chart' });
    if (isNumeric(u.text)) continue;
    units.push(u);
  }
  return byOrder(units);
}

const BLOCK = /^(?:div|p|br|li|tr|td|th|h[1-6])$/i;

const RANGE = new Set(['c:f', 'cx:f', 'c15:f', 'c15:sqref']);

/** The range formulas of a chart, by the token of their element: read before the chart is masked. */
export function chartRanges(px: XmlPart): Map<number, string> {
  const out = new Map<number, string>();
  for (let i = 0; i < px.tokens.length; i++) if (px.tokens[i]!.type === 'open' && RANGE.has(px.canon[i]!)) out.set(i, px.textOf(i));
  return out;
}

const sheetNamesOf = (formula: string) => tokenizeFormula(formula).flatMap((p) => (p.type === 'sheet' && p.ext === undefined ? p.names! : []));

/**
 * Once the chart's embedded workbook is masked: the names its sheets got there (sheets, lower case, to
 * new name) go into the chart's ranges. That follows what masking alike cannot know, such as "(2)" for
 * two sheets that mask to one name. A range naming no sheet of the workbook keeps what masking alike made.
 */
export function followSheetRenames(px: XmlPart, before: ReadonlyMap<number, string>, sheets: ReadonlyMap<string, string>): void {
  for (const [open, formula] of before) {
    const now = px.textOf(open);
    const was = sheetNamesOf(formula);
    const is = sheetNamesOf(now);
    const alike = new Map(was.length === is.length ? was.map((n, k) => [n, is[k]!]) : []);
    const out = rewriteFormula(formula, { sheet: (name, ext) => (ext === undefined ? (sheets.get(name.toLowerCase()) ?? alike.get(name)) : undefined) });
    if (out !== now) setElementText(px, open, encodeText(out));
  }
}

/**
 * Sheet names in the ranges of a chart in Word or PowerPoint. The embedded workbook masks its sheet names
 * on its own; these are masked alike (same text, same kind), so the chart still names its sheets.
 */
export function chartSheetUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [];
  let n = 0;
  for (let i = 0; i < px.tokens.length; i++) {
    if (px.tokens[i]!.type !== 'open' || !RANGE.has(px.canon[i]!)) continue;
    const open = i;
    let formula = px.textOf(i);
    const names = new Set<string>();
    for (const p of tokenizeFormula(formula)) if (p.type === 'sheet' && p.ext === undefined) for (const name of p.names!) names.add(name);
    for (const name of names) {
      units.push({
        text: name,
        loc: `${px.name}#sheet${n++}`,
        ctx: { kind: 'subject', field: 'sheet', limits: SHEET_LIMITS },
        pieces: [],
        order: i,
        apply: (_e, next) => {
          const to = cleanSheetName(next) || name;
          const out = rewriteFormula(formula, { sheet: (s, ext) => (ext === undefined && s === name ? to : undefined) });
          if (out === formula) return;
          formula = out;
          setElementText(px, open, encodeText(out));
        },
      });
    }
  }
  return units;
}

/** VML (legacy shapes, Excel note boxes): text inside text boxes, alt text and image titles. */
export function vmlUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [...attributeUnits(px, commonAttrs, COMMON_ATTR_HINTS)];
  let n = 0;
  const box = new Set(['v:textbox']);
  let current: { b: UnitBuilder; open: number; box: number } | undefined;
  // runs of one line (<font>Bernd </font><font>Hu</font><font>ber</font>) are one text; lines end at blocks
  let broken = false;
  const flush = () => {
    if (current && current.b.hasText) {
      units.push({ text: current.b.text, loc: `${px.name}#textbox${n}`, ctx: { kind: 'paragraph' }, pieces: current.b.pieces, order: current.open });
    }
    if (current) n++;
    current = undefined;
  };
  for (let i = 0; i < px.tokens.length; i++) {
    const t = px.tokens[i]!;
    if (t.type === 'open' && px.canon[i] === 'v:textbox') {
      flush();
      current = { b: new UnitBuilder(), open: i, box: i };
    } else if (t.type === 'close' && px.canon[i] === 'v:textbox') flush();
    else if (current && (t.type === 'text' || t.type === 'cdata') && px.hasAncestor(i, box)) {
      // Text boxes in Word VML carry w:txbxContent, handled as paragraphs; here only HTML-like content.
      if (px.hasAncestor(i, new Set(['w:txbxContent']))) continue;
      if (!t.raw.trim()) continue;
      if (broken && current.b.text && /\S$/.test(current.b.text)) current.b.addSeparator('\n');
      broken = false;
      current.b.addText(px, i);
    } else if (current && t.type === 'selfclose' && /^br$/i.test(localName(px.canon[i]))) {
      current.b.addAtom(i, '\n');
    } else if (current && (t.type === 'open' || t.type === 'close' || t.type === 'selfclose') && BLOCK.test(localName(px.canon[i]))) {
      broken = true;
    }
  }
  flush();
  return byOrder(units);
}

const THEME_NAMED = new Set(['a:theme', 'a:clrScheme', 'a:fontScheme', 'a:fmtScheme']);

/** Themes: the names of a theme and its colour, font and effect sets often name the company. Fonts stay. */
export function themeUnits(px: XmlPart): Unit[] {
  return attributeUnits(px, (el, a) => (THEME_NAMED.has(el) && a.canon === 'name' ? { kind: 'attribute', field: localName(el) } : undefined), [], THEME_NAMED);
}

// --- generic --------------------------------------------------------------------------------------------------

const GENERIC_ATTRS = new Set(['value', 'val', 'name', 'caption', 'displayName', 'title', 'descr', 'description', 'text', 'label']);
const GUID = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;

export const genericAttrs: AttrMatcher = (el, a, px, i) => {
  const c = commonAttrs(el, a, px, i);
  if (c) return c;
  if (!GENERIC_ATTRS.has(localName(a.canon))) return undefined;
  if (!/\p{L}/u.test(a.value) || GUID.test(a.value)) return undefined;
  return { kind: 'attribute', field: a.canon };
};

/**
 * Fallback for parts with free-form content (add-in settings, rich data, revisions): every text node that
 * is not a number, and name/value/caption-like attributes.
 */
export function genericUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [...paragraphUnits(px)];
  const inPara = new Set(['w:p', 'a:p']);
  let n = 0;
  for (let i = 0; i < px.tokens.length; i++) {
    const t = px.tokens[i]!;
    if (t.type !== 'open') continue;
    if (px.canon[i] === 'w:p' || px.canon[i] === 'a:p') continue;
    const tt = px.textTokens(i);
    if (!tt.length || px.hasAncestor(i, inPara)) continue;
    const u = elementUnit(px, i, `${px.name}#${localName(px.canon[i])}${n++}`, { kind: 'text', field: px.canon[i]! });
    if (!u.text.trim() || isNumeric(u.text)) continue;
    units.push(u);
  }
  units.push(...attributeUnits(px, genericAttrs, [...COMMON_ATTR_HINTS, 'value=', 'val=', 'caption=', 'displayName=', 'description=', 'text=', 'label=']));
  return byOrder(units);
}
