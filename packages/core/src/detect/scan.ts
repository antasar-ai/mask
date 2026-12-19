// Pass 1: every segment goes through the fixed patterns, and its text, with its label, goes to the model.
// Rules here only find what has a fixed shape: email addresses (and the name in them), phone numbers, IBANs, IDs,
// values under an ID, phone, birth-date or IBAN header, @handles and tracker mentions, streets with a house number.
// Whether a word is a person or a company, the model decides (classify.ts).

import type { Lexicon } from '../lexicon.ts';
import type { Context, LiteralType, Register, Source } from '../register.ts';
import { SOURCE_CONFIDENCE } from '../register.ts';
import { own } from '../text/normalize.ts';
import type { Segment, SegmentKind } from '../types.ts';
import { cueValue, type CueType, jiraParts, readField, trackerIdField } from './fields.ts';
import { parsePersonName, parseUsername, splitCamel } from './names.ts';
import { findPatterns, JIRA_MENTION_RE, RESERVED_DOMAIN, SHARE_LINK, splitEmail } from './patterns.ts';
import { anyOf, capitalise, FEMALE_TITLES, MALE_TITLES, STREET_ALONE, STREET_PREPOSITIONS, STREET_WORDS } from './words.ts';

const CAP = String.raw`\p{Lu}[\p{L}\p{M}'’]*[\p{L}\p{M}]`;
// Herr Weber, Frau Dr. Lang: the title tells the stand-in's gender, nothing more
const GENDER_RE = new RegExp(String.raw`(?<![\p{L}])(${anyOf([...MALE_TITLES, ...FEMALE_TITLES])})(?:\s+(?:Dr\.|Prof\.))*\s+(${CAP})`, 'gu');
const GENDER_HINT = new RegExp(anyOf([...MALE_TITLES, ...FEMALE_TITLES]), 'u');
// @anna.schmidt, @a_schmidt: a login, which names its person
const MENTION_RE = /(?<![\p{L}\p{N}@.])@([\p{L}][\p{L}\p{M}._-]{1,40}[\p{L}])/gu;
// Azure DevOps: <a href="#" data-vss-mention="version:2.0,<guid>">@Anna Schmidt</a>
const ADO_MENTION_RE = /data-vss-mention=[^>]*>\s*@([^<]{2,80})<\/a>/gi;

// A month abbreviation inside a date is not a name: 25/Jan/26 11:09, 03-Mar-2026, Jan 5, 2026, 5. Mai 2026
const MONTH = String.raw`(?:Jan|Feb|M[äa]r|Mrz|Apr|Mai|May|Jun|Jul|Aug|Sept?|Okt|Oct|Nov|De[zc])`;
const DATE_MONTH_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:\d{1,2}[/-](${MONTH})[/-]\d{2,4}|\d{1,2}\.?\s?(${MONTH})\.?\s?\d{2,4}|(${MONTH})\.?\s\d{1,2}(?:st|nd|rd|th)?,?\s\d{4})(?![\p{L}])`,
  'gu',
);

/** Start offsets of month abbreviations that sit inside a date shape. */
export function monthsInDates(text: string): Set<number> {
  const out = new Set<number>();
  if (!/\d/.test(text)) return out;
  for (const m of text.matchAll(DATE_MONTH_RE)) {
    const mon = m[1] ?? m[2] ?? m[3]!;
    out.add(m.index + m[0].indexOf(mon));
  }
  return out;
}

// every street ends in a house number: 12, 3a, 12-14
const HOUSE = String.raw`\d{1,4}\s?[a-zA-Z]?(?:\s?[-–/]\s?\d{1,4}[a-zA-Z]?)?`;
const PREPOSITION = anyOf(STREET_PREPOSITIONS, { sep: ' ' });
// Hauptstraße 5, Konrad-Adenauer-Straße 1
const STREET_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])(\p{Lu}[\p{L}\p{M}.-]*(?:${anyOf(STREET_WORDS)}|-${anyOf(STREET_WORDS.map(capitalise))}))\s+(${HOUSE})(?![\p{L}\p{N}])`, 'gu');
// Würzburger Ufer 15, Lange Straße 3, Alte Landstraße 12; Swiss and Austrian: Rossauer Lände 3, Lerchenfelder Gürtel 9
const STREET2_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}])(\p{Lu}[\p{L}\p{M}]+(?:er|e|es)\s+${anyOf([...STREET_WORDS, ...STREET_ALONE].map(capitalise))})\s+(${HOUSE})(?![\p{L}\p{N}])`,
  'gu',
);
// Am Graben 16, In der Au 3a, Alte Gasse 3: a street whatever the noun, when a postcode and town follow
const STREET3_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}])((?:${PREPOSITION}|Alte|Alter|Neue|Neuer)\s+\p{Lu}[\p{L}\p{M}-]+)\s+(\d{1,4}\s?[a-zA-Z]?)(?=,?\s+\d{5}\s+\p{Lu})`,
  'gu',
);

