// The register: what was found, how sure we are, and what the user decided.
// Names are kept as tokens (first names, surnames) plus observed pairs, not as resolved people:
// two global maps (first → first, surname → surname) make replacement consistent without merging people.

import type { Lexicon } from './lexicon.ts';
import { isParticle } from './detect/names.ts';
import { nameKey, own } from './text/normalize.ts';
import type { MaskGroup, SegmentKind } from './types.ts';

export type Decision = 'mask' | 'keep' | 'ask';
/**
 * The files an entry occurs in: how many, and the paths of the first 64. A name in every file of a
 * 20 GB folder must not keep every path. Files are scanned one after the other, so a repeat of the
 * last path is the same file.
 */
export class FileTally {
  private readonly paths = new Set<string>();
  private last?: string;
  size = 0;
  add(path: string): void {
    if (path === this.last) return;
    this.last = path;
    if (this.paths.has(path)) return;
    this.size++;
    if (this.paths.size < 64) this.paths.add(path);
  }
  [Symbol.iterator](): IterableIterator<string> {
    return this.paths.values();
  }
}

export type Source =
  | 'field' // a cell under a person column, a JSON user field
  | 'header' // mail From/To/Cc
  | 'metadata'
  | 'author'
  | 'salutation'
  | 'honorific'
  | 'signature'
  | 'name-shape' // known first name followed by a capitalised word
  | 'email'
  | 'mention'
  | 'legal-form'
  | 'org-field'
  | 'domain'
  | 'pattern'
  | 'model'
  | 'custom'
  | 'candidate';

/** How strongly each source alone proves a name. */
export const SOURCE_CONFIDENCE: Record<Source, number> = {
  field: 0.95, header: 0.97, metadata: 0.9, author: 0.95, salutation: 0.9, honorific: 0.92, signature: 0.85,
  'name-shape': 0.8, email: 0.85, mention: 0.85, 'legal-form': 0.95, 'org-field': 0.9, domain: 0.9, pattern: 0.99,
  model: 0, custom: 1, candidate: 0,
};

export interface Context {
  text: string;
  /** Offset of the token in text. */
  at: number;
  path: string;
  kind: SegmentKind;
}

export interface NameToken {
  key: string;
  text: string;
  role: 'first' | 'last';
  /** First names: gender for the substitute. */
  gender?: 'm' | 'f' | 'u';
  /** Also an ordinary word (Mark, Koch): replaced only where it reads as a name. */
  ambiguous: boolean;
  confidence: number;
  modelScore?: number;
  sources: Set<Source>;
  mentions: number;
  files: FileTally;
  contexts: Context[];
  decision: Decision;
  /** Set when the user answered a question about it. */
  answered?: boolean;
  /** Every spelling seen: Gülsoy from a header, guelsoy from an address. */
  variants: Set<string>;
}

export interface OrgEntry {
  key: string;
  name: string;
  /** Words that identify the company and get replaced (Helix in Helix Logistik GmbH). */
  distinctive: string[];
  legalForm?: string;
  domains: Set<string>;
  confidence: number;
  sources: Set<Source>;
  mentions: number;
  files: FileTally;
  contexts: Context[];
  decision: Decision;
  answered?: boolean;
}

export type LiteralType = 'email' | 'phone' | 'iban' | 'id' | 'secret' | 'date' | 'address' | 'custom';

/** Literals the masker replaces by a placeholder wherever they occur, and the group that switches them on. */
export const PLACEHOLDER_GROUP: Partial<Record<LiteralType, MaskGroup>> = { phone: 'person', date: 'person', iban: 'ids', id: 'ids', secret: 'ids' };

/** Long enough to replace wherever it occurs: 4 letters or digits, and 6 digits for a bare number.
 * Shorter values are replaced only in their own cell (a staff number 4711 under "Personalnummer"). */
export function replaceEverywhere(text: string): boolean {
  const alnum = text.replace(/[^\p{L}\p{N}]/gu, '');
  if (alnum.length < 4) return false;
  return /\p{L}/u.test(alnum) || alnum.length >= 6;
}

