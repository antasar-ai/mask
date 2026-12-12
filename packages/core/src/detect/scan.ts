// Pass 1: every segment goes through patterns, structure rules and the candidate finder.
// Structure and patterns write to the register directly; unknown capitalised words wait for the model.

import type { Lexicon } from '../lexicon.ts';
import type { Context, LiteralType, Register, Source } from '../register.ts';
import { SOURCE_CONFIDENCE } from '../register.ts';
import { isAllCaps, isCapitalized, nameKey } from '../text/normalize.ts';
import type { Segment, SegmentKind } from '../types.ts';
import { cueValue, type CueType, ORG_META, PERSON_META, readField, trackerIdField } from './fields.ts';
import { inList, PARTICLE_ALT, parsePersonName, parseUsername, PARTICLES, splitCamel, splitPeople } from './names.ts';
import { EMAIL_RE, findPatterns, JIRA_MENTION_RE, RESERVED_DOMAIN, splitEmail } from './patterns.ts';
import { anyOf, capitalise, CLOSING, FEMALE_TITLES, GREETINGS, MALE_TITLES, STREET_ALONE, STREET_PREPOSITIONS, STREET_WORDS, TITLES } from './words.ts';

export interface Candidate {
  key: string;
  text: string;
  mentions: number;
  /** The first MAX_CANDIDATE_FILES files it occurs in; fileCount has the number of all. */
  files: Set<string>;
  fileCount: number;
  contexts: Context[];
  /** In a name list (first names or surnames). */
  lexicon: boolean;
  modelScore?: number;
  modelLabel?: string;
}

const CAP = String.raw`\p{Lu}[\p{L}\p{M}'’]*[\p{L}\p{M}]`;
const CAPH = String.raw`${CAP}(?:-${CAP})*`;
const PART = String.raw`(?:${PARTICLE_ALT})`;

