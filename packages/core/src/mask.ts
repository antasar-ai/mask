// Pass 2: context-free replacement. Two global name maps, one company map, fixed rules for the rest.

import { cueValue, fieldCue, trackerIdField } from './detect/cues.ts';
import { isParticle } from './detect/names.ts';
import { findPatterns, splitEmail } from './detect/patterns.ts';
import { monthsInDates } from './detect/scan.ts';
import type { Lexicon } from './lexicon.ts';
import { PLACEHOLDER_GROUP, type Register } from './register.ts';
import { leakMatcher, type SweepMatchers } from './sweep.ts';
import { fold, Matcher, type Hit } from './text/matcher.ts';
import { dropSpecial, foldUmlauts, matchCase, nameKey, spellings, stripDiacritics } from './text/normalize.ts';
import { applyEdits, type Edit, type MaskGroup, type Rewrite } from './types.ts';

export interface MaskOptions {
  groups: Record<MaskGroup, boolean>;
  style: 'realistic' | 'placeholder';
  keepFirstNames: boolean;
  /** Words the user wants masked everywhere (project codenames). */
  customWords: string[];
  /** Wrap stand-in names, companies and streets in running text and table cells: [[Jonas Becker]]. */
  mark?: boolean;
}

/** Segments whose stand-ins get [[ ]] marks: text a reader or an AI reads. Mail headers, file names, attributes,
 * document properties and PDF text stay unmarked, so addresses, links and page layout keep working. */
const MARKED_SEGMENTS = new Set(['paragraph', 'cell', 'subject', 'json-value', 'text']);
const MARKED_KINDS = new Set(['name', 'first', 'last', 'org', 'street', 'custom']);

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
  /** Initials that are also an abbreviation (KG, ML): only in brackets, alone in a cell, or before a colon at a line start. */
  strict?: boolean;
}