export interface LiteralEntry {
  key: string;
  type: LiteralType;
  text: string;
  /** Address parts: the street name gets a substitute, the number is kept as it was found. */
  street?: string;
  mentions: number;
  files: FileTally;
  decision: Decision;
}

export interface PairEntry {
  first: string;
  last: string;
  /** The surname as written, with particles and hyphens: van Loon, Middendorf-Hüls. */
  lastFull: string;
  mentions: number;
}

const MAX_CONTEXTS = 8;

export class Register {
  readonly lex: Lexicon;
  readonly first = new Map<string, NameToken>();
  readonly last = new Map<string, NameToken>();
  readonly orgs = new Map<string, OrgEntry>();
  readonly literals = new Map<string, LiteralEntry>();
  readonly pairs = new Map<string, PairEntry>();
  /** Surnames with particles or hyphens, as written: van den Berg, Braun-Falck. */
  readonly phrases = new Map<string, string>();
  /** Initials seen where a person belongs (a Kürzel column, an owner cell): AK, YK. */
  readonly initials = new Set<string>();
  /** Herr, Mr, Lieber (+1) and Frau, Ms, Liebe (−1) seen right before a name, by name key: the stand-in's gender. */
  readonly genderHints = new Map<string, number>();

  hintGender(name: string, g: 'm' | 'f') {
    const k = nameKey(name.trim());
    if (k) this.genderHints.set(k, (this.genderHints.get(k) ?? 0) + (g === 'm' ? 1 : -1));
  }
  /** Words the user told us never to mask. */
  readonly kept = new Set<string>();

  constructor(lex: Lexicon) {
    this.lex = lex;
  }

