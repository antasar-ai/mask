// Processors shared by Word, Excel and PowerPoint: relationships, document properties, charts,
// DrawingML shapes, VML and a generic fallback. Each returns the units of one part.

import type { HandlerContext, SegmentContext, SegmentKind } from '../../types.ts';
import { localName } from '../xml.ts';
import { relType } from './package.ts';
import { paragraphUnits } from './paragraphs.ts';
import { applyUnit, attrUnit, elementUnit, isNumeric, UnitBuilder, type CanonAttr, type Unit, type XmlPart } from './xmlpart.ts';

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

/** Attributes found in every Office XML part: authors and user IDs, alt text, tooltips. */
export const COMMON_ATTR_HINTS = ['author=', 'initials=', 'userId=', 'userName=', 'descr=', 'title=', 'name=', 'tooltip=', 'alt='];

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
    units.push(attrUnit(px, i, target, `${px.name}#${id}`, { kind: 'attribute', field: type === 'hyperlink' ? 'hyperlink' : type }));
  }
  return units;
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
      units.push(elementUnit(px, i, `${px.name}#${field}${n++}`, { kind: 'metadata', field }));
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

/** VML (legacy shapes, Excel note boxes): text inside text boxes, alt text and image titles. */
export function vmlUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [...attributeUnits(px, commonAttrs, COMMON_ATTR_HINTS)];
  let n = 0;
  const box = new Set(['v:textbox']);
  let current: { b: UnitBuilder; open: number; box: number } | undefined;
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
      if (current.b.text && /\S$/.test(current.b.text)) current.b.addSeparator('\n');
      current.b.addText(px, i);
    } else if (current && t.type === 'selfclose' && /^br$/i.test(localName(px.canon[i]))) {
      current.b.addAtom(i, '\n');
    }
  }
  flush();
  return byOrder(units);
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