/** Mail headers that hold ids, not text: <CAH7…@mail.gmail.com>, <f_mxstmkwl1>. */
export const MESSAGE_ID = /^(?:message-id|in-reply-to|references|resent-message-id|original-message-id|content-id)$/i;

/** Segments the model reads with their label: "Verantwortlich: Anna Schmidt", "From: Anna Schmidt". */
const LABELLED = new Set<SegmentKind>(['cell', 'json-value', 'metadata', 'author', 'mail-header']);

/**
 * What the model reads for a segment, and where the segment's own text starts in it. A value goes with its column
 * header, key or field name, so the model sees what it is ("Name: Sommerprojekt" is no person, "Assignee: Jonas
 * Koch" is one). In a mail header the addresses are blanked out: next to its address a name reads as nothing.
 */
export function modelText(text: string, kind: SegmentKind, field?: string): { text: string; at: number } {
  const t = kind === 'mail-header' ? text.replace(/<[^>]*>|[^\s<>,;"]+@[^\s<>,;"]+/g, (m) => ' '.repeat(m.length)) : text;
  const label = field && LABELLED.has(kind) ? `${field.split('.').pop()}: ` : '';
  return { text: label + t, at: label.length };
}

// The marks live until the folder is written. Keep long paragraphs out of
// the lookup keys. Hash both ways and include length to distinguish large
// segments. Marks with a shared key are unioned, never overwritten.
function compactKey(text: string) {
  if (text.length <= 128) return '=' + text;
  let a = 2166136261;
  let b = 5381;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ text.charCodeAt(text.length - 1 - i);
  }
  return `#${text.length}:${a}:${b}`;
}

/** The same text under another label may read otherwise. */
export const spanKey = (text: string, kind: SegmentKind, field?: string) =>
  `${kind}\u0001${LABELLED.has(kind) ? compactKey(field ?? '') : ''}\u0001${compactKey(text)}`;

/** A person or company the model marked in a segment, in the segment's own text. */
export interface ModelMark {
  start: number;
  end: number;
  label: 'person' | 'org';
  /** A secondary person prediction, useful only for a name confirmed independently. */
  tentative?: boolean;
}

/**
 * Where the model marked people and companies: by file, then by spanKey of the segment. A text is masked as the model
 * read it in its own file, never as it read the same text elsewhere. File and folder names share one place
 * (FILE_NAMES): a folder name is written once for all the files in it.
 */
export type Marks = Map<string, Map<string, ModelMark[]>>;
export const FILE_NAMES = '';

/** Text the model reads: `key` names the segment it came from, `at` where that segment's text starts in it. */
export interface ModelText {
  text: string;
  path: string;
  kind: SegmentKind;
  key: string;
  at: number;
  repeats?: number;
}

/** Only explicit diagnostic runs should limit text coverage. The app batches instead. */
export const FULL_TEXT_BUDGET = Infinity;

/** What the scanner writes to: the register, or a recorder on another thread. It never reads the register back. */
export interface RegisterSink {
  readonly lex: Lexicon;
  addLiteral(type: LiteralType, text: string, path: string, street?: string): unknown;
  addName(first: string | undefined, last: string | undefined, source: Source, confidence: number, ctx?: Context): unknown;
  addOrg(name: string, distinctive: string[], legalForm: string | undefined, source: Source, confidence: number, ctx?: Context, domain?: string): unknown;
  hintGender(name: string, g: 'm' | 'f'): unknown;
}

/** One call to the register, as recorded: replayed in input order, it gives the register a direct scan gives. */
export type ScanOp =
  | ['literal', LiteralType, string, string, string | undefined]
  | ['name', string | undefined, string | undefined, Source, number, Context | undefined]
  | ['org', string, string[], string | undefined, Source, number, Context | undefined, string | undefined]
  | ['gender', string, 'm' | 'f'];

