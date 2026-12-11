// Shapes in text that the masker reads: what stands alone as someone's initials, a reply prefix, one person in a
// list, a street and its spellings, an amount. Plain functions of the text, no job state.

import { PARTICLE_ALT } from './detect/names.ts';
import { foldUmlauts, spellings, stripDiacritics } from './text/normalize.ts';
import type { Edit } from './types.ts';

// Two- to four-letter words that are not someone's initials.
export const ABBREVIATIONS = new Set(
  'AG SE KG UG OG EU UK US USA DE AT CH FR IT NL PL ES BE LU DK NO FI CZ HU PT GR IE HR QA PM PO SM BA BI UI UX DB ID IP OS PC PR IR CR CC BCC VG LG MFG BG KW CW FY OK NA TBD FYI ASAP ETA KPI SLA API SAP ERP CRM CEO CFO CTO CIO COO CISO PMO TPL SPOC RACI MVP POC POV ROI TCO EUR CHF USD GBP AM TV AI ML VM VPN SSO MFA AD AAD DNS SQL CSV PDF XLS PPT DOC IAM OT SOC NOC GO IST SOLL AP UAT SIT PROD DEV TEST STG ZIP PN NR TEL FAX DR PROF FR MR MS MRS GMBH LTD INC LLC IPO ESG HSE GDPR DSGVO TOM AVV NDA SOW RFP RFQ RFI BAU MS1 MS2 PL1 IAAS PAAS SAAS AWS GCP SVP VP EVP GF GL BL TL AL DL HL PL LK JF FB MA BR QS AK HR IT SC WP PSP KVP'.split(' '),
);


/** Reply and forward prefixes in subjects and file names: AW: RE_ WG: FW: SV: TR: */
const REPLY_PREFIX = new Set(['AW', 'RE', 'WG', 'FW', 'FWD', 'SV', 'VS', 'TR', 'RV', 'VB', 'ANTW']);

/** "AW:" opening a subject or file name ("AW_ WG_ Statusbericht"), or after "Betreff:" in a quoted mail; in minutes,
 * "RE: Wir brauchen …" is a speaker and stays initials. */
export function isReplyPrefix(text: string, start: number, end: number, subject: boolean): boolean {
  if (!REPLY_PREFIX.has(text.slice(start, end))) return false;
  const before = text.slice(Math.max(0, start - 60), start);
  if (subject) return /^\s?[:_\s]/.test(text.slice(end, end + 2)) && /^(?:\s*\d*\s*(?:\p{L}{2,4}\s?[:_]\s*)*)$/u.test(before);
  return /^\s?:/.test(text.slice(end, end + 2)) && /(?:^|\n)[ \t>]*(?:betreff|subject|thema)[ \t]*:[ \t]*(?:\p{L}{2,4}[ \t]*:[ \t]*)*$/iu.test(before);
}

/** Initials stand alone: in brackets, a list, a cell, or a gap of two spaces. */
export function readsAsInitials(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 3), start);
  const after = text.slice(end, end + 3);
  return /(?:^|[(,:|;/–\-\t\n]|\s{2})\s*$/.test(start <= 3 ? `\n${before}` : before) || /^\s*(?:[),:|;/\t\n]|\s{2}|$)/.test(after);
}

/** Letters of made-up initials. */
export const MADE_UP = 'BDFGHKLMNPRSTVWZ';
export const MADE_UP_RE = /^[BDFGHKLMNPRSTVWZ]+$/;

// Abbreviations that are often someone's initials too; masked in strict contexts only.
export const STRICT_OK = new Set('KG CH ML DL PR MS DR FR AL BL GL TL HL SM BA BG CW KW CC GF AD AM AP OT PO PM QA SE LK JF FB MA BR AK SC OS'.split(' '));

/** Exported for tests only. */
export const readsAsInitialsStrictForTest = (text: string, start: number, end: number, known?: (s: string) => boolean) => readsAsInitialsStrict(text, start, end, known);

export function readsAsInitialsStrict(text: string, start: number, end: number, known?: (s: string) => boolean): boolean {
  if (text[start - 1] === '(' && text[end] === ')') return true;
  if (text.trim() === text.slice(start, end)) return true;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  // "ML: …" or "- OT: Angebot einholen" at the start of a line
  if (/^\s*(?:[-*•–]\s+)?(?:\[[ xX]?\]\s+)?$/.test(text.slice(lineStart, start)) && /^\s*:/.test(text.slice(end, end + 3))) return true;
  // one item of a list of people: "KRAUSS, Sieglinde Blum, DL, Marga Röhrig", "ZEITLER/SM"
  if (inPeopleList(text, start, end, known)) return true;
  // a cell of a Markdown table: | KG |
  if (/\|\s*$/.test(text.slice(Math.max(0, start - 3), start)) && /^\s*\|/.test(text.slice(end, end + 3))) return true;
  // a column of a plain-text table: wide space or a tab before, the line end or wide space after
  return /(?:\t| {2,})$/.test(text.slice(Math.max(0, start - 4), start)) && /^(?:\s*$|\r?\n|\t| {2,})/.test(text.slice(end, end + 3));
}

