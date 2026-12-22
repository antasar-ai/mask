// Pass 2: context-free replacement. Two global name maps, one company map, fixed rules for the rest.

import { cueValue, jiraParts, nameFieldRole, readField, trackerIdField } from './detect/fields.ts';
import { isParticle } from './detect/names.ts';
import { domainLabels, findPatterns, RESERVED_DOMAIN, SHARE_LINK, splitEmail } from './detect/patterns.ts';
import { FILE_NAMES, fileNameText, MESSAGE_ID, monthsInDates, spanKey, type Marks, type ModelMark } from './detect/scan.ts';
import type { Lexicon } from './lexicon.ts';
import { PLACEHOLDER_GROUP, type LiteralType, type NameToken, type PairEntry, type Register } from './register.ts';
import { ABBREVIATIONS, amountEdits, asciiName, isReplyPrefix, MADE_UP, MADE_UP_RE, readsAsInitials, readsAsInitialsStrict, streetBase, streetVariants, withGenitive } from './mask-shapes.ts';
import { Draw, hash, surnameHead } from './standins.ts';
import { leakMatcher, type SweepMatchers } from './sweep.ts';
import { fold, Matcher, type Hit } from './text/matcher.ts';
import { ESCAPE, percentDecode, percentEncode } from './text/percent.ts';
import { dropSpecial, matchCase, nameKey, spellings, stripDiacritics } from './text/normalize.ts';
import { applyEdits, type Edit, type MaskGroup, type Segment } from './types.ts';

export interface MaskOptions {
  groups: Record<MaskGroup, boolean>;
  style: 'realistic' | 'placeholder';
  /** Words the user wants masked everywhere (project codenames). */
  customWords: string[];
  /** Words, people and companies the user keeps as they are ("Nordic Solutions GmbH", "Max Müller"). */
  neverMask?: string[];
  /** Wrap stand-ins in running text and table cells: [[Jonas Becker]], [[Person_001]], [[phone]]. */
  mark?: boolean;
}

/** Segments whose stand-ins get [[ ]] marks: text a reader or an AI reads. Mail headers, file names, attributes,
 * document properties and PDF text stay unmarked, so addresses, links and page layout keep working. */
const MARKED_SEGMENTS = new Set(['paragraph', 'cell', 'subject', 'json-value', 'text']);
/** Stand-ins that are marked [[ ]] in running text and cells: everything replaced, rounded amounts aside (no stand-in). */
const MARKED_KINDS = new Set(['name', 'first', 'last', 'org', 'street', 'custom', 'email', 'domain', 'initials', 'literal']);
/** Of those, the ones that join a neighbour into one mark: [[Jonas]] [[Becker]] is [[Jonas Becker]]; [[TK]] [[phone]] stay two. */
const JOINED_KINDS = new Set(['name', 'first', 'last', 'org', 'street', 'custom']);
/** [phone] as a marked stand-in: [[phone]]. An already marked value is left as it is. */
const markText = (text: string, start: number, end: number, to: string) =>
  text.startsWith('[[', start - 2) && text.startsWith(']]', end) ? to : `[[${/^\[[a-z-]+\]$/.test(to) ? to.slice(1, -1) : to}]]`;

export interface RestoreEntry {
  type: 'first' | 'last' | 'org' | 'domain' | 'street' | 'custom' | 'email' | 'name' | 'initials';
  original: string;
  substitute: string;
}

interface Rep {
  /** literal: a phone, ID, IBAN, secret or birth date from the register, replaced by [phone], [id], … */
  kind: 'first' | 'last' | 'name' | 'org' | 'domain' | 'street' | 'custom' | 'initials' | 'literal';
  to: string;
  ambiguous: boolean;
  /** Also observed in a full name or an explicit directory field. */
  confirmed?: boolean;
  /** Initials that are also an abbreviation (KG, ML): only in brackets, alone in a cell, or before a colon at a line start. */
  strict?: boolean;
}

/** The group a stand-in belongs to, for the preview's colours. */
const GROUP_OF: Record<Rep['kind'], string> = { first: 'person', last: 'person', name: 'person', initials: 'person', org: 'org', domain: 'org', street: 'address', custom: 'words', literal: 'ids' };
const LITERAL_GROUP: Record<LiteralType, string> = { link: 'ids', email: 'person', phone: 'person', date: 'person', iban: 'ids', id: 'ids', secret: 'ids', address: 'address', custom: 'words' };

/** A word of a company name, and a run of them joined by hyphens: Nordwerk-Flux is one distinctive word. */
const WORD = /[\p{L}\p{N}&'’.]+/gu;
const WORD_RUN = /[\p{L}\p{N}&'’.]+(?:-[\p{L}\p{N}&'’.]+)*/gu;
export class Masker {
  readonly reg: Register;
  readonly lex: Lexicon;
  readonly opts: MaskOptions;
  readonly firstMap = new Map<string, string>();
  readonly lastMap = new Map<string, string>();
  readonly orgMap = new Map<string, string>(); // distinctive word key → substitute
  readonly streetMap = new Map<string, string>();
  readonly customMap = new Map<string, string>();
  /** AK → LT: initials of people, and initials seen in Kürzel or owner columns. */
  readonly initialsMap = new Map<string, string>();
  private matcher: Matcher<Rep>;
  readonly protector: Matcher<string>;
  /** The company labels of registered domains (helix of helix.de): a hit on one may be a host name. */
  private readonly hostLabels = new Set<string>();
  private placeholderOf = new Map<string, string>(); // token key → Person_001
  private seed: number;
  private leakCache?: Matcher<string>;
  /** Where the model marked a person or a company, by file and segment (Scanner.marks). */
  readonly marks: Marks;

  constructor(reg: Register, opts: MaskOptions, seed: string, previous?: RestoreEntry[], marks: Marks = new Map()) {
    this.reg = reg;
    this.marks = marks;
    this.lex = reg.lex;
    this.opts = opts;
    this.seed = hash(seed);
    this.assign(previous ?? []);
    this.matcher = new Matcher(this.patterns());
    // A stand-in that reads as a real name of this job (Jan, where a Jans works here; a company word that is
    // someone's surname) would be replaced again and the file refused: such stand-ins are drawn again.
    for (let round = 0; round < 3; round++) {
      const clash = this.clashes();
      if (!clash.size) break;
      for (const m of [this.firstMap, this.lastMap, this.orgMap, this.streetMap, this.customMap]) m.clear();
      this.initialsMap.clear();
      this.distinctCache = undefined;
      this.mail = undefined;
      this.assign(previous ?? [], clash);
      this.matcher = new Matcher(this.patterns());
    }
    // what is never masked: phrases of the lists, and the people the user kept, whole ("Anna Schmidt" of a kept Anna Schmidt)
    const keptPeople = [...this.reg.pairs.values()].filter((p) => p.decision === 'keep').flatMap((p) => spellings(`${p.first} ${p.lastFull}`).concat(spellings(`${p.lastFull}, ${p.first}`)));
    // the user's own never-mask terms, a company also without its legal form: "Nordic Solutions" of Nordic Solutions GmbH
    const kept = (opts.neverMask ?? []).flatMap((t) => [t.trim(), this.lex.withoutLegalForm(t)]).filter(Boolean);
    this.protector = new Matcher([...this.lex.neverPhrases, ...keptPeople, ...kept].map((t) => ({ text: t, caseSensitive: false, value: t })));
  }

  /** What the raw sweep searches for in written files: built once per masker, so it follows decisions and groups. */
  get sweep(): SweepMatchers {
    this.leakCache ??= leakMatcher(this.reg, this.opts.groups, this.sweepExtra());
    return { leaks: this.leakCache, protector: this.protector };
  }

  /** What only the masker knows it replaces: the user's words, street spellings, and mail addresses it changes. */
  private sweepExtra(): string[] {
    const out: string[] = [];
    for (const k of this.customMap.keys()) out.push(...spellings(this.opts.customWords.find((w) => nameKey(w) === k)!));
    for (const lit of this.reg.literals.values()) {
      if (lit.decision === 'keep') continue;
      if (lit.type === 'address' && lit.street && this.opts.groups.address && this.streetMap.has(nameKey(streetBase(lit.street)))) out.push(...this.streetForms(lit.text, lit.street));
      if (lit.type === 'email' && this.email(lit.text) !== lit.text) out.push(lit.text);
    }
    return out;
  }

  /** How a street is searched: every spelling of its name; a name that is also a word (Markt, Ring) only with its number. */
  private streetForms(text: string, street: string): string[] {
    const base = streetBase(street);
    return this.lex.isOrdinary(base) ? [text] : streetVariants(base);
  }

  // ---- substitutes ------------------------------------------------------------------------------------------

  /** A person's initials, from the richest spelling seen: JÖ for Justine Özdemir, also when the address came first. */
  private initialsOf(p: PairEntry): string {
    const core = p.lastFull.split(/\s+/).find((w) => /^\p{Lu}/u.test(w)) ?? p.last;
    const first = this.reg.first.get(nameKey(p.first))?.text ?? p.first;
    const last = this.reg.last.get(nameKey(core))?.text ?? core;
    return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
  }

