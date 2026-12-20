// The register: what was found, how sure we are, and what the user decided.
// Names are kept as tokens (first names, surnames) plus observed pairs, not as resolved people:
// two global maps (first → first, surname → surname) make replacement consistent without merging people.

import type { Lexicon } from './lexicon.ts';
import { isParticle } from './detect/names.ts';
import { nameKey, own } from './text/normalize.ts';
import type { MaskGroup, SegmentKind } from './types.ts';

export type Decision = 'mask' | 'keep';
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
  | 'field' // explicit first or last name field
  | 'model' // the model marked it, with its score
  | 'email' // an address's local part: anna.berg@
  | 'mention' // @anna.berg, [~anna.berg], a user ID
  | 'domain' // a company's web or mail domain
  | 'custom'; // typed or added by the user

/** How strongly each source alone proves a name; the model brings its own score. */
export const SOURCE_CONFIDENCE: Record<Source, number> = { model: 0, field: 1, email: 0.85, mention: 0.85, domain: 0.9, custom: 1 };

export interface Context {
  /** Identical cells coalesced by the scanner count as separate mentions. */
  repeats?: number;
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
  /** Also an ordinary word (Mark, Koch): replaced only where the model marked it as a name. */
  ambiguous: boolean;
  /**
   * Only ever seen where the model marked it, in a shape no rule reads as a name of its own (KIM in "Anna KIM", the
   * words of "Karl Theodor von und zu Guttenberg"): replaced only where the model marked it, like an ambiguous word.
   */
  local: boolean;
  /** Observed with the other half of a full name or in a directory column. */
  confirmed?: boolean;
  confidence: number;
  sources: Set<Source>;
  mentions: number;
  files: FileTally;
  contexts: Context[];
  decision: Decision;
  /** Set when the user decided it in the review. */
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

export type LiteralType = 'link' | 'email' | 'phone' | 'iban' | 'id' | 'secret' | 'date' | 'address' | 'custom';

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
  files: FileTally;
  /** The user's call on this person in the review. It changes no token another person shares (a surname). */
  decision: Decision;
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
  /** Herr, Mr (+1) and Frau, Ms (−1) seen right before a name, by name key: the stand-in's gender. */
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
    // A compound noun the model alone read as a name (Stammdatenpflege) is likelier its mistake than a surname:
    // replaced only where it marked it (local), until a full name, a field or an address shows it (Jürgen Weißhaupt).
    const guess = (w: string) => source === 'model' && !(first && last) && !this.lex.isLexiconName(w) && this.lex.isCompound(w);
    const f = first ? this.addToken(first, 'first', source, confidence, ctx, guess(first)) : undefined;
    // multi-part surnames ("van der Berg", "Müller-Lüdenscheidt") are kept whole and per part
    let l: NameToken | undefined;
    if (last) {
      // particles are dropped, but never the last word ("Priya Das", "Linh Le")
      const parts = last.trim().split(/[\s-]+/).filter((p, i, all) => p.length > 1 && (i === all.length - 1 || !isParticle(p)));
      for (const part of parts) l = this.addToken(part, 'last', source, confidence, ctx, guess(part)) ?? l;
      // the whole surname as written, so "van den Berg" is replaced even though "den Berg" reads as a word
      const whole = last.trim().replace(/\s+/g, ' ');
      // Al-Masri, El-Idrissi: the particle is glued on; the phrase keeps "Herr Al-Masri" whole
      if (l && (whole.includes(' ') || whole.includes('-'))) {
        if (parts.every((p) => this.last.has(nameKey(p)))) this.phrases.set(nameKey(whole), own(whole));
      }
    }
    if (f && l) this.pair(f, l, last ?? l.text, ctx);
  }

  /** A first name and a surname seen as one person: in a full name, or in the first-name and surname cells of one row. */
  pair(f: NameToken, l: NameToken, last = l.text, ctx?: Context) {
    f.confirmed = l.confirmed = true;
    const key = `${f.key}|${l.key}`;
    const lastFull = last.trim().replace(/\s+/g, ' ');
    let p = this.pairs.get(key);
    // a person on the user's never-mask list ("Max Müller") is kept, as if kept in the review
    if (!p) this.pairs.set(key, (p = { first: f.text, last: l.text, lastFull, mentions: 0, files: new FileTally(), decision: this.kept.has(nameKey(`${f.text} ${lastFull}`)) ? 'keep' : 'mask' }));
    p.mentions += ctx?.repeats ?? 1;
    if (ctx) p.files.add(ctx.path);
  }

  /** local: the model marked it, as part of a name no rule splits; replaced only where the model marked it. */
  addToken(text: string, role: 'first' | 'last', source: Source, confidence: number, ctx?: Context, local = false): NameToken | undefined {
    // an English possessive is the name itself: Papadakis's → Papadakis
    const t = text.trim().replace(/[.,;:]+$/, '').replace(/['’]s$/, '');
    if (t.length < 2 || /\d/.test(t)) return undefined;
    // AW, WR, KIM: initials and abbreviations; MjNjZDhkM: Base64 and IDs (a name has at most one capital inside,
    // McDonald, unless all capitals). No name of their own: only where the model marked them as one
    if ((t.length <= 3 && /^\p{Lu}+$/u.test(t)) || (/\p{Ll}/u.test(t) && !/[-\s]/.test(t) && (t.slice(1).match(/\p{Lu}/gu)?.length ?? 0) > 1)) {
      if (source !== 'model' && source !== 'field') return undefined;
      local = true;
    }
    // ProtokollGlasmeier, from a glued file name: the name is the part after the word
    const glued = this.lex.gluedSuffix(t);
    if (glued) return this.addToken(glued, role, source, confidence, ctx, local);
    const key = nameKey(t);
    if (this.kept.has(key) || this.lex.isNeverMask(t) || this.lex.isHonorific(t) || this.lex.isLegalForm(t)) return undefined;
    // A surname like Le or Das is a name only where the model or an explicit field says so.
    if (isParticle(t) && !(role === 'first' && /^\p{Lu}/u.test(t) && this.lex.firstGender(t))) {
      if (role !== 'last' || (source !== 'model' && source !== 'field')) return undefined;
      local = true;
    }
    const map = role === 'first' ? this.first : this.last;
    let tok = map.get(key);
    if (!tok) {
      tok = {
        key,
        // copies: what is kept for the whole job must not keep the file it was cut from (own)
        text: own(t),
        role,
        gender: role === 'first' ? (this.lex.firstGender(t) ?? 'u') : undefined,
        // also a word or a place (Koch, Wild, Essen): replaced only where the model marked it; a name that means
        // nothing else (Okonkwo, Beerbaum) wherever it stands. No guessing at compounds: Beer+baum is a surname.
        ambiguous: this.lex.isWord(t) || this.lex.isCity(t) || this.lex.isMonth(t),
        local,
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
    tok.local &&= local;
    if (source === 'field') tok.confirmed = true;
    if (!tok.variants.has(t)) tok.variants.add(own(t));
    // show the richest spelling: Gülsoy rather than guelsoy, Müller rather than MÜLLER
    if (richer(t, tok.text)) tok.text = own(t);
    tok.confidence = Math.max(tok.confidence, confidence);
    tok.sources.add(source);
    tok.mentions += ctx?.repeats ?? 1;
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
    // "Nordic Solutions GmbH" on the never-mask list keeps Nordic Solutions GmbH, and Nordic Solutions
    if (this.kept.has(key) || this.kept.has(nameKey(clean))) return undefined;
    let o = this.orgs.get(key);
    if (!o) {
      o = { key: own(key), name: own(clean), distinctive: distinctive.map(own), legalForm: legalForm && own(legalForm), domains: new Set(), confidence: 0, sources: new Set(), mentions: 0, files: new FileTally(), contexts: [], decision: 'mask' };
      this.orgs.set(o.key, o);
    } else {
      if (legalForm && !o.legalForm) {
        o.name = own(clean);
        o.legalForm = own(legalForm);
      }
      // Prärie as the text writes it over Praerie from the domain: the masker looks for the words as written
      const had = o.distinctive;
      if (distinctive.length === had.length && distinctive.some((d, i) => richer(d, had[i]!))) o.distinctive = distinctive.map(own);
    }
    if (domain && !o.domains.has(domain.toLowerCase())) o.domains.add(own(domain.toLowerCase()));
    o.confidence = Math.max(o.confidence, confidence);
    o.sources.add(source);
    o.mentions += ctx?.repeats ?? 1;
    if (ctx) {
      o.files.add(ctx.path);
      addContext(o.contexts, ctx);
    }
    return o;
  }

  addLiteral(type: LiteralType, text: string, path: string, street?: string): LiteralEntry {
    const key = `${type}:${type === 'email' ? text.toLowerCase() : type === 'phone' || type === 'iban' ? text.replace(/\s/g, '') : nameKey(text)}`;
    let e = this.literals.get(key);
    if (!e) {
      e = { key: own(key), type, text: own(text), street: street && own(street), mentions: 0, files: new FileTally(), decision: 'mask' };
      this.literals.set(e.key, e);
    }
    e.mentions++;
    e.files.add(path);
    return e;
  }

  /** Phones, IDs, IBANs, secrets and dates that the masker replaces wherever they occur. A word anyone writes
   * ("Login: offen", "Passwort: KeePass") is replaced in its own cell at most, never everywhere. */
  maskedLiterals(groups: Record<MaskGroup, boolean>): LiteralEntry[] {
    return [...this.literals.values()].filter((l) => {
      const g = PLACEHOLDER_GROUP[l.type];
      return !!g && groups[g] && l.decision !== 'keep' && replaceEverywhere(l.text) && !this.lex.isPlainText(l.text);
    });
  }

  /** Tokens to mask: not kept by the user, and not only part of people the user kept (Anna of a kept Anna Schmidt). */
  activeTokens(role: 'first' | 'last'): NameToken[] {
    const kept = new Set<string>();
    const masked = new Set<string>();
    for (const p of this.pairs.values()) for (const k of pairKeys(p, role)) (p.decision === 'keep' ? kept : masked).add(k);
    return [...(role === 'first' ? this.first : this.last).values()].filter((t) => t.decision !== 'keep' && (!kept.has(t.key) || masked.has(t.key)));
  }

  activeOrgs(): OrgEntry[] {
    return [...this.orgs.values()].filter((o) => o.decision !== 'keep');
  }

  /** A lone company word with less than half the probability mass is weak
   * evidence for changing unrelated files. A longer name, domain, stronger
   * prediction or explicit review decision can confirm it anywhere in the job. */
  localOrgWords(): Set<string> {
    const local = new Set<string>();
    const confirmed = new Set<string>();
    for (const org of this.activeOrgs()) {
      const weak = !org.answered && org.confidence < 0.5 && org.distinctive.length === 1 && org.name === org.distinctive[0];
      for (const word of org.distinctive) (weak ? local : confirmed).add(nameKey(word));
    }
    for (const key of confirmed) local.delete(key);
    return local;
  }

  /** Approximate number of people: observed pairs plus surnames never seen in a pair. */
  peopleCount(): number {
    // every part of a pair's surname: Okonkwo-Brandtner is one person, not three
    const inPairs = new Set([...this.pairs.values()].flatMap((p) => `${p.last} ${p.lastFull}`.split(/[\s-]+/).map(nameKey)));
    let n = [...this.pairs.values()].filter((p) => p.decision !== 'keep').length;
    for (const t of this.activeTokens('last')) if (!inPairs.has(t.key)) n++;
    return n;
  }

  /** A word, a person or a company on the user's never-mask list; a company also without its legal form. */
  keepWord(text: string) {
    for (const key of new Set([nameKey(text), nameKey(this.lex.withoutLegalForm(text))])) {
      if (!key) continue;
      this.kept.add(key);
      for (const m of [this.first, this.last]) {
        const t = m.get(key);
        if (t) t.decision = 'keep';
      }
      const o = this.orgs.get(key);
      if (o) o.decision = 'keep';
    }
  }

  /**
   * Everything writing reads, as plain data that survives postMessage. Map and Set order is kept: the
   * masker hands out substitutes in that order (pairs by mentions, then insertion; streets, initials).
   * File tallies and contexts are left out: they tell where a name was found, never go into a written file.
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
      pairs: map(this.pairs, ({ files: _f, ...p }) => ({ ...p })),
      phrases: new Map(this.phrases),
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
    map(r.pairs, s.pairs, (p) => ({ ...p, files: new FileTally() }));
    for (const [k, v] of s.phrases) r.phrases.set(k, v);
    for (const [k, v] of s.genderHints) r.genderHints.set(k, v);
    for (const k of s.kept) r.kept.add(k);
    return r;
  }
}

type TokenData = Omit<NameToken, 'files' | 'contexts'>;
type OrgData = Omit<OrgEntry, 'files' | 'contexts'>;
type LiteralData = Omit<LiteralEntry, 'files'>;
type PairData = Omit<PairEntry, 'files'>;

/** Register.snapshot(): structured-cloneable, insertion order kept. */
export interface RegisterSnapshot {
  first: Map<string, TokenData>;
  last: Map<string, TokenData>;
  orgs: Map<string, OrgData>;
  literals: Map<string, LiteralData>;
  pairs: Map<string, PairData>;
  phrases: Map<string, string>;
  genderHints: Map<string, number>;
  kept: Set<string>;
}


/** The keys of a person's tokens of one role: Anna, or Middendorf and Hüls of Middendorf-Hüls. */
export function pairKeys(p: PairEntry, role: 'first' | 'last'): string[] {
  return role === 'first' ? [nameKey(p.first)] : p.lastFull.split(/[\s-]+/).map(nameKey);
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