const LIST_SEP = /[,;/]/;
// one person in a list: Anna Schmidt, Konstantina von Hagenow, Spengler-Friedl, MÜLLER
const PEOPLE_WORD = String.raw`\p{Lu}[\p{Ll}'’-]+(?:(?<=-)\p{Lu}[\p{Ll}'’-]+)*`;
const PEOPLE_ITEM = new RegExp(String.raw`^(?:${PEOPLE_WORD}(?:\s+(?:(?:${PARTICLE_ALT})\s+)*${PEOPLE_WORD}){0,3}|\p{Lu}{4,})$`, 'u');

/** The initials are one item of a , ; / list on their line, and a neighbouring item reads as a name (not more codes like DE, AT). */
function inPeopleList(text: string, start: number, end: number, known?: (s: string) => boolean): boolean {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nl = text.indexOf('\n', end);
  const line = text.slice(lineStart, nl < 0 ? text.length : nl);
  const a = start - lineStart;
  const b = end - lineStart;
  const before = line.slice(0, a);
  const after = line.slice(b);
  const sepBefore = /[,;/]\s*$/.test(before);
  const sepAfter = /^\s*[,;/]/.test(after);
  if (!sepBefore && !sepAfter) return false;
  const items = line.split(LIST_SEP).map((x) => x.trim());
  // Teilnehmer: SL, [[Lea Hoffmann]]: the label and the marks are not part of the item
  const item = (x: string | undefined) => x?.replace(/^.*:\s*/, '').replace(/^\[\[|\]\]$/g, '');
  const prev = item(sepBefore ? before.replace(/\s*[,;/]\s*$/, '').split(LIST_SEP).pop()?.trim() : undefined);
  const next = item(sepAfter ? after.replace(/^\s*[,;/]\s*/, '').split(LIST_SEP)[0]?.trim() : undefined);
  // a neighbour that is someone's initials, or a substitute for them, counts too: the answer must not change when the text is masked again
  return items.length >= 2 && [prev, next].some((x) => x !== undefined && (PEOPLE_ITEM.test(x) || !!known?.(x)));
}

export function withGenitive(list: string[]): string[] {
  const out = [...list];
  for (const s of list) if (!/[sßxz]$/i.test(s)) out.push(`${s}s`);
  return out;
}

export function streetBase(street: string): string {
  return street.replace(/str\.$/i, 'straße').trim();
}

export function streetVariants(base: string): string[] {
  const out = new Set(spellings(base));
  if (/straße$/i.test(base)) {
    const stem = base.slice(0, -6);
    out.add(`${stem}str.`);
    out.add(`${stem}strasse`);
    out.add(`${foldUmlauts(stem)}strasse`);
  }
  return [...out];
}

export function asciiName(s: string): string {
  return stripDiacritics(foldUmlauts(s)).replace(/[^A-Za-z0-9-]/g, '');
}

// Amounts: 2.450.000 €, 318.400 EUR, € 1,2 Mio., 1.187.400,00 € → two significant digits
const AMOUNT_RE = /(?<![\p{L}\p{N}.,])(?:(?:€|EUR|CHF|USD|\$)\s?)?(\d{1,3}(?:[.   ]\d{3})+|\d{4,})(?:,(\d{1,2}))?(?:\s?(?:€|EUR|CHF|USD|\$|Euro|T€|k€))?(?![\p{L}\p{N}])/gu;

export function amountEdits(text: string): Edit[] {
  const out: Edit[] = [];
  for (const m of text.matchAll(AMOUNT_RE)) {
    const hasCurrency = /€|EUR|CHF|USD|\$|Euro/.test(m[0]);
    if (!hasCurrency) continue;
    const intPart = m[1]!;
    const value = Number(intPart.replace(/\D/g, ''));
    if (!Number.isFinite(value) || value < 1000) continue;
    const digits = String(Math.trunc(value)).length;
    const unit = 10 ** Math.max(0, digits - 2);
    const rounded = Math.round(value / unit) * unit;
    const sep = /[.]/.test(intPart) ? '.' : intPart.includes(' ') || intPart.includes(' ') ? ' ' : '';
    const formatted = sep ? String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, sep) : String(rounded);
    const start = m.index + m[0].indexOf(intPart);
    let end = start + intPart.length;
    let replacement = formatted;
    if (m[2] !== undefined) {
      end += 1 + m[2].length;
      replacement += `,${'0'.repeat(m[2].length)}`;
    }
    if (text.slice(start, end) !== replacement) out.push({ start, end, text: replacement });
  }
  return out;
}
