// PowerPoint (.pptx, .pptm, .potx, .ppsx). Slides, layouts, masters, notes and handouts are DrawingML:
// paragraphs joined across runs, tables as cells. Comments, comment authors and tags are rewritten too.

import { makeOoxmlHandler, type OoxmlFormat } from './ooxml/handler.ts';
import { attributeUnits, byOrder, commonAttrs, COMMON_ATTR_HINTS, type AttrMatcher } from './ooxml/parts.ts';
import { paragraphUnits } from './ooxml/paragraphs.ts';
import { PPTX_POLICY } from './ooxml/policy.ts';
import { elementUnit, type Unit, type XmlPart } from './ooxml/xmlpart.ts';

const PML_ELEMENTS = new Set(['p:cmAuthor', 'p188:author', 'p:tag', 'p14:section', 'p:custShow', 'p:cSld']);

const pmlAttrs: AttrMatcher = (el, a, px, i) => {
  const c = commonAttrs(el, a, px, i);
  if (c) return c;
  if ((el === 'p:cmAuthor' || el === 'p188:author') && a.canon === 'name') return { kind: 'author', field: 'name' };
  if (el === 'p:tag' && a.canon === 'val') return { kind: 'text', field: px.attr(i, 'name')?.value ?? 'tag' };
  if ((el === 'p14:section' || el === 'p:custShow' || el === 'p:cSld') && a.canon === 'name') return { kind: 'text', field: el };
  return undefined;
};

/** Slides, layouts, masters, notes, handouts, comments, comment authors, tags, presentation.xml. */
export function pmlUnits(px: XmlPart): Unit[] {
  const units: Unit[] = [...paragraphUnits(px), ...attributeUnits(px, pmlAttrs, COMMON_ATTR_HINTS, PML_ELEMENTS)];
  let n = 0;
  for (let i = 0; i < px.tokens.length; i++) {
    // Legacy comments keep their text in p:text, without paragraphs.
    if (px.tokens[i]!.type === 'open' && px.canon[i] === 'p:text') {
      units.push(elementUnit(px, i, `${px.name}#text${n++}`, { kind: 'paragraph' }));
    }
  }
  return byOrder(units);
}

export const PPTX_FORMAT: OoxmlFormat = {
  id: 'pptx',
  extensions: ['pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'ppam'],
  policy: PPTX_POLICY,
  mainPart: 'ppt/presentation.xml',
  processors: {
    pml: (px) => pmlUnits(px),
  },
};

export const pptxHandler = makeOoxmlHandler(PPTX_FORMAT);