/**
 * What scanning one file found, made on any thread and structured-cloneable. Applied in input order with
 * Scanner.apply, it changes the register and the model's text exactly as scanning the file here would.
 */
export interface ScanRecord {
  ops: ScanOp[];
  /** The text for the model, in order; empty when it was not asked for. */
  texts: Omit<ModelText, 'path'>[];
  /** The file had text that was not asked for: the budget was full when it was read. */
  textLeft: boolean;
}

class Recorder implements RegisterSink {
  readonly ops: ScanOp[] = [];
  readonly lex: Lexicon;
  constructor(lex: Lexicon) {
    this.lex = lex;
  }
  addLiteral(type: LiteralType, text: string, path: string, street?: string) {
    this.ops.push(['literal', type, text, path, street]);
  }
  addName(first: string | undefined, last: string | undefined, source: Source, confidence: number, ctx?: Context) {
    this.ops.push(['name', first, last, source, confidence, ctx]);
  }
  addOrg(name: string, distinctive: string[], legalForm: string | undefined, source: Source, confidence: number, ctx?: Context, domain?: string) {
    this.ops.push(['org', name, distinctive, legalForm, source, confidence, ctx, domain]);
  }
  hintGender(name: string, g: 'm' | 'f') {
    this.ops.push(['gender', name, g]);
  }
}

/** A scanner for one file that records instead of registering: record() hands over what it found. */
export function recordingScanner(lex: Lexicon, keepText: boolean): { scanner: Scanner<RegisterSink>; record(): ScanRecord } {
  const rec = new Recorder(lex);
  const scanner = new Scanner<RegisterSink>(rec, keepText ? Infinity : 0);
  return {
    scanner,
    record: () => ({
      ops: rec.ops,
      texts: scanner.texts,
      textLeft: scanner.partial,
    }),
  };
}

export class Scanner<R extends RegisterSink = Register> {
  readonly reg: R;
  readonly lex: Lexicon;
  /** Text for the model, up to textBudget characters of distinct text. */
  readonly texts: ModelText[] = [];
  textBudget: number;
  /** Text was left out of texts because of the budget: texts do not hold the whole folder. */
  partial = false;
  /** What the model marked: where a word that is also an ordinary word is a name. */
  readonly marks: Marks = new Map();
  private textChars = 0;
  /** Called for every text kept, in order: the model's read can start while the scan goes on. */
  onKeep?: (text: string, path: string) => void;
  /** The budget is used up: no more text is kept. */
  get textFull(): boolean {
    return this.textChars >= this.textBudget;
  }
  // A repeated value with the same field in the same file receives the same
  // model result. Store its multiplicity instead of retaining a million cells.
  private readonly repeated = new Map<string, ModelText>();
  private seenTexts = new Map<string, string>();

  /** Flush between files on either large documents or many small cells. */
  get batchReady(): boolean {
    return this.textChars >= 250_000 || this.texts.length >= 16_000;
  }

  /** Only the optional review count is partial. The register and the model's marks survive each batch. */
  releaseTexts() {
    if (this.texts.length) this.partial = true;
    this.texts.length = 0;
    this.seenTexts.clear();
    this.repeated.clear();
    this.textChars = 0;
  }

  constructor(reg: R, textBudget = FULL_TEXT_BUDGET) {
    this.reg = reg;
    this.lex = reg.lex;
    this.textBudget = textBudget;
  }

  segment(seg: Segment, path: string) {
    const parts = jiraParts(seg);
    if (parts) {
      for (const { segment } of parts) this.segment(segment, path);
      return;
    }
    const text = seg.text;
    if (!text) return;
    const { kind, field } = seg.ctx;
    const cue = kind === 'cell' || kind === 'json-value' || kind === 'attribute' ? readField(field).cue : undefined;
    if (this.cued(seg, path, cue)) return;
    const ctxAt = (at: number): Context => windowContext(text, at, path, kind, field);

    if (text.includes('://')) for (const m of text.matchAll(SHARE_LINK)) this.reg.addLiteral('link', m[0], path);
    for (const h of findPatterns(text)) {
      if (h.type === 'email') this.email(h.text, ctxAt(h.start));
      // Count fixed shapes even in entirely numeric cells and verify the copy against them.
      else this.reg.addLiteral(h.type, h.text, path);
    }
    if (kind === 'json-key' || !/\p{L}/u.test(text)) return;
    this.handles(text, ctxAt);
    this.streets(text, path);
    if (GENDER_HINT.test(text)) for (const m of text.matchAll(GENDER_RE)) this.reg.hintGender(m[2]!, MALE_TITLES.includes(m[1]!) ? 'm' : 'f');
    // a Message-ID or Content-ID is a mail program's id, which the masker replaces whole or leaves (Masker.rewrite):
    // read alone, "f_mxstmkwl1" can look like a name to the model, and its mark would hold the file for nothing
    if (field && MESSAGE_ID.test(field)) return;
    this.keepText(text, path, kind, field);
  }