  addName(first: string | undefined, last: string | undefined, source: Source, confidence: number, ctx?: Context) {
    // "Anna Papadakis's team": the surname is Papadakis
    if (last) last = last.trim().replace(/['’]s$/, '');
    else if (first) first = first.trim().replace(/['’]s$/, '');
    const paired = !!(first && last);
    const f = first ? this.addToken(first, 'first', source, confidence, ctx, paired) : undefined;
    // multi-part surnames ("van der Berg", "Müller-Lüdenscheidt") are kept whole and per part
    let l: NameToken | undefined;
    if (last) {
      // particles are dropped, but never the last word ("Priya Das", "Linh Le")
      const words = last.trim().split(/\s+/);
      const bare = words.filter((t, i) => i === words.length - 1 || !isParticle(t)).join(' ');
      const parts = bare.split(/[\s-]+/).filter((p) => p.length > 1);
      for (const part of parts) l = this.addToken(part, 'last', source, confidence, ctx, paired) ?? l;
      // the whole surname as written, so "van den Berg" is replaced even though "den Berg" reads as a word
      const whole = last.trim().replace(/\s+/g, ' ');
      // Al-Masri, El-Idrissi: the particle is glued on; the phrase keeps "Herr Al-Masri" whole
      if (l && (whole.includes(' ') || whole.includes('-'))) {
        if (parts.filter((p) => !isParticle(p)).every((p) => this.last.has(nameKey(p)))) this.phrases.set(nameKey(whole), own(whole));
      }
    }
    if (f && l) {
      const key = `${f.key}|${l.key}`;
      const p = this.pairs.get(key);
      if (p) p.mentions++;
      else this.pairs.set(key, { first: f.text, last: l.text, lastFull: (last ?? l.text).trim().replace(/\s+/g, ' '), mentions: 1 });
    }
  }

  addToken(text: string, role: 'first' | 'last', source: Source, confidence: number, ctx?: Context, paired = false): NameToken | undefined {
    // an English possessive is the name itself: Papadakis's → Papadakis
    const t = text.trim().replace(/[.,;:]+$/, '').replace(/['’]s$/, '');
    if (t.length < 2 || /\d/.test(t)) return undefined;
    // AW, WR, PMO: initials and abbreviations, never a name of their own
    if (t.length <= 3 && /^\p{Lu}+$/u.test(t)) return undefined;
    // Base64 and IDs (MjNjZDhkM) are not names: a name has at most one capital inside (McDonald), unless all capitals
    if (/\p{Ll}/u.test(t) && !/[-\s]/.test(t) && (t.slice(1).match(/\p{Lu}/gu)?.length ?? 0) > 1) return undefined;
    // ProtokollGlasmeier, from a glued file name: the name is the part after the word
    const glued = /^(\p{Lu}\p{Ll}{3,})(\p{Lu}\p{Ll}+)$/u.exec(t);
    if (glued && this.lex.isOrdinary(glued[1]!) && !this.lex.isLexiconName(t)) return this.addToken(glued[2]!, role, source, confidence, ctx, paired);
    const key = nameKey(t);
    if (this.kept.has(key) || this.lex.isNeverMask(t) || this.lex.isHonorific(t) || this.lex.isLegalForm(t)) return undefined;
    // von, de, van are parts of a surname, never a name of their own (a first name like "Al" stays possible)
    if (isParticle(t) && !(role === 'first' && /^\p{Lu}/u.test(t) && this.lex.firstGender(t))) return undefined;
    // a city name is a surname only with strong evidence: Herr Eschenbach, Rami von Eschenbach
    // a city is a first name only when the first-name list has it (Florence, Austin)
    if (role === 'first' && this.lex.isCity(t) && !this.lex.firstGender(t)) return undefined;
    // the model alone only when it is sure and no preposition makes the word a place: "Stein kümmert sich",
    // not "Workshop in Krefeld"
    const place = !ctx || /(?:^|[\s(])(?:in|im|nach|aus|bei|von|ab|bis|zu|zum|zur|über|via|werk|standort|raum|region|near|from|to|at)\s+$/iu.test(ctx.text.slice(Math.max(0, ctx.at - 12), ctx.at));
    if (this.lex.isCity(t) && !(paired ? confidence >= 0.8 : source === 'model' ? confidence >= 0.98 && !place : confidence >= 0.9)) return undefined;
    const map = role === 'first' ? this.first : this.last;
    let tok = map.get(key);
    if (!tok) {
      tok = {
        key,
        // copies: what is kept for the whole job must not keep the file it was cut from (own)
        text: own(t),
        role,
        gender: role === 'first' ? (this.lex.firstGender(t) ?? 'u') : undefined,
        ambiguous: this.lex.isWord(t),
        confidence: 0,
        sources: new Set(),
        mentions: 0,
        files: new FileTally(),
        contexts: [],
        decision: 'mask',
        variants: new Set(),
      };
      map.set(key, tok);
    }
    if (!tok.variants.has(t)) tok.variants.add(own(t));
    // show the richest spelling: Gülsoy rather than guelsoy, Müller rather than MÜLLER
    if (richer(t, tok.text)) tok.text = own(t);
    tok.confidence = Math.max(tok.confidence, confidence);
    tok.sources.add(source);
    tok.mentions++;
    if (ctx) {
      tok.files.add(ctx.path);
      addContext(tok.contexts, ctx);
    }
    return tok;
  }

  addOrg(name: string, distinctive: string[], legalForm: string | undefined, source: Source, confidence: number, ctx?: Context, domain?: string): OrgEntry | undefined {
    const clean = name.trim();
    // "00 AD" from a revision id, "2010" from a date: a company word has letters
    // "Instandhaltung/": a word, without the punctuation around it
    distinctive = distinctive.map((d) => d.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter((d) => (d.match(/\p{L}/gu)?.length ?? 0) >= 2);
    if (!clean || !distinctive.length) return undefined;
    if (this.lex.isNeverMask(clean) || distinctive.every((d) => this.lex.isNeverMask(d))) return undefined;
    // one company per distinctive core ("Helix Logistik GmbH" and "Helix Logistik" are the same)
    const key = nameKey(distinctive.join(' '));
    if (this.kept.has(key)) return undefined;
    let o = this.orgs.get(key);
    if (!o) {
      o = { key: own(key), name: own(clean), distinctive: distinctive.map(own), legalForm: legalForm && own(legalForm), domains: new Set(), confidence: 0, sources: new Set(), mentions: 0, files: new FileTally(), contexts: [], decision: 'mask' };
      this.orgs.set(o.key, o);
    } else if (legalForm && !o.legalForm) {
      o.name = own(clean);
      o.legalForm = own(legalForm);
    }
    if (domain && !o.domains.has(domain.toLowerCase())) o.domains.add(own(domain.toLowerCase()));
    o.confidence = Math.max(o.confidence, confidence);
    o.sources.add(source);
    o.mentions++;
    if (ctx) {
      o.files.add(ctx.path);
      addContext(o.contexts, ctx);
    }
    return o;
  }

  addLiteral(type: LiteralType, text: string, path: string, street?: string): LiteralEntry {
    const key = `${type}:${type === 'phone' || type === 'iban' ? text.replace(/\D/g, '') : nameKey(text)}`;
    let e = this.literals.get(key);
    if (!e) {
      e = { key: own(key), type, text: own(text), street: street && own(street), mentions: 0, files: new FileTally(), decision: 'mask' };
      this.literals.set(e.key, e);
    }
    e.mentions++;
    e.files.add(path);
    return e;
  }

  /** Phones, IDs, IBANs, secrets and dates that the masker replaces wherever they occur. */
  maskedLiterals(groups: Record<MaskGroup, boolean>): LiteralEntry[] {
    return [...this.literals.values()].filter((l) => {
      const g = PLACEHOLDER_GROUP[l.type];
      return !!g && groups[g] && l.decision !== 'keep' && replaceEverywhere(l.text);
    });
  }

  /** Tokens and orgs to mask. Ask means mask unless the user says otherwise. */
  activeTokens(role: 'first' | 'last'): NameToken[] {
    return [...(role === 'first' ? this.first : this.last).values()].filter((t) => t.decision !== 'keep');
  }

  activeOrgs(): OrgEntry[] {
    return [...this.orgs.values()].filter((o) => o.decision !== 'keep');
  }

  /** Approximate number of people: observed pairs plus surnames never seen in a pair. */
  peopleCount(): number {
    // every part of a pair's surname: Okonkwo-Brandtner is one person, not three
    const inPairs = new Set([...this.pairs.values()].flatMap((p) => `${p.last} ${p.lastFull}`.split(/[\s-]+/).map(nameKey)));
    let n = this.pairs.size;
    for (const t of this.activeTokens('last')) if (!inPairs.has(t.key)) n++;
    return n;
  }

  /** A name a rule on running text proposed and the model read as no name: it goes, with the pairs it was in. */
  dropToken(role: 'first' | 'last', key: string) {
    if (!(role === 'first' ? this.first : this.last).delete(key)) return;
    for (const [k, p] of this.pairs) if (nameKey(role === 'first' ? p.first : p.last) === key) this.pairs.delete(k);
    for (const [k, whole] of this.phrases) if (whole.split(/[\s-]+/).some((w) => nameKey(w) === key)) this.phrases.delete(k);
  }

  /** A company found by its legal form, cut down to the words the model saw as the company ("Kunde Brandt Logistik GmbH"). */
  narrowOrg(o: OrgEntry, keep: string[]) {
    this.orgs.delete(o.key);
    const dropped = o.distinctive.filter((d) => !keep.includes(d));
    let name = o.name;
    for (const d of dropped) name = name.replace(new RegExp(`(?:^|\\s)${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`), '').trim();
    const n = this.addOrg(name, keep, o.legalForm, [...o.sources][0] ?? 'legal-form', o.confidence);
    if (!n) return;
    for (const s of o.sources) n.sources.add(s);
    n.mentions += o.mentions - 1;
    for (const f of o.files) n.files.add(f);
    for (const c of o.contexts) addContext(n.contexts, c);
    for (const d of o.domains) n.domains.add(d);
  }

  keepWord(text: string) {
    const key = nameKey(text);
    this.kept.add(key);
    for (const m of [this.first, this.last]) {
      const t = m.get(key);
      if (t) t.decision = 'keep';
    }
    const o = this.orgs.get(key);
    if (o) o.decision = 'keep';
  }

  /**
   * Everything writing reads, as plain data that survives postMessage. Map and Set order is kept: the
   * masker hands out substitutes in that order (pairs by mentions, then insertion; streets, initials).
   * File tallies and contexts are left out: they feed the review screen, never a written file.
   */
  snapshot(): RegisterSnapshot {
    const token = ({ files: _f, contexts: _c, ...t }: NameToken): TokenData => ({ ...t, sources: new Set(t.sources), variants: new Set(t.variants) });
    const org = ({ files: _f, contexts: _c, ...o }: OrgEntry): OrgData => ({ ...o, distinctive: [...o.distinctive], domains: new Set(o.domains), sources: new Set(o.sources) });
    const lit = ({ files: _f, ...l }: LiteralEntry): LiteralData => ({ ...l });
    const map = <A, B>(m: Map<string, A>, f: (a: A) => B) => new Map([...m].map(([k, v]) => [k, f(v)] as const));
    return {
      first: map(this.first, token),
      last: map(this.last, token),
      orgs: map(this.orgs, org),
      literals: map(this.literals, lit),
      pairs: map(this.pairs, (p) => ({ ...p })),
      phrases: new Map(this.phrases),
      initials: new Set(this.initials),
      genderHints: new Map(this.genderHints),
      kept: new Set(this.kept),
    };
  }

  /** A register for writing only, rebuilt from snapshot() in another worker. */
  static fromSnapshot(lex: Lexicon, s: RegisterSnapshot): Register {
    const r = new Register(lex);
    const map = <A, B>(to: Map<string, B>, from: Map<string, A>, f: (a: A) => B) => {
      for (const [k, v] of from) to.set(k, f(v));
    };
    map(r.first, s.first, (t) => ({ ...t, sources: new Set(t.sources), variants: new Set(t.variants), files: new FileTally(), contexts: [] }));
    map(r.last, s.last, (t) => ({ ...t, sources: new Set(t.sources), variants: new Set(t.variants), files: new FileTally(), contexts: [] }));
    map(r.orgs, s.orgs, (o) => ({ ...o, distinctive: [...o.distinctive], domains: new Set(o.domains), sources: new Set(o.sources), files: new FileTally(), contexts: [] }));
    map(r.literals, s.literals, (l) => ({ ...l, files: new FileTally() }));
    map(r.pairs, s.pairs, (p) => ({ ...p }));
    for (const [k, v] of s.phrases) r.phrases.set(k, v);
    for (const i of s.initials) r.initials.add(i);
    for (const [k, v] of s.genderHints) r.genderHints.set(k, v);
    for (const k of s.kept) r.kept.add(k);
    return r;
  }
}

type TokenData = Omit<NameToken, 'files' | 'contexts'>;
type OrgData = Omit<OrgEntry, 'files' | 'contexts'>;
type LiteralData = Omit<LiteralEntry, 'files'>;

/** Register.snapshot(): structured-cloneable, insertion order kept. */
export interface RegisterSnapshot {
  first: Map<string, TokenData>;
  last: Map<string, TokenData>;
  orgs: Map<string, OrgData>;
  literals: Map<string, LiteralData>;
  pairs: Map<string, PairEntry>;
  phrases: Map<string, string>;
  initials: Set<string>;
  genderHints: Map<string, number>;
  kept: Set<string>;
}


function richer(a: string, b: string): boolean {
  const score = (s: string) => (/[^\x00-\x7F]/.test(s) ? 2 : 0) + (/^\p{Lu}\p{Ll}/u.test(s) ? 1 : 0);
  return score(a) > score(b);
}

function addContext(list: Context[], ctx: Context) {
  if (list.length >= MAX_CONTEXTS) {
    // prefer diversity: replace a context from an already represented file
    if (list.some((c) => c.path === ctx.path)) return;
    const seen = new Set<string>();
    const dup = list.findIndex((c) => (seen.has(c.path) ? true : (seen.add(c.path), false)));
    if (dup < 0) return;
    list.splice(dup, 1);
  }
  if (list.some((c) => c.text === ctx.text)) return;
  list.push(ctx);
}
