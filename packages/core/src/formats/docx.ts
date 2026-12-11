// Word (.docx, .docm, .dotx, .dotm). Paragraphs are joined across runs for detection and written back
// run by run: the replacement goes into the run where an edit starts, run properties stay.

import { makeOoxmlHandler, type OoxmlFormat } from './ooxml/handler.ts';
import { attributeUnits, byOrder, commonAttrs, COMMON_ATTR_HINTS, type AttrMatcher } from './ooxml/parts.ts';
import { paragraphUnits } from './ooxml/paragraphs.ts';
import { DOCX_POLICY } from './ooxml/policy.ts';
import type { Unit, XmlPart } from './ooxml/xmlpart.ts';

/**
 * Elements whose w:val (or listed attributes) hold text: form fields, content controls, document variables,
 * mail merge, smart tag values, who may edit a range, building block names.
 */
const WML_TEXT_ATTRS: Record<string, readonly string[]> = {
  'w:fldSimple': ['w:instr'],
  'w:docVar': ['w:val'],
  'w:listItem': ['w:displayText', 'w:value'],
  'w:alias': ['w:val'],
  'w:tag': ['w:val'],
  'w:default': ['w:val'],
  'w:statusText': ['w:val'],
  'w:helpText': ['w:val'],
  'w:listEntry': ['w:val'],
  'w:connectString': ['w:val'],
  'w:query': ['w:val'],
  'w:udl': ['w:val'],
  'w:mappedName': ['w:val'],
  'w:attr': ['w:val'],
  'w:permStart': ['w:ed'],
  'w:name': ['w:val'],
  'w:description': ['w:val'],
};

// w:name is also a style's name, which stays: only a building block's name is text
const DOC_PART = new Set(['w:name', 'w:description']);

const WML_ELEMENTS = new Set(Object.keys(WML_TEXT_ATTRS));

const wmlAttrs: AttrMatcher = (el, a, px, i) => {
  const c = commonAttrs(el, a, px, i);
  if (c) return c;
  const list = WML_TEXT_ATTRS[el];
  if (!list || !list.includes(a.canon)) return undefined;
  if (DOC_PART.has(el) && px.parentName(i) !== 'w:docPartPr') return undefined;
  if (el === 'w:permStart') return { kind: 'author', field: 'w:ed' };
  if (el === 'w:docVar') return { kind: 'text', field: px.attr(i, 'w:name')?.value ?? 'w:docVar' };
  if (el === 'w:connectString' || el === 'w:query' || el === 'w:udl') return { kind: 'attribute', field: el };
  if (el === 'w:fldSimple') return { kind: 'text', field: 'w:instr' };
  return { kind: 'text', field: el };
};

/** Body, headers, footers, notes, comments, glossary, styles, numbering, people. */
export function wmlUnits(px: XmlPart): Unit[] {
  return byOrder([...paragraphUnits(px), ...attributeUnits(px, wmlAttrs, COMMON_ATTR_HINTS, WML_ELEMENTS)]);
}

export const DOCX_FORMAT: OoxmlFormat = {
  id: 'docx',
  extensions: ['docx', 'docm', 'dotx', 'dotm'],
  policy: DOCX_POLICY,
  mainPart: 'word/document.xml',
  processors: {
    wml: (px) => wmlUnits(px),
    'wml-settings': (px) => wmlUnits(px),
  },
};

export const docxHandler = makeOoxmlHandler(DOCX_FORMAT);