  /** Text for the model, up to the budget. */
  private keepText(raw: string, path: string, kind: SegmentKind, field?: string) {
    const { text, at } = modelText(raw, kind, field);
    this.keep({ text, kind, key: spanKey(raw, kind, field), at }, path);
  }

  private keep(t: Omit<ModelText, 'path'>, path: string) {
    if (this.textChars >= this.textBudget) {
      this.partial = true;
      return;
    }
    if (this.texts.at(-1)?.path !== path) this.repeated.clear();
    const prior = this.repeated.get(t.key);
    if (prior && prior.text === t.text) {
      prior.repeats = (prior.repeats ?? 1) + (t.repeats ?? 1);
      return;
    }
    // one copy per distinct text, so the file's whole string is not kept alive by a slice, and a repeated text is
    // not copied again; a repeated text is read once (classify.ts), so only the first counts
    let text = this.seenTexts.get(t.text);
    if (text === undefined) {
      text = own(t.text);
      this.seenTexts.set(text, text); // the copy as the key too: a slice as key would keep its file alive
      this.textChars += text.length;
    }
    const kept = { ...t, text, key: own(t.key), path };
    this.repeated.set(kept.key, kept);
    this.texts.push(kept);
    this.onKeep?.(text, path);
  }

  /**
   * What recordingScanner() found in a file, applied here: the same register calls in the same order, the text
   * kept up to the budget. The file's own name is scanned here first, as scanFile does; the record holds only its content.
   */
  apply(rec: ScanRecord, path: string) {
    const reg = this.reg;
    for (const op of rec.ops) {
      if (op[0] === 'literal') reg.addLiteral(op[1], op[2], op[3], op[4]);
      else if (op[0] === 'name') reg.addName(op[1], op[2], op[3], op[4], op[5]);
      else if (op[0] === 'org') reg.addOrg(op[1], op[2], op[3], op[4], op[5], op[6], op[7]);
      else reg.hintGender(op[1], op[2]);
    }
    for (const t of rec.texts) this.keep(t, path);
    // asked without text only once the budget was full: here it would have been left out the same way
    if (rec.textLeft) this.partial = true;
  }

  /** A value under a staff-number, phone, birth-date or IBAN header (bare digits too), or a Jira or
   * Azure DevOps user ID field: registered as a literal, which the masker replaces wherever it occurs. */
  private cued(seg: Segment, path: string, cue: CueType | undefined): boolean {
    const { kind, field } = seg.ctx;
    if (!field) return false;
    const v = seg.text.trim();
    if (cue && cueValue(cue, v)) {
      this.reg.addLiteral(cue, v, path);
      // a login under a user-ID header names its person: a.mueller, anna.mueller
      if (cue === 'id' && /^[\p{L}._-]+$/u.test(v)) {
        const p = parseUsername(v, this.lex);
        if (p?.first && p.last) this.reg.addName(p.first, p.last, 'mention', SOURCE_CONFIDENCE.mention, windowContext(seg.text, 0, path, kind, field));
      }
      return true;
    }
    if (kind === 'json-value' && trackerIdField(field, v)) {
      this.reg.addLiteral('id', v, path);
      // CONTOSO\amueller: the user name alone occurs too
      if (v.includes('\\')) this.reg.addLiteral('id', v.slice(v.lastIndexOf('\\') + 1), path);
      return true;
    }
    return false;
  }

  /** File and folder names: split at _ - . and glued words, read by the model like any text. */
  fileName(name: string, path: string, folder = false) {
    this.segment({ text: fileNameText(name, this.lex, folder), loc: 'file-name', ctx: { kind: 'file-name' } }, path);
  }