// "die Mark", "im Ernst", "eine Art", "5 Mark": the word is not a name here.
const NEGATIVE_CUES = new Set([
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'eines', 'kein', 'keine', 'keinen', 'keinem', 'keiner',
  'mein', 'meine', 'dein', 'deine', 'sein', 'seine', 'ihr', 'ihre', 'unser', 'unsere', 'euer', 'eure', 'dieser', 'diese', 'dieses', 'diesen', 'jeder', 'jede', 'jedes', 'jeden',
  'im', 'am', 'vom', 'zum', 'zur', 'beim', 'ins', 'ans', 'aufs', 'durchs', 'fürs', 'ums', 'welche', 'welcher', 'welches', 'viel', 'viele', 'wenig', 'mehr',
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'its', 'our', 'their', 'some', 'any', 'no', 'every', 'each',
]);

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
  private placeholderOf = new Map<string, string>(); // token key → Person_001
  private seed: number;
  private leakCache?: Matcher<string>;

  constructor(reg: Register, opts: MaskOptions, seed: string, previous?: RestoreEntry[]) {
    this.reg = reg;
    this.lex = reg.lex;
    this.opts = opts;
    this.seed = hash(seed);
    this.assign(previous ?? []);
    this.matcher = new Matcher(this.patterns());
    this.protector = new Matcher(this.lex.neverPhrases.map((t) => ({ text: t, caseSensitive: false, value: t })));
  }

  /** What the raw sweep searches for in written files: built once per masker, so it follows decisions and groups. */
  get sweep(): SweepMatchers {
    this.leakCache ??= leakMatcher(this.reg, this.opts.groups);
    return { leaks: this.leakCache, protector: this.protector };
  }

  // ---- substitutes ------------------------------------------------------------------------------------------

  private assign(previous: RestoreEntry[]) {
    const pools = this.lex.data.substitutes;
    const used = new Set<string>();
    // never hand out a word that occurs as a name or company in this job
    for (const m of [this.reg.first, this.reg.last]) for (const k of m.keys()) used.add(k);
    for (const o of this.reg.orgs.values()) for (const d of o.distinctive) used.add(nameKey(d));
    const prev = new Map(previous.map((e) => [`${e.type}:${nameKey(e.original)}`, e.substitute]));
    for (const e of previous) used.add(nameKey(e.substitute));

    const pick = (pool: string[], salt: string, key: string, type: RestoreEntry['type']): string => {
      const p = prev.get(`${type}:${key}`);
      if (p) return p;
      const start = hash(`${this.seed}:${salt}:${key}`) % Math.max(1, pool.length);
      for (let i = 0; i < pool.length; i++) {
        const c = pool[(start + i) % pool.length]!;
        if (!used.has(nameKey(c))) {
          used.add(nameKey(c));
          return c;
        }
      }
      // pool exhausted: join two entries
      for (let i = 0; ; i++) {
        const c = `${pool[(start + i) % pool.length]}-${pool[(start + 7 * i + 3) % pool.length]}`;
        if (!used.has(nameKey(c))) {
          used.add(nameKey(c));
          return c;
        }
      }
    };

    const firsts = this.reg.activeTokens('first').sort((a, b) => a.key.localeCompare(b.key));
    const lasts = this.reg.activeTokens('last').sort((a, b) => a.key.localeCompare(b.key));
    if (this.opts.style === 'placeholder') {
      let n = 0;
      const ph = (k: string) => {
        let v = this.placeholderOf.get(k);
        if (!v) this.placeholderOf.set(k, (v = `Person_${String(++n).padStart(3, '0')}`));
        return v;
      };
      for (const p of [...this.reg.pairs.values()].sort((a, b) => b.mentions - a.mentions)) {
        const v = ph(`last:${nameKey(p.last)}`);
        if (!this.placeholderOf.has(`first:${nameKey(p.first)}`)) this.placeholderOf.set(`first:${nameKey(p.first)}`, v);
      }
      for (const t of firsts) this.firstMap.set(t.key, ph(`first:${t.key}`));
      for (const t of lasts) this.lastMap.set(t.key, ph(`last:${t.key}`));
    } else {
      for (const t of firsts) {
        const g = t.gender === 'm' || t.gender === 'f' ? t.gender : hash(t.key) % 2 ? 'm' : 'f';
        this.firstMap.set(t.key, this.opts.keepFirstNames ? t.text : pick(pools.firstNames[g], 'first', t.key, 'first'));
      }
      for (const t of lasts) this.lastMap.set(t.key, pick(pools.surnames, 'last', t.key, 'last'));
    }
    let o = 0;
    for (const org of this.reg.activeOrgs().sort((a, b) => a.key.localeCompare(b.key))) {
      o++;
      for (const d of org.distinctive) {
        const k = nameKey(d);
        if (!this.orgMap.has(k)) this.orgMap.set(k, this.opts.style === 'placeholder' ? `Org_${String(o).padStart(3, '0')}` : pick(pools.orgWords, 'org', k, 'org'));
      }
    }
    let a = 0;
    for (const lit of this.reg.literals.values()) {
      if (lit.type !== 'address' || !lit.street || lit.decision === 'keep') continue;
      const k = nameKey(streetBase(lit.street));
      if (!this.streetMap.has(k)) this.streetMap.set(k, this.opts.style === 'placeholder' ? `Address_${String(++a).padStart(3, '0')}` : pick(pools.streets, 'street', k, 'street'));
    }
    // initials: from each person's substitute, else a stable made-up pair of letters
    if (this.opts.groups.person && this.opts.style === 'realistic') {
      const taken = new Set<string>([...ABBREVIATIONS, ...this.reg.initials]);
      const strictOk = (ini: string) => !ABBREVIATIONS.has(ini) || this.reg.initials.has(ini) || STRICT_OK.has(ini);
      for (const p of this.reg.pairs.values()) {
        const core = p.lastFull.split(/\s+/).find((w) => /^\p{Lu}/u.test(w)) ?? p.last;
        taken.add(`${p.first.charAt(0)}${core.charAt(0)}`.toUpperCase());
      }
      const fromPairs = new Map<string, string>();
      for (const p of [...this.reg.pairs.values()].sort((a, b) => b.mentions - a.mentions)) {
        const core = p.lastFull.split(/\s+/).find((w) => /^\p{Lu}/u.test(w)) ?? p.last;
        const ini = `${p.first.charAt(0)}${core.charAt(0)}`.toUpperCase();
        const f = this.firstMap.get(nameKey(p.first));
        const l = this.lastMap.get(nameKey(p.last));
        if (!f || !l || !strictOk(ini) || fromPairs.has(ini)) continue;
        fromPairs.set(ini, `${f.charAt(0)}${l.charAt(0)}`.toUpperCase());
      }
      for (const ini of new Set([...fromPairs.keys(), ...this.reg.initials])) {
        if (!strictOk(ini)) continue;
        // a follow-up job keeps the substitute of the restore file it was given
        const before = previous.find((e) => e.type === 'initials' && e.original === ini)?.substitute;
        let to = before && !taken.has(before) ? before : fromPairs.get(ini);
        // a substitute must not be anyone's real initials, or masking twice would change it again
        if (!to || to === ini || taken.has(to)) {
          const A = 'BDFGHKLMNPRSTVWZ';
          for (let i = 0; ; i++) {
            const h = hash(`${this.seed}:ini:${ini}:${i}`);
            to = Array.from({ length: ini.length }, (_, k) => A[(h >>> (k * 5)) % A.length]).join('');
            if (to !== ini && !taken.has(to)) break;
          }
        }
        taken.add(to);
        this.initialsMap.set(ini, to);
      }
    }
    let c = 0;
    for (const w of this.opts.customWords) {
      const k = nameKey(w);
      if (k && !this.customMap.has(k)) this.customMap.set(k, this.opts.style === 'placeholder' ? `Project_${String(++c).padStart(3, '0')}` : pick(pools.codenames, 'custom', k, 'custom'));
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
        const l = this.lastMap.get(nameKey(p.last));
        if (!f || !l) continue;
        const subFull = this.subSurname(p.lastFull) ?? l;
        const to = placeholder ? l : `${f} ${subFull}`;
        for (const fs of this.spellingsOf('first', p.first))
          for (const ls of this.spellingsOf('last', p.last)) {
            add([`${fs} ${ls}`], { kind: 'name', to: placeholder ? l : `${f} ${l}`, ambiguous: false });
            add([`${fs.charAt(0)}. ${ls}`], { kind: 'name', to: placeholder ? l : `${f.charAt(0)}. ${l}`, ambiguous: false });
            add([`${ls}, ${fs}`], { kind: 'name', to: placeholder ? l : `${l}, ${f}`, ambiguous: false });
            add([`${ls}, ${fs.charAt(0)}.`], { kind: 'name', to: placeholder ? l : `${l}, ${f.charAt(0)}.`, ambiguous: false });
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
          }
        }
        add([`${p.first} ${p.lastFull}`, `${p.lastFull}, ${p.first}`], { kind: 'name', to: placeholder ? l : to, ambiguous: false });
      }
      for (const t of this.reg.activeTokens('first')) {
        const to = this.firstMap.get(t.key);
        if (!to || to === t.text) continue;
        add(withGenitive(this.spellingsOf('first', t.text)), { kind: 'first', to, ambiguous: t.ambiguous });
      }
      // a company written exactly so wins over a derived spelling of a surname: Kahler IT AG and Anselm Kähler
      const orgWords = g.org ? new Set(this.reg.activeOrgs().flatMap((o) => o.distinctive.map((d) => d.toLowerCase()))) : new Set<string>();
      for (const t of this.reg.activeTokens('last')) {
        const to = this.lastMap.get(t.key);
        if (!to) continue;
        const own = t.text.toLowerCase();
        const forms = this.spellingsOf('last', t.text).filter((sp) => sp.toLowerCase() === own || !orgWords.has(sp.toLowerCase()));
        add(withGenitive(forms), { kind: 'last', to, ambiguous: t.ambiguous });
      }
      for (const whole of this.reg.phrases.values()) {
        // the particles go with the name: van den Berg → Moorbach
        const to = this.subSurname(whole);
        if (!to) continue;
        if (!placeholder) add(withGenitive(spellings(whole)), { kind: 'last', to, ambiguous: false });
        else add(spellings(whole), { kind: 'last', to: this.lastMap.get(nameKey(whole.split(/[\s-]+/).pop()!))!, ambiguous: false });
      }
      for (const [ini, to] of this.initialsMap) out.push({ text: ini, caseSensitive: true, value: { kind: 'initials', to, ambiguous: false, strict: ABBREVIATIONS.has(ini) } });
    }
    if (g.org) {
      for (const org of this.reg.activeOrgs()) {
        const sub = (s: string) =>
          this.opts.style === 'placeholder'
            ? (this.orgMap.get(nameKey(org.distinctive[0]!)) ?? 'Org')
            : s.replace(/[\p{L}\p{N}&'’.]+/gu, (w) => this.orgMap.get(nameKey(w)) ?? w);
        add([org.name], { kind: 'org', to: sub(org.name), ambiguous: false });
        const bare = org.legalForm ? org.name.slice(0, org.name.lastIndexOf(org.legalForm)).trim() : org.name;
        if (bare && bare !== org.name) add(spellings(bare), { kind: 'org', to: sub(bare), ambiguous: false });
        for (const d of org.distinctive) {
          const to = this.orgMap.get(nameKey(d));
          if (!to) continue;
          if (d.length < 3) continue;
          // a frequent word (Plateau, Delta) alone is replaced as written and not after an article: "mit Plateau",
          // "(Plateau)" are the company, "das Plateau" is not; a rare one (Zeta) everywhere
          const common = this.lex.isCommonWord(d) && !this.lex.isLexiconName(d);
          add(common ? [d] : spellings(d), { kind: 'org', to, ambiguous: common });
        }
        for (const dom of org.domains) {
          const label = dom.split('.').slice(0, -1).join('.');
          const parts = label.split('.').pop()!;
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
        add(streetVariants(base), { kind: 'street', to, ambiguous: false });
      }
    }
    return out;
  }

  // ---- rewriting ----------------------------------------------------------------------------------------------

  /** The Rewrite handed to format handlers in write mode. */
  readonly rewrite: Rewrite = (seg) => {
    const whole = this.cellPlaceholder(seg.text, seg.ctx.kind, seg.ctx.field);
    if (whole) return [whole];
    const { kind, valueType, limits } = seg.ctx;
    const mark = !!this.opts.mark && MARKED_SEGMENTS.has(kind) && (!valueType || valueType === 'string') && !limits?.maxLength;
    const edits = this.edits(seg.text, mark);
    return edits.length ? edits : undefined;
  };

  /** A value under a staff-number, phone, birth-date or IBAN header, or a Jira/DevOps user ID field, is replaced whole. */
  private cellPlaceholder(text: string, kind: string, field: string | undefined): Edit | undefined {
    if (!field || (kind !== 'cell' && kind !== 'json-value' && kind !== 'attribute')) return undefined;
    const g = this.opts.groups;
    const cue = fieldCue(field);
    const type = cue && cueValue(cue, text) ? cue : kind === 'json-value' && trackerIdField(field, text) ? 'id' : undefined;
    if (!type || !g[PLACEHOLDER_GROUP[type]!]) return undefined;
    const start = text.length - text.trimStart().length;
    return { start, end: text.trimEnd().length, text: `[${type}]` };
  }

  /** Where the stand-ins go; with mark, names and companies come out as [[Jonas Becker]]. */
  edits(text: string, mark = false): Edit[] {
    if (!text || !/\p{L}|\d/u.test(text)) return [];
    const g = this.opts.groups;
    const fixed: Edit[] = [];
    for (const h of findPatterns(text)) {
      if (h.type === 'email') {
        if (!g.person && !g.org) continue;
        const to = this.email(h.text);
        if (to !== h.text) fixed.push({ start: h.start, end: h.end, text: to });
      } else if (h.type === 'phone' && g.person) fixed.push({ start: h.start, end: h.end, text: '[phone]' });
      else if ((h.type === 'iban' || h.type === 'id' || h.type === 'secret') && g.ids) fixed.push({ start: h.start, end: h.end, text: `[${h.type}]` });
    }
    if (g.amount) fixed.push(...amountEdits(text));
    const folded = fold(text);
    const kept = this.protector.size ? this.protector.find(text, folded) : [];
    // names are searched with emails, phones and IDs blanked out, so a longer name pattern that runs into one
    // ("Kahler, anselm" in "Kahler, anselm.kaehler@…") cannot hide the name before it
    let scan = text;
    for (const f of fixed) scan = scan.slice(0, f.start) + '\u0001'.repeat(f.end - f.start) + scan.slice(f.end);
    let months: Set<number> | undefined;
    const hits = this.matcher
      .find(scan, scan === text ? folded : fold(scan))
      // "Live" may be someone's name, but not in "Go-Live"
      .filter((h) => !kept.some((k) => k.start <= h.start && h.end <= k.end))
      // a literal number is not part of a longer number: 471100 in 14711009
      .filter((h) => h.pattern.value.kind !== 'literal' || (!/[\p{L}\p{N}]/u.test(text[h.start - 1] ?? '') && !/[\p{L}\p{N}]/u.test(text[h.end] ?? '')))
      // "Jan" in 25/Jan/26 is a month
      .filter((h) => (h.pattern.value.kind !== 'first' && h.pattern.value.kind !== 'last') || h.end - h.start > 4 || !(months ??= monthsInDates(text)).has(h.start))
      .filter((h) =>
        h.pattern.value.kind === 'initials'
          ? h.pattern.value.strict
            ? readsAsInitialsStrict(text, h.start, h.end, this.knownInitials)
            : readsAsInitials(text, h.start, h.end)
          : !h.pattern.value.ambiguous || this.readsAsName(text, h),
      );
    const edits: (Edit & { core?: string; tail?: string })[] = [];
    const all = fixed.sort((a, b) => a.start - b.start);
    // fixed edits win over name hits that overlap them
    for (const h of hits) {
      if (all.some((f) => f.start < h.end && h.start < f.end)) continue;
      const rep = h.pattern.value;
      const { core, tail } = this.render(rep, text.slice(h.start, h.end));
      // already marked (a masked file masked again): no second pair of brackets
      const marked = mark && this.opts.style === 'realistic' && MARKED_KINDS.has(rep.kind) && !(text.startsWith('[[', h.start - 2) && text.startsWith(']]', h.end));
      edits.push(marked ? { start: h.start, end: h.end, text: `[[${core}]]${tail}`, core, tail } : { start: h.start, end: h.end, text: core + tail });
    }
    const out = [...edits, ...all].sort((a, b) => a.start - b.start).filter((e, i, arr) => i === 0 || e.start >= arr[i - 1]!.end);
    return mark ? mergeMarks(text, out) : out;
  }

  maskText(text: string): string {
    return applyEdits(text, this.edits(text));
  }

  /** The stand-in for one hit, and the genitive s it keeps outside the marks: Müllers → [[Becker]]s. */
  private render(rep: Rep, found: string): { core: string; tail: string } {
    if (rep.kind === 'initials' || rep.kind === 'literal') return { core: rep.to, tail: '' };
    const clean = found.replace(/[­​]/g, '');
    if ((rep.kind === 'first' || rep.kind === 'last') && /s$/i.test(clean) && !/s$/i.test(rep.to) && clean.length > 2) {
      const base = clean.slice(0, -1);
      if (this.firstMap.has(nameKey(base)) || this.lastMap.has(nameKey(base))) return { core: matchCase(rep.to, base), tail: clean.slice(-1) };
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

  private readsAsName(text: string, h: Hit<Rep>): boolean {
    const before = text.slice(Math.max(0, h.start - 30), h.start);
    const m = /([\p{L}\p{N}]+)[\s ]*$/u.exec(before);
    if (!m) return true;
    const prev = m[1]!.toLowerCase();
    if (/^\d+$/.test(prev)) return false;
    return !NEGATIVE_CUES.has(prev);
  }

  /** anna.schmidt@helix-logistik.de → lea.hoffmann@corvana-logistik.example */
  email(addr: string): string {
    const { local, domain } = splitEmail(addr);
    if (/\.example$/i.test(domain) || /^(?:mail|example)\.example$/i.test(domain)) return addr;
    const g = this.opts.groups;
    let newLocal = local;
    if (g.person && !this.lex.isRoleMailbox(local)) {
      const alias = this.aliases();
      const sub = (w: string) => {
        const k = nameKey(w);
        const to = alias.first.get(k) ?? alias.last.get(k) ?? this.customMap.get(k);
        if (to) return matchCase(asciiName(to), w);
        // mmueller: initial + surname
        const rest = w.length > 3 ? alias.last.get(nameKey(w.slice(1))) : undefined;
        if (rest) return matchCase(`${w.charAt(0)}${asciiName(rest)}`, w);
        return w;
      };
      // words at even places, separators between: bryan . dos - santos
      const parts = local.split(/([^\p{L}]+)/u);
      for (let i = 0; i < parts.length; i += 2) {
        // the particle goes with the surname, as in names: bryan.dos-santos → bertram.opitz
        if (isParticle(parts[i]!) && i + 2 < parts.length && alias.last.has(nameKey(parts[i + 2]!))) {
          parts[i] = parts[i + 1] = '';
          continue;
        }
        parts[i] = sub(parts[i]!);
      }
      newLocal = parts.join('');
      // an unknown local part may still be a name: replace it with a neutral token
      if (newLocal === local && !this.lex.isRoleMailbox(local) && /[a-z]{3,}/i.test(local)) newLocal = `person${(hash(`${this.seed}:${local.toLowerCase()}`) % 9000) + 1000}`;
    }
    let newDomain = domain;
    if (this.lex.isFreemail(domain)) newDomain = 'mail.example';
    else if (g.org) {
      const labels = domain.split('.');
      const tld = labels.length > 2 && /^(co|com|org|net|gv|ac)$/.test(labels[labels.length - 2]!) ? 2 : 1;
      const keep = labels.slice(0, -tld).map((label) =>
        label
          .split('-')
          .map((p) => (this.orgMap.get(nameKey(p)) ?? this.customMap.get(nameKey(p)) ?? p).toLowerCase())
          .join('-'),
      );
      newDomain = `${keep.map(asciiName).join('.')}.example`;
    }
    return `${newLocal}@${newDomain}`;
  }

  // ---- restore --------------------------------------------------------------------------------------------------

  restoreEntries(): RestoreEntry[] {
    const out: RestoreEntry[] = [];
    if (this.opts.style === 'realistic') {
      for (const t of this.reg.activeTokens('first')) {
        const s = this.firstMap.get(t.key);
        if (s && s !== t.text) out.push({ type: 'first', original: t.text, substitute: s });
      }
      for (const t of this.reg.activeTokens('last')) {
        const s = this.lastMap.get(t.key);
        if (s) out.push({ type: 'last', original: t.text, substitute: s });
      }
    } else {
      // Person_001 → the most frequent full name behind it
      const seen = new Set<string>();
      for (const p of [...this.reg.pairs.values()].sort((a, b) => b.mentions - a.mentions)) {
        const s = this.lastMap.get(nameKey(p.last));
        if (s && !seen.has(s)) {
          seen.add(s);
          out.push({ type: 'name', original: `${p.first} ${p.last}`, substitute: s });
        }
      }
      for (const [k, s] of this.lastMap) if (!seen.has(s)) (seen.add(s), out.push({ type: 'last', original: this.reg.last.get(k)!.text, substitute: s }));
    }
    for (const org of this.reg.activeOrgs()) for (const d of org.distinctive) {
      const s = this.orgMap.get(nameKey(d));
      if (s && !out.some((e) => e.type === 'org' && e.substitute === s)) out.push({ type: 'org', original: d, substitute: s });
    }
    for (const lit of this.reg.literals.values()) {
      if (lit.type !== 'address' || !lit.street) continue;
      const base = streetBase(lit.street);
      const s = this.streetMap.get(nameKey(base));
      if (s && !out.some((e) => e.type === 'street' && e.substitute === s)) out.push({ type: 'street', original: base, substitute: s });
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
    return out;
  }
}

// Two- to four-letter words that are not someone's initials.
const ABBREVIATIONS = new Set(
  'AG SE KG UG OG EU UK US USA DE AT CH FR IT NL PL ES BE LU DK NO FI CZ HU PT GR IE HR QA PM PO SM BA BI UI UX DB ID IP OS PC PR IR CR CC BCC VG LG MFG BG KW CW FY OK NA TBD FYI ASAP ETA KPI SLA API SAP ERP CRM CEO CFO CTO CIO COO CISO PMO TPL SPOC RACI MVP POC POV ROI TCO EUR CHF USD GBP AM TV AI ML VM VPN SSO MFA AD AAD DNS SQL CSV PDF XLS PPT DOC IAM OT SOC NOC GO IST SOLL AP UAT SIT PROD DEV TEST STG ZIP PN NR TEL FAX DR PROF FR MR MS MRS GMBH LTD INC LLC IPO ESG HSE GDPR DSGVO TOM AVV NDA SOW RFP RFQ RFI BAU MS1 MS2 PL1 IAAS PAAS SAAS AWS GCP SVP VP EVP GF GL BL TL AL DL HL PL LK JF FB MA BR QS AK HR IT SC WP PSP KVP'.split(' '),
);

/** Initials stand alone: in brackets, a list, a cell, or a gap of two spaces. */
function readsAsInitials(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 3), start);
  const after = text.slice(end, end + 3);
  return /(?:^|[(,:|;/–\-\t\n]|\s{2})\s*$/.test(start <= 3 ? `\n${before}` : before) || /^\s*(?:[),:|;/\t\n]|\s{2}|$)/.test(after);
}

// Abbreviations that are often someone's initials too; masked in strict contexts only.
const STRICT_OK = new Set('KG CH ML DL PR MS DR FR AL BL GL TL HL SM BA BG CW KW CC GF AD AM AP OT PO PM QA SE LK JF FB MA BR AK SC'.split(' '));

/** Exported for tests only. */
export const readsAsInitialsStrictForTest = (text: string, start: number, end: number, known?: (s: string) => boolean) => readsAsInitialsStrict(text, start, end, known);

function readsAsInitialsStrict(text: string, start: number, end: number, known?: (s: string) => boolean): boolean {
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
  const nameLike = (x: string) => /^(?:\p{Lu}[\p{Ll}'’-]+(?:\s+\p{Lu}[\p{Ll}'’-]+){0,2}|\p{Lu}{4,})$/u.test(x.replace(/^.*:\s*/, ''));
  const prev = sepBefore ? before.replace(/\s*[,;/]\s*$/, '').split(LIST_SEP).pop()?.trim() : undefined;
  const next = sepAfter ? after.replace(/^\s*[,;/]\s*/, '').split(LIST_SEP)[0]?.trim() : undefined;
  // a neighbour that is someone's initials, or a substitute for them, counts too: the answer must not change when the text is masked again
  return items.length >= 2 && [prev, next].some((x) => x !== undefined && (nameLike(x) || !!known?.(x)));
}

function withGenitive(list: string[]): string[] {
  const out = [...list];
  for (const s of list) if (!/[sßxz]$/i.test(s)) out.push(`${s}s`);
  return out;
}

function streetBase(street: string): string {
  return street.replace(/str\.$/i, 'straße').trim();
}

function streetVariants(base: string): string[] {
  const out = new Set(spellings(base));
  if (/straße$/i.test(base)) {
    const stem = base.slice(0, -6);
    out.add(`${stem}str.`);
    out.add(`${stem}strasse`);
    out.add(`${foldUmlauts(stem)}strasse`);
  }
  return [...out];
}

function asciiName(s: string): string {
  return stripDiacritics(foldUmlauts(s)).replace(/[^A-Za-z0-9-]/g, '');
}

// Amounts: 2.450.000 €, 318.400 EUR, € 1,2 Mio., 1.187.400,00 € → two significant digits
const AMOUNT_RE = /(?<![\p{L}\p{N}.,])(?:(?:€|EUR|CHF|USD|\$)\s?)?(\d{1,3}(?:[.   ]\d{3})+|\d{4,})(?:,(\d{1,2}))?(?:\s?(?:€|EUR|CHF|USD|\$|Euro|T€|k€))?(?![\p{L}\p{N}])/gu;

function amountEdits(text: string): Edit[] {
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

export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Neighbouring marks separated only by spaces become one: [[Jonas]] [[Becker]] → [[Jonas Becker]]. */
function mergeMarks(text: string, edits: (Edit & { core?: string; tail?: string })[]): Edit[] {
  const out: (Edit & { core?: string; tail?: string })[] = [];
  for (const e of edits) {
    const prev = out[out.length - 1];
    if (prev?.core !== undefined && !prev.tail && e.core !== undefined && /^[ \u00A0]+$/.test(text.slice(prev.end, e.start))) {
      const core = prev.core + text.slice(prev.end, e.start) + e.core;
      out[out.length - 1] = { start: prev.start, end: e.end, text: `[[${core}]]${e.tail}`, core, tail: e.tail };
    } else out.push(e);
  }
  return out.map(({ start, end, text }) => ({ start, end, text }));
}