const HONORIFIC_RE = new RegExp(
  String.raw`(?<![\p{L}])(${anyOf(TITLES)})((?:\s+(?:Dr\.|Prof\.|Dipl\.-\p{L}+\.?|Ing\.|med\.|rer\.\s?nat\.))*)\s+(${CAPH})((?:\s+${PART})*\s+${CAPH})?`,
  'gu',
);
const SALUTATION_RE = new RegExp(
  String.raw`(?:^|[\n.!?;]\s*|\s)${anyOf(GREETINGS)}\s*,?\s+(${CAPH})(?:\s+(${CAPH}))?\s*(?=[,!:\n]|$)`,
  'gu',
);
// a greeting before a title or a group: Hallo Herr Weber, Hallo Team, Liebe Kollegen
const SALUTATION_STOP = new Set(['team', 'zusammen', 'alle', 'allerseits', 'kollegen', 'kolleginnen', 'leute', 'everyone', 'all', 'folks', 'together', 'there', 'damen', 'ladies', 'jungs', 'ihr', 'euch', 'dir', 'ihnen']);
const CLOSING_RE = new RegExp(String.raw`(?:^|\n)[ \t]*${CLOSING}[ \t]*[,!.]?[ \t]*(?:\n[ \t]*\n?[ \t]*|[ \t]+)([^\n]{2,60})`, 'giu');
// The same words without the context around them: a cheap test before the pattern runs.
const HONORIFIC_HINT = new RegExp(anyOf(TITLES), 'u');
const SALUTATION_HINT = new RegExp(anyOf(GREETINGS), 'u');
const CLOSING_HINT = new RegExp(CLOSING, 'iu');
const TEAM_WORD = /(?:team|desk|management|support|office|büro|abteilung|gruppe|service|center|centre|hotline|redaktion|vertrieb)$/i;
const NAME_SHAPE_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])(${CAPH})((?:\s+${PART})*)\s+(${CAPH})(?![\p{L}\p{M}])`, 'gu');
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
const LASTFIRST_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])(${CAPH}),\s+(${CAP})(?![\p{L}\p{M}])`, 'gu');
// every street ends in a house number: 12, 3a, 12-14
const HOUSE = String.raw`\d{1,4}\s?[a-zA-Z]?(?:\s?[-–/]\s?\d{1,4}[a-zA-Z]?)?`;
const PREPOSITION = anyOf(STREET_PREPOSITIONS, { sep: ' ' });
// Hauptstraße 5, Konrad-Adenauer-Straße 1, An der Alster 3
const STREET_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}])((?:\p{Lu}[\p{L}\p{M}.-]*(?:${anyOf(STREET_WORDS)}|-${anyOf(STREET_WORDS.map(capitalise))}))|(?:${PREPOSITION}\s+\p{Lu}[\p{L}\p{M}-]+))\s+(${HOUSE})(?![\p{L}\p{N}])`,
  'gu',
);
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
/** The hyphenated word around text[at..at+len] is a city or a never-mask term. */
function inProtectedCompound(text: string, at: number, len: number, lex: Lexicon): boolean {
  let a = at;
  let b = at + len;
  while (a > 0 && /[\p{L}\p{M}-]/u.test(text[a - 1]!)) a--;
  while (b < text.length && /[\p{L}\p{M}-]/u.test(text[b]!)) b++;
  const compound = text.slice(a, b).replace(/^-+|-+$/g, '');
  return lex.isCity(compound) || lex.isNeverMask(compound);
}
const TOKEN_RE = /(?<![\p{L}\p{M}\p{N}])(\p{Lu}[\p{L}\p{M}'’]*[\p{L}\p{M}])(?![\p{L}\p{M}])/gu;

/** Paths kept per candidate; fileCount counts them all. */
const MAX_CANDIDATE_FILES = 64;

/**
 * The model reads all running text up to this many characters of distinct text, however long that takes: about
 * 5.5 hours on the processor, 30 minutes on the graphics card. The scan shows the time left. It is a ceiling for
 * the worker's memory (the text is held twice, about 80 MB), not for time; beyond it, the model reads the
 * candidates in their contexts.
 */
export const FULL_TEXT_BUDGET = 20_000_000;

/** What the scanner writes to: the register, or a recorder on another thread. It never reads the register back. */
export interface RegisterSink {
  readonly lex: Lexicon;
  readonly initials: { add(value: string): unknown };
  addLiteral(type: LiteralType, text: string, path: string, street?: string): unknown;
  addName(first: string | undefined, last: string | undefined, source: Source, confidence: number, ctx?: Context): unknown;
  addToken(text: string, role: 'first' | 'last', source: Source, confidence: number, ctx?: Context, paired?: boolean): unknown;
  addOrg(name: string, distinctive: string[], legalForm: string | undefined, source: Source, confidence: number, ctx?: Context, domain?: string): unknown;
  hintGender(name: string, g: 'm' | 'f'): unknown;
}

/** One call to the register, as recorded: replayed in input order, it gives the register a direct scan gives. */
export type ScanOp =
  | ['literal', LiteralType, string, string, string | undefined]
  | ['name', string | undefined, string | undefined, Source, number, Context | undefined]
  | ['token', string, 'first' | 'last', Source, number, Context | undefined, boolean | undefined]
  | ['org', string, string[], string | undefined, Source, number, Context | undefined, string | undefined]
  | ['gender', string, 'm' | 'f']
  | ['initials', string];

/**
 * What scanning one file found, made on any thread and structured-cloneable. Applied in input order with
 * Scanner.apply, it changes the register, the candidates and the model's text exactly as scanning the file here would.
 */
export interface ScanRecord {
  ops: ScanOp[];
  /** Per word: its mentions in the file and the first contexts (no more than three can ever be kept from one file). */
  candidates: { key: string; text: string; mentions: number; contexts: Context[]; lexicon: boolean }[];
  /** The running text for the model, in order; empty when it was not asked for. */
  texts: { text: string; kind: SegmentKind }[];
  /** The file had running text that was not asked for: the budget was full when it was read. */
  textLeft: boolean;
}

class Recorder implements RegisterSink {
  readonly ops: ScanOp[] = [];
  readonly initials = { add: (v: string) => this.ops.push(['initials', v]) };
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
  addToken(text: string, role: 'first' | 'last', source: Source, confidence: number, ctx?: Context, paired?: boolean) {
    this.ops.push(['token', text, role, source, confidence, ctx, paired]);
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
      candidates: [...scanner.candidates.values()].map((c) => ({ key: c.key, text: c.text, mentions: c.mentions, contexts: c.contexts, lexicon: c.lexicon })),
      texts: scanner.texts.map((t) => ({ text: t.text, kind: t.kind })),
      textLeft: scanner.partial,
    }),
  };
}

export class Scanner<R extends RegisterSink = Register> {
  readonly reg: R;
  readonly lex: Lexicon;
  readonly candidates = new Map<string, Candidate>();
  /** Running text for the model's full read, up to textBudget characters of distinct text. */
  readonly texts: { text: string; path: string; kind: SegmentKind }[] = [];
  textBudget: number;
  /** Running text was left out of texts because of the budget: texts do not hold the whole folder. */
  partial = false;
  /** How sure the model was of a word (by name key) as a person, and as a company, wherever it read it. */
  readonly modelPerson = new Map<string, number>();
  readonly modelOrg = new Map<string, number>();
  private textChars = 0;
  /** Called for every text kept, in order: the model's full read can start while the scan goes on. */
  onKeep?: (text: string, path: string) => void;
  /** The budget is used up: no more running text is kept. */
  get textFull(): boolean {
    return this.textChars >= this.textBudget;
  }
  private seenTexts = new Map<string, string>();
  /** Keys of the candidates already counted for the file being scanned (files are scanned one at a time). */
  private inFile = new Set<string>();
  private inFilePath = '';

  constructor(reg: R, textBudget = FULL_TEXT_BUDGET) {
    this.reg = reg;
    this.lex = reg.lex;
    this.textBudget = textBudget;
  }

  segment(seg: Segment, path: string) {
    const text = seg.text;
    if (!text) return;
    const kind = seg.ctx.kind;
    const field = seg.ctx.field;
    const read = kind === 'cell' || kind === 'json-value' || kind === 'attribute' ? readField(field) : undefined;
    if (read && this.cued(seg, path, read.cue)) return;
    if (!/\p{L}/u.test(text)) return;
    const ctxAt = (at: number): Context => windowContext(text, at, path, kind, seg.ctx.field);

    for (const h of findPatterns(text)) {
      if (h.type === 'email') this.email(h.text, ctxAt(h.start));
      // a value found by its shape is found again wherever it stands; one found by its cue word is replaced
      // everywhere, also where no cue precedes it. IBANs carry a checksum, so the raw sweep searches for them.
      else if (h.cued || h.type === 'iban') this.reg.addLiteral(h.type, h.text, path);
    }

    if (kind === 'mail-header') this.people(text, 'header', ctxAt(0));
    else if (kind === 'metadata' || kind === 'author') {
      if (kind === 'author' || (field && PERSON_META.test(field))) this.people(text, kind === 'author' ? 'author' : 'metadata', ctxAt(0));
      else if (field && ORG_META.test(field)) this.orgValue(text, ctxAt(0));
    } else if (read) {
      const cls = read.cls;
      const v = text.trim();
      if ((cls === 'initials' || cls === 'person') && /^\p{Lu}{2,4}$/u.test(v)) this.reg.initials.add(v);
      else if (cls === 'person') this.people(text, 'field', ctxAt(0));
      else if (cls === 'first' && /^\p{L}[\p{L}\p{M}' -]{1,40}$/u.test(text.trim())) this.reg.addToken(text.trim(), 'first', 'field', 0.95, ctxAt(0));
      else if (cls === 'last' && /^\p{L}[\p{L}\p{M}' -]{1,40}$/u.test(text.trim())) this.reg.addName(undefined, text.trim(), 'field', 0.95, ctxAt(0));
      else if (cls === 'org') this.orgValue(text, ctxAt(0));
    }
    // a header cell gets no field rules, but may hold names ("Aufgabe;Anna Schmidt;Jonas Weber")
    if (kind === 'json-key') return;

    this.runningText(text, ctxAt);
    this.collectCandidates(text, ctxAt, path);
    if (kind !== 'file-name') this.keepText(text, path, kind);
  }

  /** Running text for the model's full read, up to the budget. */
  private keepText(text: string, path: string, kind: SegmentKind) {
    if (this.textChars >= this.textBudget) {
      this.partial = true;
      return;
    }
    // one copy per distinct text, so the file's whole string is not kept alive by a slice, and a repeated
    // text is not copied again; a repeated text is read once (classify.ts), so only the first counts
    let t = this.seenTexts.get(text);
    if (t === undefined) {
      t = own(text);
      this.seenTexts.set(t, t); // the copy as the key too: a slice as key would keep its file alive
      this.textChars += t.length;
    }
    this.texts.push({ text: t, path, kind });
    this.onKeep?.(t, path);
  }

  /**
   * What recordingScanner() found in a file, applied here: the same register calls in the same order, the
   * candidates counted and their contexts kept by the rule collectCandidates() uses, the text kept up to the budget.
   * The file's own name is scanned here first, as scanFile does; the record holds only its content.
   */
  apply(rec: ScanRecord, path: string) {
    const reg = this.reg;
    for (const op of rec.ops) {
      if (op[0] === 'literal') reg.addLiteral(op[1], op[2], op[3], op[4]);
      else if (op[0] === 'name') reg.addName(op[1], op[2], op[3], op[4], op[5]);
      else if (op[0] === 'token') reg.addToken(op[1], op[2], op[3], op[4], op[5], op[6]);
      else if (op[0] === 'org') reg.addOrg(op[1], op[2], op[3], op[4], op[5], op[6], op[7]);
      else if (op[0] === 'gender') reg.hintGender(op[1], op[2]);
      else reg.initials.add(op[1]);
    }
    if (path !== this.inFilePath) {
      this.inFilePath = path;
      this.inFile.clear();
    }
    for (const r of rec.candidates) {
      let c = this.candidates.get(r.key);
      if (!c) {
        c = { key: r.key, text: r.text, mentions: 0, files: new Set(), fileCount: 0, contexts: [], lexicon: r.lexicon };
        this.candidates.set(r.key, c);
      }
      c.mentions += r.mentions;
      if (!this.inFile.has(r.key)) {
        this.inFile.add(r.key);
        c.fileCount++;
        if (c.files.size < MAX_CANDIDATE_FILES) c.files.add(path);
      }
      for (const ctx of r.contexts) if (c.contexts.length < 8 && !c.contexts.some((x) => x.path === path && c!.contexts.length >= 3)) c.contexts.push(ctx);
    }
    for (const t of rec.texts) this.keepText(t.text, path, t.kind);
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
      if (cue === 'id' && /^[\p{L}._-]+$/u.test(v)) {
        const p = parseUsername(v, this.lex);
        if (p?.first && p.last) this.reg.addName(p.first, p.last, 'field', SOURCE_CONFIDENCE.field, windowContext(seg.text, 0, path, kind, field));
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

  /** File and folder names: tokens split at _ - . and spaces become candidates; known names are registered weakly. */
  fileName(name: string, path: string) {
    const base = name.replace(/\.[A-Za-z0-9]{1,5}$/, '');
    const spaced = splitCamel(base.replace(/[_.]+/g, ' '), this.lex);
    this.segment({ text: spaced, loc: 'file-name', ctx: { kind: 'file-name' } }, path);
  }

  private people(value: string, source: Source, ctx: Context) {
    for (const part of splitPeople(value)) {
      const display = part.replace(/<[^>]*>/g, '').replace(EMAIL_RE, '').trim();
      if (!display) continue;
      const p = parsePersonName(display, this.lex);
      if (p) this.reg.addName(p.first, p.last, source, SOURCE_CONFIDENCE[source], ctx);
    }
  }

  private email(email: string, ctx: Context) {
    this.reg.addLiteral('email', email, ctx.path);
    const { local, domain } = splitEmail(email);
    if (RESERVED_DOMAIN.test(domain)) return;
    if (!this.lex.isFreemail(domain)) this.domain(domain, ctx);
    if (this.lex.isRoleMailbox(local)) return;
    const p = parseUsername(local, this.lex);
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

  private orgValue(value: string, ctx: Context) {
    for (const part of value.split(/[;\n]/)) {
      const v = part.trim();
      if (!v || v.length > 80) continue;
      const lf = [...v.matchAll(this.lex.legalFormRe)].pop();
      const name = lf ? v.slice(0, lf.index).trim().replace(/[,]$/, '') : v;
      const tokens = name.split(/[\s]+/).filter(Boolean);
      const distinctive = tokens.filter((t) => !this.lex.isIndustryWord(t) && /\p{L}/u.test(t));
      if (distinctive.length) this.reg.addOrg(v, distinctive, lf?.[0], 'org-field', SOURCE_CONFIDENCE['org-field'], ctx);
    }
  }

  private runningText(text: string, ctxAt: (at: number) => Context) {
    const reg = this.reg;
    const lex = this.lex;
    if (HONORIFIC_HINT.test(text)) for (const m of text.matchAll(HONORIFIC_RE)) {
      const a = m[3]!;
      const b = m[4]?.trim();
      const g = MALE_TITLES.includes(m[1]!) ? 'm' : FEMALE_TITLES.includes(m[1]!) ? 'f' : undefined;
      if (g) for (const w of [a, b?.split(/\s+/).pop()]) if (w) reg.hintGender(w, g);
      if (b) {
        if (lex.firstGender(a) && !lex.isWord(b.split(/\s+/).pop()!)) reg.addName(a, b, 'honorific', SOURCE_CONFIDENCE.honorific, ctxAt(m.index));
        else if (!lex.isWord(a) || lex.isSurname(a)) reg.addName(undefined, a, 'honorific', SOURCE_CONFIDENCE.honorific, ctxAt(m.index));
      } else if (!lex.isWord(a) || lex.isSurname(a)) reg.addName(undefined, a, 'honorific', SOURCE_CONFIDENCE.honorific, ctxAt(m.index));
    }
    if (SALUTATION_HINT.test(text)) for (const m of text.matchAll(SALUTATION_RE)) {
      const a = m[1]!;
      const b = m[2];
      if (lex.isHonorific(a) || SALUTATION_STOP.has(a.toLowerCase())) continue;
      const at = m.index + m[0].indexOf(a);
      const greet = /Liebe[rs]?/u.exec(m[0])?.[0];
      if (greet === 'Lieber' || greet === 'Liebe') reg.hintGender(a, greet === 'Lieber' ? 'm' : 'f');
      if (b && (!lex.isWord(b) || lex.isSurname(b))) reg.addName(a, b, 'salutation', SOURCE_CONFIDENCE.salutation, ctxAt(at));
      else if (lex.firstGender(a) || !lex.isWord(a)) {
        if (lex.isSurname(a) && !lex.firstGender(a)) reg.addName(undefined, a, 'salutation', SOURCE_CONFIDENCE.salutation, ctxAt(at));
        else reg.addName(a, undefined, 'salutation', SOURCE_CONFIDENCE.salutation, ctxAt(at));
      }
    }
    if (CLOSING_HINT.test(text)) for (const m of text.matchAll(CLOSING_RE)) {
      const line = m[1]!.trim().replace(/[,.]$/, '');
      const words = line.split(/\s+/);
      if (words.length > 5 || !words.every((w) => isCapitalized(w) || PARTICLES.has(w.toLowerCase()) || /^(dr|prof)\.?$/i.test(w))) continue;
      const p = parsePersonName(line, lex);
      if (!p) continue;
      if (words.length === 1 && (lex.isWord(line) || lex.isCity(line)) && !lex.isLexiconName(line)) continue;
      // a team signs too: "Projektteam Logistik", "Service Desk Nord", "Release Management"
      if (words.some((w) => TEAM_WORD.test(w)) || words.every((w) => lex.isOrdinary(w) && !lex.firstGender(w))) continue;
      reg.addName(p.first, p.last, 'signature', SOURCE_CONFIDENCE.signature, ctxAt(m.index + m[0].indexOf(m[1]!)));
    }
    // one pass, two rules; the second rule's names are added after the first's, as two passes would
    const unknownFirst: RegExpExecArray[] = [];
    for (const m of text.matchAll(NAME_SHAPE_RE)) {
      const a = m[1]!;
      const b = m[3]!;
      if (!lex.firstGender(a)) {
        unknownFirst.push(m);
        continue;
      }
      if (lex.isNeverMask(b) || lex.isCity(b) || lex.isIndustryWord(b)) continue;
      if (lex.isOrdinary(b) && !lex.isSurname(b)) continue;
      if (lex.legalFormRe.test(b)) {
        lex.legalFormRe.lastIndex = 0;
        continue;
      }
      lex.legalFormRe.lastIndex = 0;
      const particles = m[2]?.trim();
      reg.addName(a, particles ? `${particles} ${b}` : b, 'name-shape', SOURCE_CONFIDENCE['name-shape'], ctxAt(m.index));
    }
    // an unknown capitalised word before a known surname: Thibaud Szczepański, Edwin Mahr
    for (const m of unknownFirst) {
      const a = m[1]!;
      const b = m[3]!;
      if (!lex.isSurname(b) || lex.isWord(b) || lex.isWord(a) || lex.isOrdinary(a)) continue;
      if (lex.isCity(a) || lex.isNeverMask(a) || lex.isIndustryWord(a) || lex.isHonorific(a) || isAllCaps(a)) continue;
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 30);
      if (/^\s*(GmbH|AG|SE|KG|mbH|Ltd|Inc|LLC|& Co)/.test(after)) continue;
      const particles = m[2]?.trim();
      reg.addName(a, particles ? `${particles} ${b}` : b, 'name-shape', 0.75, ctxAt(m.index));
    }
    if (text.includes(',')) for (const m of text.matchAll(LASTFIRST_RE)) {
      const last = m[1]!;
      const first = m[2]!;
      if (inList(text, m.index, m.index + m[0].length)) continue;
      if (lex.firstGender(first) && (lex.isSurname(last) || !lex.isOrdinary(last)) && !lex.isCity(last)) {
        reg.addName(first, last, 'name-shape', SOURCE_CONFIDENCE['name-shape'], ctxAt(m.index));
      }
    }
    if (text.includes('@')) for (const m of text.matchAll(MENTION_RE)) {
      const u = m[1]!;
      const p = /[._]/.test(u) ? parseUsername(u, lex) : lex.firstGender(u) ? { first: u } : lex.isSurname(u) ? { last: u } : undefined;
      if (p) reg.addName(p.first, p.last, 'mention', SOURCE_CONFIDENCE.mention, ctxAt(m.index));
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
        if (p) reg.addName(p.first, p.last, 'mention', SOURCE_CONFIDENCE.mention, ctxAt(m.index));
        else reg.addLiteral('id', v, ctxAt(m.index).path);
      }
    }
    this.legalForms(text, ctxAt);
    // every street pattern ends in a house number
    if (!/\d/.test(text)) return;
    for (const m of text.matchAll(STREET2_RE)) {
      reg.addLiteral('address', m[0], ctxAt(m.index).path, m[1]!);
    }
    for (const m of text.matchAll(STREET3_RE)) {
      reg.addLiteral('address', `${m[1]} ${m[2]}`, ctxAt(m.index).path, m[1]!);
    }
    for (const m of text.matchAll(STREET_RE)) {
      const street = m[1]!;
      // "In den Jahren 1990", "Am Montag 3": a preposition (the only street with a space) before an ordinary word is no street
      if (/\s/.test(street) && lex.isOrdinary(street.split(/\s+/).pop()!)) continue;
      reg.addLiteral('address', m[0], ctxAt(m.index).path, street);
    }
  }

  private legalForms(text: string, ctxAt: (at: number) => Context) {
    const lex = this.lex;
    if (!lex.legalFormHint.test(text)) return;
    for (const m of text.matchAll(lex.legalFormRe)) {
      let before = text.slice(Math.max(0, m.index - 100), m.index);
      // a company name never crosses a line, a cell or a separator
      const cut = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\t'), before.lastIndexOf('|'), before.lastIndexOf('•'));
      if (cut >= 0) before = before.slice(cut + 1);
      const tokens = before.split(/[  ]+/);
      if (tokens[tokens.length - 1] === '') tokens.pop();
      const name: string[] = [];
      while (tokens.length) {
        const t = tokens.pop()!;
        const bare = t.replace(/^[("„“'‚]+/, '');
        // a word that starts with four digits is a date or a number (202404-Dienstvertrag, 2024), not the name
        if (!bare || !/^[\p{Lu}\p{N}&]/u.test(bare) || /[,;:.!?)]$/.test(bare) || /^\d{4}/.test(bare)) {
          if (bare === '&' || bare === '+') {
            name.unshift(bare);
            continue;
          }
          break;
        }
        const ordinary = lex.isOrdinary(bare) && !lex.isIndustryWord(bare) && !lex.isLexiconName(bare);
        if (ordinary && name.some((n) => !lex.isIndustryWord(n))) break;
        name.unshift(bare);
        if (bare !== t) break; // opening bracket or quote starts the name
        if (name.length >= 5) break;
      }
      while (name.length && /^[&+]$/.test(name[0]!)) name.shift();
      if (!name.length) continue;
      const distinctive = name.filter((n) => !lex.isIndustryWord(n) && !/^[&+]$/.test(n));
      if (!distinctive.length) continue;
      const full = `${name.join(' ')} ${m[0]}`;
      this.reg.addOrg(full, distinctive, m[0], 'legal-form', SOURCE_CONFIDENCE['legal-form'], ctxAt(m.index));
    }
  }

  private collectCandidates(text: string, ctxAt: (at: number) => Context, path: string) {
    const lex = this.lex;
    const months = monthsInDates(text);
    if (path !== this.inFilePath) {
      this.inFilePath = path;
      this.inFile.clear();
    }
    for (const m of text.matchAll(TOKEN_RE)) {
      let t = m[1]!.replace(/['’]s$/, ''); // Papadakis's → Papadakis
      if (t.length < 3 || months.has(m.index)) continue;
      if (isAllCaps(t)) {
        if (!lex.isLexiconName(t)) continue;
        t = t.charAt(0) + t.slice(1).toLowerCase();
      }
      const lexicon = lex.isLexiconName(t);
      if (!lexicon && lex.isOrdinary(t)) continue;
      if (lex.isNeverMask(t) || lex.isCity(t) || lex.isIndustryWord(t) || lex.isHonorific(t)) continue;
      // part of a hyphenated place or term: Limbach-Oberfrohna, Bad-Homburg-Projekt
      if ((text[m.index - 1] === '-' || text[m.index + m[0].length] === '-') && inProtectedCompound(text, m.index, m[0].length, lex)) continue;
      const key = nameKey(t);
      let c = this.candidates.get(key);
      if (!c) {
        c = { key, text: t, mentions: 0, files: new Set(), fileCount: 0, contexts: [], lexicon };
        this.candidates.set(key, c);
      }
      c.mentions++;
      // a word in every file of a large folder must not keep every path
      if (!this.inFile.has(key)) {
        this.inFile.add(key);
        c.fileCount++;
        if (c.files.size < MAX_CANDIDATE_FILES) c.files.add(path);
      }
      if (c.contexts.length < 8 && !c.contexts.some((x) => x.path === path && c!.contexts.length >= 3)) c.contexts.push(ctxAt(m.index));
    }
  }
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

/**
 * A copy that does not share memory with the string it was cut from: V8 keeps the whole parent alive
 * behind a slice, so a few kept contexts would otherwise hold every scanned file.
 */
function own(s: string): string {
  return (' ' + s).slice(1);
}