  /** Initials a stand-in must not have: abbreviations and every person's real initials. */
  private realInitials(): Set<string> {
    const taken = new Set<string>(ABBREVIATIONS);
    for (const p of this.reg.pairs.values()) {
      taken.add(this.initialsOf(p));
    }
    return taken;
  }

  /** Stand-ins (and their genitives) that a pattern for a real name of this job would find. */
  private clashes(): Set<string> {
    const out = new Set<string>();
    if (this.opts.style !== 'realistic') return out;
    for (const m of [this.firstMap, this.lastMap, this.orgMap, this.streetMap, this.customMap]) {
      for (const [k, v] of m) {
        if (nameKey(v) === k) continue; // the word itself (an earlier job's entry): nothing to draw again
        if (this.matcher.find(v).length || this.matcher.find(`${v}s`).some((h) => h.end === v.length + 1)) out.add(nameKey(v));
      }
    }
    return out;
  }

  private assign(previous: RestoreEntry[], banned: Set<string> = new Set()) {
    const pools = this.lex.data.substitutes;
    const draw = new Draw(this.seed, this.reg, previous, banned);

    const firsts = this.reg.activeTokens('first').sort((a, b) => a.key.localeCompare(b.key));
    const lasts = this.reg.activeTokens('last').sort((a, b) => a.key.localeCompare(b.key));
    if (this.opts.style === 'placeholder') {
      let n = draw.highest('Person');
      // backwards, so the first entry of a name wins (Draw)
      for (const e of [...previous].reverse()) {
        if (!/^Person_\d+$/.test(e.substitute)) continue;
        if (e.type === 'name') {
          const [first, ...last] = e.original.split(/\s+/);
          if (first && last.length) this.placeholderOf.set(`pair:${nameKey(first)}|${nameKey(last.at(-1)!)}`, e.substitute);
        } else if (e.type === 'first' || e.type === 'last') this.placeholderOf.set(`${e.type}:${nameKey(e.original)}`, e.substitute);
      }
      const ph = (k: string) => {
        let v = this.placeholderOf.get(k);
        if (!v) this.placeholderOf.set(k, (v = `Person_${String(++n).padStart(3, '0')}`));
        return v;
      };
      // Full names have their own identity. A shared first name or surname alone cannot
      // safely restore to either person, so it gets a separate, token-only entry.
      const singles = new Map<string, string | null>();
      for (const [key, p] of [...this.reg.pairs].sort((a, b) => b[1].mentions - a[1].mentions)) {
        if (p.decision === 'keep') continue;
        const label = ph(`pair:${key}`);
        for (const token of [`first:${nameKey(p.first)}`, `last:${nameKey(p.last)}`]) {
          singles.set(token, singles.has(token) ? null : label);
        }
      }
      const token = (k: string) => this.placeholderOf.get(k) ?? singles.get(k) ?? ph(k);
      for (const t of firsts) this.firstMap.set(t.key, token(`first:${t.key}`));
      for (const t of lasts) this.lastMap.set(t.key, token(`last:${t.key}`));
    } else {
      // gender: what the text says (Herr Glasmeier, Frau Weiß) wins over the name list, which wins over chance
      const surnamesOf = new Map<string, string[]>();
      for (const p of this.reg.pairs.values()) {
        const fk = nameKey(p.first);
        surnamesOf.set(fk, [...(surnamesOf.get(fk) ?? []), ...new Set([nameKey(p.last), nameKey(p.lastFull)])]);
      }
      const hint = (k: string) => this.reg.genderHints.get(k) ?? 0;
      const genderOf = (t: NameToken): 'm' | 'f' => {
        const s = hint(t.key) + (surnamesOf.get(t.key) ?? []).reduce((n, k) => n + hint(k), 0);
        if (s) return s > 0 ? 'm' : 'f';
        if (t.gender === 'm' || t.gender === 'f') return t.gender;
        // unknown names: most that end in a vowel are women's (Speranza, Heike, Mei), most others men's (Vytautas)
        return /[aeiy]$/i.test(t.text) ? 'f' : 'm';
      };
      // people first, first name and surname together, so the stand-in's initials are nobody's real initials
      // and no abbreviation: then a Kürzel column still matches its name (Anna Schmidt | AS → Lea Hoffmann | LH)
      const takenIni = this.realInitials();
      const activeFirst = new Map(firsts.map((t) => [t.key, t]));
      const activeLast = new Map(lasts.map((t) => [t.key, t]));
      const ini = (f: string, l: string) => `${f.charAt(0)}${l.charAt(0)}`.toUpperCase();
      for (const p of [...this.reg.pairs.values()].sort((a, b) => b.mentions - a.mentions || nameKey(a.first + a.last).localeCompare(nameKey(b.first + b.last)))) {
        if (p.decision === 'keep') continue;
        const ft = activeFirst.get(nameKey(p.first));
        const lt = activeLast.get(nameKey(surnameHead(p.lastFull)));
        if (!ft || !lt) continue;
        const f0 = this.firstMap.get(ft.key);
        const l0 = this.lastMap.get(lt.key);
        if (f0 && l0) continue;
        const fs = f0 ? [f0] : draw.candidates(pools.firstNames[genderOf(ft)], 'first', ft.key, 'first');
        const ls = l0 ? [l0] : draw.candidates(pools.surnames, 'last', lt.key, 'last');
        let pick2: [string, string] | undefined;
        for (let d = 0; d < fs.length + ls.length && !pick2; d++) {
          for (let i = 0; i <= d && !pick2; i++) {
            const f = fs[i];
            const l = ls[d - i];
            if (f && l && !takenIni.has(ini(f, l))) pick2 = [f, l];
          }
        }
        const [f, l] = pick2 ?? [fs[0]!, ls[0]!];
        if (!f0) draw.take(f), this.firstMap.set(ft.key, f);
        if (!l0) draw.take(l), this.lastMap.set(lt.key, l);
        takenIni.add(ini(f, l));
      }
      for (const t of firsts) if (!this.firstMap.has(t.key)) this.firstMap.set(t.key, draw.pick(pools.firstNames[genderOf(t)], 'first', t.key, 'first'));
      for (const t of lasts) if (!this.lastMap.has(t.key)) this.lastMap.set(t.key, draw.pick(pools.surnames, 'last', t.key, 'last'));
    }
    const placeholder = this.opts.style === 'placeholder';
    const numbered = (prefix: string, n: number) => `${prefix}_${String(n).padStart(3, '0')}`;
    let o = draw.highest('Org');
    for (const org of this.reg.activeOrgs().sort((a, b) => a.key.localeCompare(b.key))) {
      // one label for all of a company's words: the one an earlier job gave it, else the next number
      const label = placeholder ? (org.distinctive.map((d) => draw.earlier('org', nameKey(d))).find(Boolean) ?? numbered('Org', ++o)) : undefined;
      for (const d of org.distinctive) {
        const k = nameKey(d);
        if (!this.orgMap.has(k)) this.orgMap.set(k, label ?? draw.pick(pools.orgWords, 'org', k, 'org'));
      }
    }
    let a = draw.highest('Address');
    for (const lit of this.reg.literals.values()) {
      if (lit.type !== 'address' || !lit.street || lit.decision === 'keep') continue;
      const k = nameKey(streetBase(lit.street));
      if (!this.streetMap.has(k)) this.streetMap.set(k, placeholder ? (draw.earlier('street', k) ?? numbered('Address', ++a)) : draw.pick(pools.streets, 'street', k, 'street'));
    }
    // initials: from each person's substitute, else a stable made-up pair of letters
    if (this.opts.groups.person && this.opts.style === 'realistic') {
      // a substitute must not be anyone's real initials, or masking twice would change it again
      const real = this.realInitials();
      const taken = new Set(real);
      // the initials of a person the model is sure of (first name and surname), wherever they stand as initials:
      // in a cell of their own, a column, a list of people. Initials that are also an abbreviation (EU, HR) only
      // there; others also after a comma or a bracket (readsAsInitials).
      const sure = (t: { confidence: number } | undefined) => !!t && t.confidence >= 0.9;
      const fromPairs = new Map<string, string>();
      for (const p of [...this.reg.pairs.values()].sort((a, b) => b.mentions - a.mentions)) {
        if (p.decision === 'keep') continue;
        const ini = this.initialsOf(p);
        const f = this.firstMap.get(nameKey(p.first));
        const l = this.lastMap.get(nameKey(surnameHead(p.lastFull)));
        if (!f || !l || fromPairs.has(ini) || !sure(this.reg.first.get(nameKey(p.first))) || !sure(this.reg.last.get(nameKey(p.last)))) continue;
        fromPairs.set(ini, `${f.charAt(0)}${l.charAt(0)}`.toUpperCase());
      }
      // made-up pairs never take the initials of a person's stand-in
      const reserved = new Set(fromPairs.values());
      // made-up substitutes already taken, by length
      const madeUp = new Map<number, number>();
      const countMadeUp = (t: string) => void (MADE_UP_RE.test(t) && madeUp.set(t.length, (madeUp.get(t.length) ?? 0) + 1));
      for (const t of new Set([...taken, ...reserved])) countMadeUp(t);
      for (const ini of fromPairs.keys()) {
        // a follow-up job keeps the substitute of the restore file it was given
        const before = previous.find((e) => e.type === 'initials' && e.original === ini)?.substitute;
        let to = before && !taken.has(before) ? before : fromPairs.get(ini);
        if (!to || to === ini || taken.has(to)) {
          // about a thousand people can take every pair of these 16 letters: then one letter more
          let len = ini.length;
          while ((madeUp.get(len) ?? 0) >= MADE_UP.length ** len) len++;
          for (let i = 0; ; i++) {
            const h = hash(`${this.seed}:ini:${ini}:${i}`);
            to = Array.from({ length: len }, (_, k) => MADE_UP[(h >>> (k * 5)) % MADE_UP.length]).join('');
            if (to !== ini && !taken.has(to) && !reserved.has(to)) break;
          }
        }
        if (!taken.has(to)) countMadeUp(to);
        taken.add(to);
        this.initialsMap.set(ini, to);
      }
    }
    let c = draw.highest('Project');
    for (const w of this.opts.customWords) {
      const k = nameKey(w);
      if (k && !this.customMap.has(k)) this.customMap.set(k, placeholder ? (draw.earlier('custom', k) ?? numbered('Project', ++c)) : draw.pick(pools.codenames, 'custom', k, 'custom'));
    }
  }