  private email(email: string, ctx: Context) {
    this.reg.addLiteral('email', email, ctx.path);
    const { local, domain } = splitEmail(email);
    if (RESERVED_DOMAIN.test(domain)) return;
    if (!this.lex.isFreemail(domain)) this.domain(domain, ctx);
    if (this.lex.isRoleMailbox(local)) return;
    const p = parseUsername(local.split('+')[0]!, this.lex);
    if (p) this.reg.addName(p.first, p.last, 'email', SOURCE_CONFIDENCE.email, ctx);
  }

  domain(domain: string, ctx: Context) {
    const labels = domain.split('.');
    const core = labels.length > 2 && /^(co|com|org|net|gv|ac)$/.test(labels[labels.length - 2]!) ? labels.slice(0, -2) : labels.slice(0, -1);
    const main = core[core.length - 1];
    if (!main || main.length < 3) return;
    const parts = main.split('-').filter(Boolean);
    const distinctive = parts.filter((p) => !this.lex.isIndustryWord(p) && !this.lex.isOrdinary(p) && p.length >= 3);
    if (!distinctive.length) return;
    const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    this.reg.addOrg(parts.map(cap).join(' '), distinctive.map(cap), undefined, 'domain', SOURCE_CONFIDENCE.domain, ctx, domain);
  }

  /** Logins and mentions: @anna.schmidt, [~amueller], an Azure DevOps mention. A login names its person. */
  private handles(text: string, ctxAt: (at: number) => Context) {
    const reg = this.reg;
    const lex = this.lex;
    if (text.includes('@')) for (const m of text.matchAll(MENTION_RE)) {
      const u = m[1]!;
      const p = /[._]/.test(u) ? parseUsername(u, lex) : undefined;
      if (p?.first && p.last) reg.addName(p.first, p.last, 'mention', SOURCE_CONFIDENCE.mention, ctxAt(m.index));
    }
    for (const m of text.matchAll(ADO_MENTION_RE)) {
      const p = parsePersonName(m[1]!.trim(), lex);
      if (p) reg.addName(p.first, p.last, 'mention', SOURCE_CONFIDENCE.mention, ctxAt(m.index));
    }
    if (text.includes('[~')) for (const m of text.matchAll(JIRA_MENTION_RE)) {
      const v = m[1]!;
      if (/^[0-9a-f:-]{12,}$/i.test(v)) reg.addLiteral('id', v, ctxAt(m.index).path);
      else {
        const p = parseUsername(v, lex);
        if (p?.first && p.last) reg.addName(p.first, p.last, 'mention', SOURCE_CONFIDENCE.mention, ctxAt(m.index));
        else reg.addLiteral('id', v, ctxAt(m.index).path);
      }
    }
  }

  /** Streets with a house number; every street pattern ends in one. */
  private streets(text: string, path: string) {
    if (!/\d/.test(text)) return;
    const reg = this.reg;
    for (const m of text.matchAll(STREET2_RE)) reg.addLiteral('address', m[0], path, m[1]!);
    for (const m of text.matchAll(STREET3_RE)) reg.addLiteral('address', `${m[1]} ${m[2]}`, path, m[1]!);
    for (const m of text.matchAll(STREET_RE)) reg.addLiteral('address', m[0], path, m[1]!);
  }
}

/**
 * A file or folder name as the model reads it and the masker writes it: "Protokoll_MuellerNeu.docx" is "Protokoll
 * Mueller Neu". Only spaces are put in, so an offset in it maps back to the name (Masker.fileName).
 */
export function fileNameText(name: string, lex: Lexicon, folder = false): string {
  const dot = folder ? -1 : name.lastIndexOf('.');
  return splitCamel((dot > 0 ? name.slice(0, dot) : name).replace(/[_.]/g, ' '), lex);
}

/** About 64 tokens each side, cut at whitespace; cells are rendered as "Field: value". */
export function windowContext(text: string, at: number, path: string, kind: SegmentKind, field?: string): Context {
  const R = 240;
  let s = Math.max(0, at - R);
  let e = Math.min(text.length, at + R);
  if (s > 0) {
    const sp = text.indexOf(' ', s);
    if (sp >= 0 && sp < at) s = sp + 1;
  }
  if (e < text.length) {
    const sp = text.lastIndexOf(' ', e);
    if (sp > at) e = sp;
  }
  let w = text.slice(s, e);
  let off = at - s;
  if (field && (kind === 'cell' || kind === 'json-value' || kind === 'metadata' || kind === 'mail-header')) {
    const prefix = `${field}: `;
    w = prefix + w;
    off += prefix.length;
  }
  return { text: own(w), at: off, path, kind };
}