  private patterns(): { text: string; caseSensitive: boolean; value: Rep }[] {
    const out: { text: string; caseSensitive: boolean; value: Rep }[] = [];
    const g = this.opts.groups;
    const add = (texts: Iterable<string>, rep: Rep) => {
      for (const t of texts) if (t.trim()) out.push({ text: t, caseSensitive: rep.ambiguous, value: rep });
    };
    for (const [k, v] of this.customMap) {
      const orig = this.opts.customWords.find((w) => nameKey(w) === k)!;
      add(spellings(orig), { kind: 'custom', to: v, ambiguous: false });
    }
    if (g.person) {
      const placeholder = this.opts.style === 'placeholder';
      for (const p of this.reg.pairs.values()) {
        const f = this.firstMap.get(nameKey(p.first));
        const l = placeholder ? this.placeholderOf.get(`pair:${nameKey(p.first)}|${nameKey(p.last)}`) : this.lastMap.get(nameKey(p.last));
        if (!f || !l || p.decision === 'keep') continue;
        // "Wolf Sabine" in a file name next to Sabine Wolf in the text: one person, written surname first
        const rev = this.reg.pairs.get(`${nameKey(p.last)}|${nameKey(p.first)}`);
        if (rev && (rev.mentions > p.mentions || (rev.mentions === p.mentions && nameKey(rev.first) < nameKey(p.first)))) continue;
        const subFull = this.subSurname(p.lastFull) ?? l;
        const to = placeholder ? l : `${f} ${subFull}`;
        for (const fs of this.spellingsOf('first', p.first))
          for (const ls of this.spellingsOf('last', p.last)) {
            add([`${fs} ${ls}`], { kind: 'name', to: placeholder ? l : `${f} ${l}`, ambiguous: false });
            add([`${fs.charAt(0)}. ${ls}`], { kind: 'name', to: placeholder ? l : `${f.charAt(0)}. ${l}`, ambiguous: false });
            add([`${ls}, ${fs}`], { kind: 'name', to: placeholder ? l : `${l}, ${f}`, ambiguous: false });
            add([`${ls}, ${fs.charAt(0)}.`], { kind: 'name', to: placeholder ? l : `${l}, ${f.charAt(0)}.`, ambiguous: false });
            // "Wolf Sabine - Statusbericht.md": surname first without a comma, as file names and lists write it
            add([`${ls} ${fs}`], { kind: 'name', to: placeholder ? l : `${l} ${f}`, ambiguous: false });
            // "1on1_Ozcan_Poppy": file names and titles join the two with an underscore
            add([`${fs}_${ls}`], { kind: 'name', to: placeholder ? l : `${f}_${l}`, ambiguous: false });
            add([`${ls}_${fs}`], { kind: 'name', to: placeholder ? l : `${l}_${f}`, ambiguous: false });
          }
        // usernames from the whole surname: bmiddendorfhuels, mvanloon, eguelsoy, brittany.middendorf-huels
        const join = (x: string) => x.replace(/[\s'’-]+/g, '');
        const subJoined = asciiName(join(subFull)).toLowerCase();
        const fLower = asciiName(f).toLowerCase();
        for (const fs of new Set([p.first, asciiName(p.first), dropSpecial(p.first)].filter(Boolean))) {
          for (const ls of new Set([join(p.lastFull), asciiName(join(p.lastFull)), stripDiacritics(join(p.lastFull)), dropSpecial(join(p.lastFull))])) {
            if (ls.length < 3) continue;
            const a = fs.charAt(0).toLowerCase();
            add([`${a}${ls}`.toLowerCase()], { kind: 'name', to: placeholder ? l : `${fLower.charAt(0)}${subJoined}`, ambiguous: false });
            add([`${fs}${ls}`.toLowerCase()], { kind: 'name', to: placeholder ? l : `${fLower}${subJoined}`, ambiguous: false });
            // @sabine.wolf, sabine_wolf: a login is no word, also where the surname alone is one
            for (const sep of ['.', '_', '-']) add([`${fs}${sep}${ls}`.toLowerCase()], { kind: 'name', to: placeholder ? l : `${fLower}${sep}${subJoined}`, ambiguous: false });
          }
        }
        add([`${p.first} ${p.lastFull}`], { kind: 'name', to: placeholder ? l : to, ambiguous: false });
        add([`${p.first.charAt(0)}. ${p.lastFull}`], { kind: 'name', to: placeholder ? l : `${f.charAt(0)}. ${subFull}`, ambiguous: false });
        add([`${p.lastFull}, ${p.first.charAt(0)}.`], { kind: 'name', to: placeholder ? l : `${subFull}, ${f.charAt(0)}.`, ambiguous: false });
        // "Müller, Max" keeps its order and comma: "Becker, Jonas"
        add([`${p.lastFull}, ${p.first}`], { kind: 'name', to: placeholder ? l : `${subFull}, ${f}`, ambiguous: false });
      }
      // before the names: initials the model marked as a person (SS, JS) stay initials, not a surname of two letters
      for (const [ini, to] of this.initialsMap) out.push({ text: ini, caseSensitive: true, value: { kind: 'initials', to, ambiguous: false, strict: ABBREVIATIONS.has(ini) } });
      // Peters is a surname of its own, not Peter's genitive, where the job has both
      const names = new Set([...this.firstMap.keys(), ...this.lastMap.keys()]);
      const withGenitives = (forms: string[]) => withGenitive(forms).filter((f, i) => i < forms.length || !names.has(nameKey(f)));
      for (const t of this.reg.activeTokens('first')) {
        const to = this.firstMap.get(t.key);
        if (!to || to === t.text) continue;
        // Wolf alone is the surname of Sabine Wolf when the job names it more often as a surname than as a first name
        const asLast = this.reg.last.get(t.key);
        if (asLast && asLast.decision !== 'keep' && asLast.mentions > t.mentions && this.lastMap.has(t.key)) continue;
        add(withGenitives(this.spellingsOf('first', t.text)), { kind: 'first', to, ambiguous: t.ambiguous || t.local, confirmed: !!t.confirmed });
      }
      // a company written exactly so wins over a derived spelling of a surname: Kahler IT AG and Anselm Kähler
      const orgWords = g.org ? new Set(this.reg.activeOrgs().flatMap((o) => o.distinctive.map((d) => d.toLowerCase()))) : new Set<string>();
      for (const t of this.reg.activeTokens('last')) {
        const to = this.lastMap.get(t.key);
        if (!to) continue;
        const own = t.text.toLowerCase();
        const forms = this.spellingsOf('last', t.text).filter((sp) => sp.toLowerCase() === own || !orgWords.has(sp.toLowerCase()));
        add(withGenitives(forms), { kind: 'last', to, ambiguous: t.ambiguous || t.local, confirmed: !!t.confirmed });
      }
      for (const whole of this.reg.phrases.values()) {
        // the particles go with the name: van den Berg → Moorbach
        const to = this.subSurname(whole);
        if (!to) continue;
        if (!placeholder) add(withGenitive(spellings(whole)), { kind: 'last', to, ambiguous: false });
        else add(spellings(whole), { kind: 'last', to: this.lastMap.get(nameKey(whole.split(/[\s-]+/).pop()!))!, ambiguous: false });
      }
    }
    if (g.org) {
      const local = this.reg.localOrgWords();
      for (const org of this.reg.activeOrgs()) {
        if (local.has(org.key)) {
          // Different spellings can each have a model mark. Check the mark
          // at rewrite time even when the spelling differs from the first.
          const to = this.orgMap.get(org.key);
          if (to) for (const text of spellings(org.name)) out.push({ text, caseSensitive: false, value: { kind: 'org', to, ambiguous: true } });
          continue;
        }
        // a person's name inside a company name is replaced too: Petersens Hof GmbH → Velondra Hof GmbH, not Petersens
        const person = (w: string) => {
          const k = nameKey(w);
          const to = this.lastMap.get(k) ?? this.firstMap.get(k);
          if (to) return matchCase(to, w);
          // Petersens, Hüls's, Kloß': the genitive ending stays
          const [, stem, ending] = /^(.+?)((?:['’]s?)|s)$/iu.exec(w) ?? [];
          const gen = stem && (this.lastMap.get(nameKey(stem)) ?? this.firstMap.get(nameKey(stem)));
          return gen ? `${matchCase(gen, stem)}${ending}` : undefined;
        };
        const sub = (s: string) =>
          this.opts.style === 'placeholder'
            ? (this.orgMap.get(nameKey(org.distinctive[0]!)) ?? 'Org')
            : // a distinctive word can hold a hyphen (Nordwerk-Flux): it is looked up whole, then by its parts
              s.replace(WORD_RUN, (run) => this.orgMap.get(nameKey(run)) ?? run.replace(WORD, (w) => this.orgMap.get(nameKey(w)) ?? (g.person && w.length > 2 ? person(w) : undefined) ?? w));
        // A model span can contain separators the word renderer does not split
        // (e.g. a business unit written as a path). Never let an identity edit
        // consume the match ahead of the registered distinctive spelling.
        const bare = org.legalForm && org.name.slice(0, org.name.lastIndexOf(org.legalForm)).trim();
        for (const name of bare ? [org.name, bare] : [org.name]) {
          // Leave frequent words to the contextual match below. Rare company
          // names still need to match in filenames and unlabelled fields.
          if (org.distinctive.length === 1 && org.distinctive[0] === name && this.isPlainOrgName(name)) continue;
          const to = sub(name);
          if (to !== name) add(name === bare ? spellings(name) : [name], { kind: 'org', to, ambiguous: false });
        }
        for (const d of org.distinctive) {
          const to = this.orgMap.get(nameKey(d));
          if (!to) continue;
          // a word, a place, an industry or two letters (Post, Pfalz, Systemhaus, XY) alone is replaced where the model
          // marked it: "mit Plateau", "(Plateau)" are the company, "das Plateau" is not; a rare one (Zeta) everywhere
          const common = d.length < 3 || this.lex.isPlainOrgWord(d);
          add(common ? [d] : spellings(d), { kind: 'org', to, ambiguous: common });
        }
        for (const dom of org.domains) {
          const parts = domainLabels(dom).at(-1);
          if (!parts) continue;
          this.hostLabels.add(parts.toLowerCase());
          const subLabel = parts
            .split('-')
            .map((p) => (this.orgMap.get(nameKey(p)) ?? p).toLowerCase())
            .join('-');
          if (subLabel !== parts) {
            add([parts, parts.replace(/-/g, '')], { kind: 'domain', to: subLabel, ambiguous: false });
          }
        }
      }
    }
    // phones, IDs, IBANs, secrets and birth dates found by the model, by context or in a cued column:
    // replaced wherever they occur, not only where a pattern sees them again
    for (const lit of this.reg.maskedLiterals(g)) add([lit.text], { kind: 'literal', to: `[${lit.type}]`, ambiguous: false });
    if (g.address) {
      for (const lit of this.reg.literals.values()) {
        if (lit.type !== 'address' || !lit.street || lit.decision === 'keep') continue;
        const base = streetBase(lit.street);
        const to = this.streetMap.get(nameKey(base));
        if (!to) continue;
        // Markt 5 → Lindenhof 5: a street named like a word is replaced with its number, which stays
        add(this.streetForms(lit.text, lit.street), { kind: 'street', to: this.lex.isOrdinary(base) ? lit.text.replace(lit.street, to) : to, ambiguous: false });
      }
    }
    return out;
  }

  // ---- rewriting ----------------------------------------------------------------------------------------------

  /**
   * The Rewrite handed to format handlers in write mode, for the file at path: the model's marks there apply.
   * unmasked collects the words of the model's marks that stay as they are (edits).
   */
  readonly rewrite = (seg: Segment, path = '', unmasked?: string[]): Edit[] | undefined => {
    const parts = jiraParts(seg);
    if (parts) {
      const edits = parts.flatMap(({ offset, segment }) => (this.rewrite(segment, path, unmasked) ?? [])
        .map((e) => ({ ...e, start: e.start + offset, end: e.end + offset })));
      return edits.length ? edits : undefined;
    }
    const { kind, field, valueType, limits } = seg.ctx;
    // a number cell holds no name; replaced, it becomes text ([[phone]]), as it does unmarked. A formula is left unmarked.
    const mark = !!this.opts.mark && MARKED_SEGMENTS.has(kind) && !(kind === 'text' && field) && valueType !== 'formula' && !limits?.maxLength;
    const placeholder = this.cellPlaceholder(seg.text, kind, field);
    const whole = placeholder && (mark ? { ...placeholder, text: markText(seg.text, placeholder.start, placeholder.end, placeholder.text) } : placeholder);
    // a cell already masked ([[id]] under an ID header) stays as it is
    if (whole) return seg.text.slice(whole.start, whole.end) === whole.text ? undefined : [whole];
    // Message-ID, In-Reply-To, References: the same made-up id for the same real one, so threads stay threads
    if (field && MESSAGE_ID.test(field)) {
      const ids = [...seg.text.matchAll(/[^\s<>]+@[^\s<>]+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, text: `${(hash(`${this.seed}:mid:${m[0]}`) >>> 0).toString(16).padStart(8, '0')}@mail.example` }));
      const edits = ids.filter((e) => !seg.text.slice(e.start, e.end).endsWith('@mail.example'));
      return edits.length ? edits : undefined;
    }
    if (kind === 'file-name') {
      const to = this.fileName(seg.text, field === 'folder');
      return to === seg.text ? undefined : [{ start: 0, end: seg.text.length, text: to }];
    }
    const edits = this.edits(seg.text, mark, kind === 'subject', this.marks.get(path)?.get(spanKey(seg.text, kind, field)), unmasked, kind === 'attribute', field);
    return edits.length ? edits : undefined;
  };

  /**
   * One file or folder name, for paths, ZIP entries and mail attachments alike. Names use _ as a separator
   * and glue words (ProtokollMueller): find names on a copy with spaces, as the scan does, then apply the
   * edits to the original so its separators stay.
   */
  fileName(part: string, folder = false): string {
    const dot = folder ? -1 : part.lastIndexOf('.');
    const [base, ext] = dot > 0 ? [part.slice(0, dot), part.slice(dot)] : [part, ''];
    const under = base.replace(/[_.]/g, ' ');
    // as the scan gave it to the model, so the model's marks apply
    const spaced = fileNameText(part, this.lex, folder);
    // from[i]: the offset in the original for each offset of the copy (an inserted space maps to the letter after it)
    const from: number[] = [];
    for (let i = 0, j = 0; i <= spaced.length; i++) {
      from.push(j);
      if (spaced[i] === under[j]) j++;
    }
    // the name as written is searched too, as the final check searches it: an ID with underscores
    // (Akte_2026-04-07_137) and a company written glued (meinOrt_Broschuere, read as "mein Ort") are found
    // only there. At the same place the longer hit wins.
    const found = [
      ...this.edits(spaced, false, true, this.marks.get(FILE_NAMES)?.get(spanKey(spaced, 'file-name'))).map((e) => {
        const orig = base.slice(from[e.start]!, from[e.end]!);
        return { start: from[e.start]!, end: from[e.end]!, text: orig.includes('_') ? e.text.replace(/ /g, '_') : orig.includes('.') && !orig.includes(' ') ? e.text.replace(/ /g, '.') : orig.includes(' ') ? e.text : e.text.replace(/ /g, '') };
      }),
      ...this.edits(base, false, true),
    ].sort((a, b) => a.start - b.start || b.end - a.end);
    let back = '';
    let at = 0;
    for (const e of found) {
      if (e.start < at) continue;
      back += base.slice(at, e.start) + e.text;
      at = e.end;
    }
    return back + base.slice(at) + ext;
  }

  /** A value under a staff-number, phone, birth-date or IBAN header, or a Jira/DevOps user ID field, is replaced whole. */
  private cellPlaceholder(text: string, kind: string, field: string | undefined): Edit | undefined {
    if (!field || (kind !== 'cell' && kind !== 'json-value' && kind !== 'attribute')) return undefined;
    const g = this.opts.groups;
    const cue = readField(field).cue;
    const type = cue && cueValue(cue, text) ? cue : kind === 'json-value' && trackerIdField(field, text) ? 'id' : undefined;
    if (!type || !g[PLACEHOLDER_GROUP[type]!]) return undefined;
    const start = text.length - text.trimStart().length;
    return { start, end: text.trimEnd().length, text: `[${type}]`, group: PLACEHOLDER_GROUP[type] };
  }

  /**
   * Where the stand-ins go; with mark, names and companies come out as [[Jonas Becker]]. A name that is also an
   * ordinary word (Koch, Wolf) is replaced only where the model marked it in this text (marks; 'all': everywhere).
   * unmasked collects the words of the model's marks that stay as they are, though nothing keeps them.
   */
  edits(text: string, mark = false, subject = false, marks?: ModelMark[] | 'all', unmasked?: string[], attribute = false, field?: string): Edit[] {
    const plain = this.plainEdits(text, mark, subject, marks, unmasked, attribute, field);
    if (!ESCAPE.test(text)) return plain;
    // A link with %XX escapes (Outlook's <tel:+49%2089%20123456>, mailto:anna%40helix.de, a SafeLinks target)
    // is read as the text it stands for, as the final check reads it: "%7Canna.lange%40helix.de" is the address
    // anna.lange@helix.de, not the word "lange". Where both readings replace something, the decoded one wins;
    // the stand-in goes back escaped.
    const { text: decoded, at } = percentDecode(text);
    if (decoded === text) return plain;
    const links = [...text.matchAll(ESCAPED_TOKEN)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
    // a SharePoint or OneDrive link is replaced whole as written: a decoded space would cut it short
    const shares = plain.filter((e) => e.text.startsWith(LINK_STAND_IN));
    const inLinks: Edit[] = [];
    for (const e of this.plainEdits(decoded, false, subject, marks === 'all' ? 'all' : undefined, undefined, attribute, field)) {
      const start = at[e.start]!;
      const end = at[e.end]!;
      const was = text.slice(start, end);
      const to = was.includes('%') ? percentEncode(e.text) : e.text;
      if (end > start && to !== was && overlaps(links, { start, end }) && !overlaps(shares, { start, end })) inLinks.push({ ...e, start, end, text: to });
    }
    const kept = plain.filter((e) => shares.includes(e) || !overlaps(inLinks, e));
    return [...kept, ...inLinks].sort((a, b) => a.start - b.start);
  }

  private plainEdits(text: string, mark: boolean, subject: boolean, marks: ModelMark[] | 'all' | undefined, unmasked: string[] | undefined, attribute: boolean, field: string | undefined): Edit[] {
    if (!text || !/\p{L}|\d/u.test(text)) return [];
    const g = this.opts.groups;
    const fixed: Edit[] = [];
    const role = nameFieldRole(field);
    const personField = role || (field && /(?:^|\.)(?:full[ _-]?name|display[ _-]?name|assignee|assigned[ _-]?to|owner|verantwortlich(?:e[rn]?)?|bearbeiter|author|autor|created[ _-]?by|modified[ _-]?by)(?:\[\])?$/i.test(field));
    // SharePoint and OneDrive links can expose a UPN, an encoded path or a sharing
    // token that grants access to the original. Replace the entire target, including
    // decoded spaces in Office relationships. Keep distinct links distinguishable.
    if ((g.ids || g.person) && text.includes('://')) {
      for (const m of text.matchAll(SHARE_LINK)) {
        const target = attribute && !m.index ? text : m[0].replace(/[),.;!?]+$/, '');
        const tag = hash(`${this.seed}:link:${target}`).toString(16).replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));
        fixed.push({ start: m.index, end: m.index + target.length, text: `${LINK_STAND_IN}${tag}`, group: g.ids ? 'ids' : 'person' });
        if (attribute && !m.index) break;
      }
    }
    const links = fixed.slice();
    for (const h of findPatterns(text)) {
      if (overlaps(links, h)) continue;
      if (h.type === 'email') {
        if (!g.person && !g.org) continue;
        const to = this.email(h.text);
        if (to !== h.text) fixed.push({ start: h.start, end: h.end, text: to, group: 'person' });
      } else if (h.type === 'phone' && g.person) fixed.push({ start: h.start, end: h.end, text: '[phone]', group: 'person' });
      // "Passwort: KeePass" names where the password is, not the password
      else if ((h.type === 'iban' || h.type === 'id' || (h.type === 'secret' && !this.lex.isPlainText(h.text))) && g.ids) fixed.push({ start: h.start, end: h.end, text: `[${h.type}]`, group: 'ids' });
    }
    // [[person4711@maldorin.example]], [[phone]]: marked like the names around them
    if (mark) for (const f of fixed) if (!f.text.startsWith('https://')) f.text = markText(text, f.start, f.end, f.text);
    if (g.amount) for (const e of amountEdits(text)) if (!overlaps(links, e)) fixed.push({ ...e, group: 'amount' });
    fixed.sort((a, b) => a.start - b.start);
    const folded = fold(text);
    // "Live" may be someone's name, but not in "Go-Live": protected phrases, disjoint and sorted
    const kept = this.protector.size ? this.protector.find(text, folded) : [];
    let k = 0;
    const protectedAt = (h: { start: number; end: number }) => {
      while (k < kept.length && kept[k]!.end <= h.start) k++;
      return k < kept.length && kept[k]!.start <= h.start && h.end <= kept[k]!.end;
    };
    // names are searched with emails, phones and IDs blanked out, so a longer name pattern that runs into one
    // ("Kahler, anselm" in "Kahler, anselm.kaehler@…") cannot hide the name before it
    const scan = fixed.length ? blank(text, fixed) : text;
    let months: Set<number> | undefined;
    const glued = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
    const capitals = (s: string) => /^\p{Lu}+$/u.test(s);
    /** Whether a hit is replaced here: one place for every exception a name or a value has. */
    const replaces = (h: Hit<Rep>): boolean => {
      const rep = h.pattern.value;
      const found = text.slice(h.start, h.end);
      if (protectedAt(h)) return false;
      // nothing is replaced inside a longer number: "00" of a company in 3600, 471100 in 14711009
      if ((/^\d/.test(found) && glued(text[h.start - 1])) || (/\d$/.test(found) && glued(text[h.end]))) return false;
      if (rep.kind === 'literal') return !glued(text[h.start - 1]) && !glued(text[h.end]);
      // MAX-77, EVA-3: a ticket key whose project is named like a person
      if (capitals(found) && /^-\d/.test(text.slice(h.end, h.end + 2))) return false;
      // CP221419682GB, PA/25/1184, 32 GB: initials inside a reference or after a number are a code or a unit
      if (rep.kind === 'initials' && (/\d\s?$/.test(text.slice(Math.max(0, h.start - 2), h.start)) || /^\/\d/.test(text.slice(h.end, h.end + 2)))) return false;
      // AW: and RE_ start a reply in a subject or file name, whoever has those initials ("RE:" in minutes is a speaker)
      if (rep.kind === 'initials') return !isReplyPrefix(text, h.start, h.end, subject) && (marked(marks, h.start, h.end) || (rep.strict ? readsAsInitialsStrict(text, h.start, h.end, this.knownInitials) : readsAsInitials(text, h.start, h.end)));
      // where the model marked a name, the model decided
      if (marked(marks, h.start, h.end)) return true;
      // Preserve ordinary words in prose, filenames and lists. A secondary
      // prediction is sufficient only with independent evidence of that name.
      if (rep.ambiguous) {
        if (rep.kind !== 'first' && rep.kind !== 'last') return false;
        if (personField && found === text.trim()) return true;
        if (text[h.start - 1] === '@') return true;
        if (!rep.confirmed) return false;
        if (marked(marks, h.start, h.end, true)) return true;
        const title = /(\p{L}+\.?)[ \t]+$/u.exec(text.slice(Math.max(0, h.start - 20), h.start));
        return !!title && this.lex.isHonorific(title[1]!);
      }
      // AW, WU in capitals are initials or abbreviations (the initials patterns handle them); "Jan" in 25/Jan/26 is a month
      if (rep.kind === 'first' || rep.kind === 'last') return !(found.length <= 2 && capitals(found)) && !(found.length <= 4 && (months ??= monthsInDates(text)).has(h.start));
      return true;
    };
    const hits = this.matcher.find(scan, scan === text ? folded : fold(scan), replaces);
    const edits: (Edit & { core?: string; tail?: string })[] = [];
    // fixed edits win over name hits that overlap them; both are sorted by start, so one pass finds the overlaps
    let f = 0;
    for (const h of hits) {
      while (f < fixed.length && fixed[f]!.end <= h.start) f++;
      if (f < fixed.length && fixed[f]!.start < h.end) continue;
      const rep = h.pattern.value;
      const found = text.slice(h.start, h.end);
      const component = role && (rep.kind === 'first' || rep.kind === 'last') && found === text.trim()
        ? (role === 'first' ? this.firstMap : this.lastMap).get(nameKey(found)) : undefined;
      let { core, tail } = component ? { core: matchCase(component, found), tail: '' } : this.render(rep, found);
      let end = h.end;
      // Kloß' Vorschlag → Nowaks Vorschlag, Papadakis' team → Nitschke's team: an apostrophe genitive needs an s
      // once the stand-in no longer ends in an s sound
      if ((rep.kind === 'first' || rep.kind === 'last' || rep.kind === 'name') && !tail && /^['’]\s/.test(text.slice(end, end + 2)) && !/['‘’]/.test(text[h.start - 1] ?? '') && !SIBILANT.test(core)) {
        tail = /^['’]\s+\p{Ll}/u.test(text.slice(end, end + 4)) ? "'s" : 's';
        end += 1;
      }
      // a host name is marked whole, [[altrion-it.de]], [[corvana.co.uk]]; a link (https://altrion-it.de/login,
      // www.altrion-it.de) stays unmarked, so it still works. A one-word company (Helix GmbH, helix.de) is found as the company.
      const host = rep.kind === 'domain' || (rep.kind === 'org' && found === found.toLowerCase() && this.hostLabels.has(found));
      const tld = host ? /^(?:\.(?:co|com|org|net|gv|ac))?\.\p{L}{2,24}(?![\p{L}\p{N}-]|[./:]\S)/u.exec(text.slice(h.end))?.[0] : undefined;
      const inLink = host && (/[/.@:]/.test(text[h.start - 1] ?? '') || /^[/:]/.test(text.slice(h.end, h.end + 1)) || (!tld && /^\.\p{L}/u.test(text.slice(h.end, h.end + 2))));
      // already marked (a masked file masked again): no second pair of brackets
      const marked = mark && MARKED_KINDS.has(rep.kind) && !inLink && !(text.startsWith('[[', h.start - 2) && text.startsWith(']]', h.end + (tld?.length ?? 0)));
      const group = rep.kind === 'literal' ? (LITERAL_GROUP[rep.to.slice(1, -1) as LiteralType] ?? 'ids') : GROUP_OF[rep.kind];
      if (!marked) edits.push({ start: h.start, end, text: core + tail, group });
      else if (tld) edits.push({ start: h.start, end: end + tld.length, text: `[[${core}${tld}]]`, group });
      // Person_001 and Person_002 side by side are two people: [[Person_001]] [[Person_002]], not one mark
      else if (JOINED_KINDS.has(rep.kind) && this.opts.style === 'realistic') edits.push({ start: h.start, end, text: `[[${core}]]${tail}`, core, tail, group });
      else edits.push({ start: h.start, end, text: markText(text, h.start, h.end, core) + tail, group });
    }
    // A rich-text export can lose the space before a signature. The register
    // may have stored only the suffix, which the word matcher cannot reach.
    // Use that exact mapping only inside a firm person span, including in preview.
    if (g.person && marks && marks !== 'all') {
      for (const m of marks) {
        if (m.tentative || m.label !== 'person') continue;
        for (const word of text.slice(m.start, m.end).matchAll(/[\p{L}\p{M}]+/gu)) {
          const suffix = this.lex.gluedSuffix(word[0]);
          if (!suffix) continue;
          const key = nameKey(suffix);
          const to = this.firstMap.get(key) ?? this.lastMap.get(key);
          const end = m.start + word.index + word[0].length;
          const start = end - suffix.length;
          const at = { start, end };
          if (!to || overlaps(kept, at) || overlaps(fixed, at) || overlaps(edits, at)) continue;
          fixed.push({ start, end, text: mark ? markText(text, start, end, to) : to, group: 'person' });
          fixed.sort((a, b) => a.start - b.start);
        }
      }
    }
    const out = [...edits, ...fixed]
      .sort((a, b) => a.start - b.start)
      .filter((e, i, arr) => i === 0 || e.start >= arr[i - 1]!.end)
      // a company whose words have no stand-in comes out as written: no edit
      .filter((e) => text.slice(e.start, e.end) !== e.text);
    if (unmasked && marks && marks !== 'all') {
      for (const m of marks) {
        if (m.tentative) continue;
        if (!g[m.label === 'org' ? 'org' : 'person']) continue;
        for (const w of text.slice(m.start, m.end).matchAll(/[\p{L}\p{M}]+/gu)) {
          const at = { start: m.start + w.index, end: m.start + w.index + w[0].length };
          if (!overlaps(out, at) && !overlaps(kept, at) && this.mustMask(w[0])) unmasked.push(w[0]);
        }
      }
    }
    return mark ? mergeMarks(text, out) : out;
  }

  /** A one-word company that is also a frequent word, a city, an industry or a compound noun (Delta, Berlin,
   * Ladendiebstahl): replaced only where the model marked it, never across the folder. Rare names (Zeta) still are. */
  private isPlainOrgName(name: string): boolean {
    const lex = this.lex;
    return lex.isCommonWord(name) || lex.isCity(name) || lex.isIndustryWord(name) || (lex.isCompound(name) && !lex.isLexiconName(name));
  }

  private keptOrgWords?: Set<string>;

  /** A word of a name the model marked that must not stay as it is: no list keeps it, and no decision of the user. */
  private mustMask(w: string): boolean {
    const k = nameKey(w);
    if (w.length < 2 || isParticle(w) || this.reg.kept.has(k) || this.lex.isNeverMask(w) || this.lex.isHonorific(w) || this.lex.isLegalForm(w)) return false;
    if (this.firstMap.has(k) || this.lastMap.has(k) || this.orgMap.has(k)) return true;
    // a name or company the user kept has no stand-in
    this.keptOrgWords ??= new Set([...this.reg.orgs.values()].filter((o) => o.decision === 'keep').flatMap((o) => o.distinctive.map(nameKey)));
    if (this.reg.first.has(k) || this.reg.last.has(k) || this.keptOrgWords.has(k)) return false;
    // lowercase ordinary words in a name: "von und zu"
    return /^\p{Lu}/u.test(w) || !this.lex.isWord(w);
  }

  /** A name or company as the review shows it: replaced as a name, also where it is an ordinary word. */
  maskText(text: string): string {
    return applyEdits(text, this.edits(text, false, false, 'all'));
  }

  /** The stand-in for one hit, and the genitive s it keeps outside the marks: Müllers → [[Becker]]s. */
  private render(rep: Rep, found: string): { core: string; tail: string } {
    if (rep.kind === 'initials' || rep.kind === 'literal') return { core: rep.to, tail: '' };
    const clean = found.replace(/[­​]/g, '');
    if ((rep.kind === 'first' || rep.kind === 'last') && /s$/i.test(clean) && !/s$/i.test(rep.to) && clean.length > 2) {
      const base = clean.slice(0, -1);
      // Heß takes an apostrophe: Müllers → Heß', not Heßs. Peters is a surname of its own, also next to a Peter.
      const names = rep.kind === 'first' ? this.firstMap : this.lastMap;
      if (names.has(nameKey(base)) && !names.has(nameKey(clean))) return { core: matchCase(rep.to, base), tail: SIBILANT.test(rep.to) ? "'" : clean.slice(-1) };
    }
    return { core: matchCase(rep.to, clean), tail: '' };
  }

  private subInitials?: Set<string>;
  /** Initials of a person in this job, or the substitute given for them. */
  private readonly knownInitials = (s: string): boolean => {
    this.subInitials ??= new Set(this.initialsMap.values());
    return this.initialsMap.has(s) || this.subInitials.has(s);
  };

  private aliasCache?: { first: Map<string, string>; last: Map<string, string> };

  /** Substitutes by the key of every spelling of a name (Øystein, Oystein, ystein), for e-mail local parts. */
  private aliases(): { first: Map<string, string>; last: Map<string, string> } {
    if (this.aliasCache) return this.aliasCache;
    const build = (role: 'first' | 'last', subs: Map<string, string>) => {
      const m = new Map(subs);
      for (const t of this.reg.activeTokens(role)) {
        const to = subs.get(t.key);
        if (!to) continue;
        for (const sp of this.spellingsOf(role, t.text)) if (!m.has(nameKey(sp))) m.set(nameKey(sp), to);
      }
      return m;
    };
    this.aliasCache = { first: build('first', this.firstMap), last: build('last', this.lastMap) };
    return this.aliasCache;
  }

  /** Every spelling seen for a name, plus Ü for UE where a name only came from an address. */
  private spellingsOf(role: 'first' | 'last', text: string): string[] {
    const tok = (role === 'first' ? this.reg.first : this.reg.last).get(nameKey(text));
    const out = new Set<string>(spellings(text));
    for (const v of tok?.variants ?? []) {
      for (const sp of spellings(v)) out.add(sp);
      if (/^[\x00-\x7F]+$/.test(v) && /ae|oe|ue/i.test(v)) out.add(v.replace(/ae/g, 'ä').replace(/oe/g, 'ö').replace(/ue/g, 'ü').replace(/Ae/g, 'Ä').replace(/Oe/g, 'Ö').replace(/Ue/g, 'Ü'));
    }
    return [...out];
  }

  /**
   * van Loon → Moorbach, dos Santos → Opitz, Middendorf-Hüls → Felsberg-Quellmann. The particle goes too: a kept
   * "dos" or "Lo" next to a German substitute reads oddly and still tells where the person comes from.
   * Undefined if a part has no substitute.
   */
  private subSurname(whole: string): string | undefined {
    let ok = true;
    const to = whole.replace(/[\p{L}\p{M}'’]+/gu, (w, at: number) => {
      // a particle is never the last word: "Priya Das" has a surname, "van Loon" a particle
      if (isParticle(w) && at + w.length < whole.length) return '';
      const sub = this.lastMap.get(nameKey(w));
      if (!sub) ok = false;
      return sub ?? w;
    });
    return ok ? to.replace(/\s+/g, ' ').replace(/^[\s-]+/, '').trim() : undefined;
  }

  private distinctCache?: { local: Map<string, string>; domain: Map<string, string>; span: number };

  /**
   * Made-up local parts (person4711) and company words for domains, distinct across every address the scan
   * registered, so two people never share a stand-in address. Built from the register in sorted order, not in
   * the order files are written: write workers come to the same result.
   */
  private distinct() {
    if (this.distinctCache) return this.distinctCache;
    const addrs = [...this.reg.literals.values()].filter((l) => l.type === 'email').map((l) => l.text.toLowerCase()).sort();
    const local = new Map<string, string>();
    const used = new Set<string>();
    // person1000–person9999 while the stand-ins fill at most half of them; one digit more for each tenfold
    const span = localSpan(new Set(addrs).size);
    for (const a of new Set(addrs)) {
      for (let i = 0; ; i++) {
        const t = `person${(hash(`${this.seed}:${a}${i ? `:${i}` : ''}`) % (span * 9)) + span}`;
        if (!used.has(t)) (used.add(t), local.set(a, t));
        if (local.has(a)) break;
      }
    }
    const words = this.lex.data.substitutes.orgWords.map((w) => w.toLowerCase());
    const taken = new Set([...this.orgMap.values()].map((v) => v.toLowerCase()));
    const domain = new Map<string, string>();
    const next = new Map<number, number>();
    for (const label of new Set(addrs.flatMap((a) => splitEmail(a).domain.split('.').slice(0, -1)).sort())) {
      const start = hash(`${this.seed}:domain:${label}`) % words.length;
      let w = '';
      let i = next.get(start) ?? 0;
      while (!w || taken.has(w)) {
        w = `${words[(start + i) % words.length]}${i < words.length ? '' : Math.floor(i / words.length) + 1}`;
        i++;
      }
      next.set(start, i);
      taken.add(w);
      domain.set(label, w);
    }
    return (this.distinctCache = { local, domain, span });
  }

  private mail?: Map<string, string>;

  /** Allocate in a stable order. Initial + surname and aliases on different providers
   * can otherwise collapse into one address, making recovery ambiguous. */
  email(addr: string): string {
    if (!this.mail) {
      const names = [...this.reg.literals.values()].filter((l) => l.type === 'email').map((l) => l.text.toLowerCase()).sort();
      const used = new Set(names);
      this.mail = new Map();
      for (const a of names) {
        let to = this.renderEmail(a);
        if (to !== a && used.has(to)) {
          const { domain } = splitEmail(to);
          const local = this.distinct().local.get(a)!;
          to = `${local}@${domain}`;
          for (let n = 2; used.has(to); n++) to = `${local}-${n}@${domain}`;
        }
        this.mail.set(a, to);
        used.add(to);
      }
    }
    return this.mail.get(addr.toLowerCase()) ?? this.renderEmail(addr);
  }

  private renderEmail(addr: string): string {
    const { local, domain } = splitEmail(addr);
    // example.com, *.test: made up already; .example is what this masker writes
    if (RESERVED_DOMAIN.test(domain)) return addr;
    const g = this.opts.groups;
    let newLocal = local;
    if (g.person && !this.lex.isRoleMailbox(local)) {
      const alias = this.aliases();
      let unknown = false;
      const sub = (w: string) => {
        const k = nameKey(w);
        const to = alias.first.get(k) ?? alias.last.get(k) ?? this.customMap.get(k);
        if (to) return matchCase(asciiName(to), w);
        // mmueller: initial + surname; the initial is the stand-in's, never the real one
        const rest = w.length > 3 ? alias.last.get(nameKey(w.slice(1))) : undefined;
        if (rest) return matchCase(`${this.initialFor(w.charAt(0), w.slice(1))}${asciiName(rest)}`, w);
        if (w) unknown = true;
        return w;
      };
      // words at even places, separators between: bryan . dos - santos
      const parts = local.split(/([^\p{L}]+)/u);
      const joined = new Set<number>();
      // hans-peter.mueller: a double first name is one name
      for (let i = 0; i + 2 < parts.length; i += 2) {
        if (parts[i + 1] !== '-') continue;
        const to = alias.first.get(nameKey(`${parts[i]}${parts[i + 2]}`)) ?? alias.first.get(nameKey(`${parts[i]}-${parts[i + 2]}`));
        if (to) joined.add(i), (parts[i] = matchCase(asciiName(to).toLowerCase().replace(/[^a-z]+/g, '-'), parts[i]!)), (parts[i + 1] = parts[i + 2] = '');
      }
      for (let i = 0; i < parts.length; i += 2) {
        if (joined.has(i)) continue;
        // z.bartels: a single letter before a surname is the first initial; it becomes the stand-in's
        if (parts[i]!.length === 1 && /\p{L}/u.test(parts[i]!) && i + 2 < parts.length && alias.last.has(nameKey(parts[i + 2]!))) {
          parts[i] = matchCase(this.initialFor(parts[i]!, parts[i + 2]!), parts[i]!);
          continue;
        }
        // the particle goes with the surname, as in names: bryan.dos-santos → bertram.opitz
        if (isParticle(parts[i]!) && i + 2 < parts.length && alias.last.has(nameKey(parts[i + 2]!))) {
          parts[i] = parts[i + 1] = '';
          continue;
        }
        parts[i] = sub(parts[i]!);
      }
      newLocal = parts.join('');
      // an unknown local part may still be a name: replace it with a neutral token
      if (unknown || newLocal === local || /[^a-zA-Z._-]/.test(local) || this.opts.style === 'placeholder') {
        const d = this.distinct();
        newLocal = d.local.get(addr.toLowerCase()) ?? `person${(hash(`${this.seed}:${local.toLowerCase()}`) % (d.span * 9)) + d.span}`;
      }
    }
    let newDomain = domain;
    if (this.lex.isFreemail(domain)) newDomain = 'mail.example';
    else if (g.org) {
      const labels = domainLabels(domain);
      const name = labels.length - 1;
      const keep = labels.map((label, i) => {
        // helix-logistik, wolf-it: companies and people the text names get their stand-ins
        const to = label
          .split('-')
          .map((p) => (this.orgMap.get(nameKey(p)) ?? this.customMap.get(nameKey(p)) ?? (g.person ? this.lastMap.get(nameKey(p)) : undefined) ?? p).toLowerCase())
          .join('-');
        // the company's own label always goes, also when the text never names the company: a made-up one,
        // the same for the same domain; products and tools on the never-mask list stay (atlassian.net)
        if (i !== name || to !== label || this.lex.isNeverMask(label) || this.lex.isNeverMask(domain)) return to;
        return this.distinct().domain.get(label.toLowerCase()) ?? this.lex.data.substitutes.orgWords[hash(`${this.seed}:domain:${label.toLowerCase()}`) % this.lex.data.substitutes.orgWords.length]!.toLowerCase();
      });
      newDomain = `${keep.map(asciiName).join('.')}.example`;
    } else if (g.person) {
      // Companies stay, people do not: a domain named after a person (annamueller.de, thomas-hartmann.com,
      // hartmann-consulting.de) gets their stand-in's name, as the same words get it in the text
      let changed = false;
      const labels = domainLabels(domain).map((label) => {
        const edits = this.edits(label).filter((e) => e.group === 'person' && /^[\p{L}\p{N} .'’-]+$/u.test(e.text));
        if (!edits.length) return label;
        changed = true;
        return asciiName(applyEdits(label, edits)).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      });
      if (changed) newDomain = `${labels.join('.')}.example`;
    }
    // Even when the user keeps company names, the copy must never route mail to a real
    // mailbox. The reserved suffix also makes a second pass stable.
    if (g.person && newDomain === domain) newDomain = domain.replace(/\.[^.]+$/, '.example');
    return `${newLocal}@${newDomain}`;
  }

  private pairsByLast?: Map<string, PairEntry[]>;

  /** The first letter of the stand-in for the person with this initial and surname; a made-up letter otherwise. */
  private initialFor(letter: string, surname: string): string {
    if (!this.pairsByLast) {
      this.pairsByLast = new Map();
      for (const p of this.reg.pairs.values()) for (const k of new Set([nameKey(p.last), nameKey(p.lastFull)])) this.pairsByLast.set(k, [...(this.pairsByLast.get(k) ?? []), p]);
    }
    const p = this.pairsByLast.get(nameKey(surname))?.find((q) => nameKey(q.first).charAt(0) === nameKey(letter));
    const f = p && this.firstMap.get(nameKey(p.first));
    if (f) return asciiName(f).charAt(0).toLowerCase();
    return 'abdefghjklmnprstw'.charAt(hash(`${this.seed}:ini:${letter}:${nameKey(surname)}`) % 17);
  }

  // ---- restore --------------------------------------------------------------------------------------------------

  restoreEntries(): RestoreEntry[] {
    const out: RestoreEntry[] = [];
    if (this.opts.style === 'realistic') {
      for (const t of this.reg.activeTokens('first')) {
        const s = this.firstMap.get(t.key);
        if (s && s !== t.text) out.push({ type: 'first', original: t.text, substitute: s });
      }
      // van der Berg → Moorbach: the stand-in brings back the particles, unless someone is called plain Berg
      const plain = new Set([...this.reg.pairs.values()].filter((p) => nameKey(p.lastFull) === nameKey(p.last)).map((p) => nameKey(p.last)));
      const withParticles = new Map<string, string>();
      for (const whole of this.reg.phrases.values()) {
        const core = whole.split(/[\s-]+/).filter((w, i, all) => i === all.length - 1 || !isParticle(w));
        if (core.length === 1 && !plain.has(nameKey(core[0]!))) withParticles.set(nameKey(core[0]!), whole);
        // Weiser-Bolz → Heinze-Kraus: a stand-in of its own
        else if (core.length > 1) {
          const s = this.subSurname(whole);
          if (s) out.push({ type: 'last', original: whole, substitute: s });
        }
      }
      for (const t of this.reg.activeTokens('last')) {
        const s = this.lastMap.get(t.key);
        if (s) out.push({ type: 'last', original: withParticles.get(t.key) ?? t.text, substitute: s });
      }
      // whole names as the masked files write them: the initial and the login come back with the surname
      const login = (first: string, last: string, initial: boolean) =>
        `${initial ? asciiName(first).toLowerCase().charAt(0) : asciiName(first).toLowerCase()}${asciiName(last.replace(/[\s'’-]+/g, '')).toLowerCase()}`;
      for (const p of this.reg.pairs.values()) {
        const f = this.firstMap.get(nameKey(p.first));
        const l = this.lastMap.get(nameKey(p.last));
        if (!f || !l || p.decision === 'keep') continue;
        const sub = this.subSurname(p.lastFull) ?? l;
        // the spelling the tokens settled on: Müller, not the Mueller of the mail address the pair was first seen in
        const first = this.reg.first.get(nameKey(p.first))?.text ?? p.first;
        const last = nameKey(p.lastFull) === nameKey(p.last) ? (this.reg.last.get(nameKey(p.last))?.text ?? p.last) : p.lastFull;
        const core = last.split(/[\s-]+/).filter((w, i, all) => i === all.length - 1 || !isParticle(w)).join('');
        out.push(
          { type: 'name', original: `${first} ${last}`, substitute: `${f} ${sub}` },
          { type: 'name', original: `${first.charAt(0)}. ${last}`, substitute: `${f.charAt(0)}. ${sub}` },
          { type: 'name', original: `${last}, ${first.charAt(0)}.`, substitute: `${sub}, ${f.charAt(0)}.` },
          { type: 'name', original: login(first, core, true), substitute: login(f, sub, true) },
          { type: 'name', original: login(first, core, false), substitute: login(f, sub, false) },
          ...['.', '_'].map((sep) => ({ type: 'name' as const, original: `${login(first, '', false)}${sep}${login(core, '', false)}`, substitute: `${login(f, '', false)}${sep}${login(sub, '', false)}` })),
        );
      }
    } else {
      const seen = new Set<string>();
      for (const [key, p] of this.reg.pairs) {
        const s = this.placeholderOf.get(`pair:${key}`);
        if (s && p.decision !== 'keep') {
          seen.add(s);
          out.push({ type: 'name', original: `${p.first} ${p.lastFull}`, substitute: s });
        }
      }
      for (const [k, s] of this.lastMap) if (!seen.has(s)) out.push({ type: 'last', original: this.reg.last.get(k)!.text, substitute: s });
      for (const [k, s] of this.firstMap) if (!seen.has(s)) out.push({ type: 'first', original: this.reg.first.get(k)!.text, substitute: s });
    }
    // [[Org_001]] stands for the whole name, Helix Logistik GmbH; a realistic stand-in for one word of it
    const orgSubs = new Set<string>();
    for (const org of this.reg.activeOrgs()) for (const d of org.distinctive) {
      const s = this.orgMap.get(nameKey(d));
      if (s && !orgSubs.has(s)) (orgSubs.add(s), out.push({ type: 'org', original: this.opts.style === 'placeholder' ? org.name : d, substitute: s }));
    }
    const streetSubs = new Set<string>();
    for (const lit of this.reg.literals.values()) {
      if (lit.type !== 'address' || !lit.street) continue;
      const base = streetBase(lit.street);
      const s = this.streetMap.get(nameKey(base));
      if (s && !streetSubs.has(s)) (streetSubs.add(s), out.push({ type: 'street', original: base, substitute: s }));
    }
    for (const w of this.opts.customWords) {
      const s = this.customMap.get(nameKey(w));
      if (s) out.push({ type: 'custom', original: w, substitute: s });
    }
    for (const lit of this.reg.literals.values()) {
      if (lit.type !== 'email') continue;
      const s = this.email(lit.text);
      if (s !== lit.text) out.push({ type: 'email', original: lit.text, substitute: s });
    }
    for (const [ini, s] of this.initialsMap) if (s !== ini) out.push({ type: 'initials', original: ini, substitute: s });
    // one original per stand-in: the first, most specific entry wins
    const seen = new Set<string>();
    return out.filter((e) => e.original !== e.substitute && !seen.has(`${e.type === 'initials'}${e.substitute.toLowerCase()}`) && !!seen.add(`${e.type === 'initials'}${e.substitute.toLowerCase()}`));
  }
}

/** The lowest stand-in number for a job with this many addresses: 1000, then 10000 once 4,500 would be taken. */
function localSpan(n: number): number {
  let span = 1000;
  while (n * 2 > span * 9) span *= 10;
  return span;
}

/** Names that end in an s sound take an apostrophe genitive: Kloß', Papadakis', Marx' */
const SIBILANT = /(?:s|ß|x|z|ce)$/i;


const LINK_STAND_IN = 'https://link.example/';

/** A run of non-space characters with a %XX escape in it: a link target, or part of one. */
const ESCAPED_TOKEN = /[^\s<>"']*%[0-9A-Fa-f]{2}[^\s<>"']*/g;

/** Whether a range of sorted, disjoint ranges overlaps [at.start, at.end). */
function overlaps(sorted: { start: number; end: number }[], at: { start: number; end: number }): boolean {
  let lo = 0;
  let hi = sorted.length;
  // the first range that ends after at.start
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.end <= at.start) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo]!.start < at.end;
}

/** The text with every edit's range blanked out (\u0001), built in one pass: a segment can hold thousands of phones. */
function blank(text: string, sorted: Edit[]): string {
  const parts: string[] = [];
  let at = 0;
  for (const e of sorted) {
    if (e.end <= at) continue;
    const from = Math.max(at, e.start);
    parts.push(text.slice(at, from), '\u0001'.repeat(e.end - from));
    at = e.end;
  }
  parts.push(text.slice(at));
  return parts.join('');
}

/** Neighbouring marks separated only by spaces become one: [[Jonas]] [[Becker]] → [[Jonas Becker]]. */
function mergeMarks(text: string, edits: (Edit & { core?: string; tail?: string })[]): Edit[] {
  const out: (Edit & { core?: string; tail?: string })[] = [];
  for (const e of edits) {
    const prev = out[out.length - 1];
    if (prev?.core !== undefined && !prev.tail && e.core !== undefined && /^[ \u00A0]+$/.test(text.slice(prev.end, e.start))) {
      const core = prev.core + text.slice(prev.end, e.start) + e.core;
      out[out.length - 1] = { start: prev.start, end: e.end, text: `[[${core}]]${e.tail}`, core, tail: e.tail, group: prev.group };
    } else out.push(e);
  }
  return out.map(({ start, end, text, group }) => ({ start, end, text, group }));
}

/**
 * The model marked this place as a person or a company: a mark covers the hit. Either label counts, as the model
 * sometimes reads a person's surname in a company name as the company, and the other way round.
 */
function marked(marks: ModelMark[] | 'all' | undefined, start: number, end: number, tentative = false): boolean {
  return marks === 'all' || !!marks?.some((m) => (!m.tentative || tentative) && m.start <= start && end <= m.end);
}
