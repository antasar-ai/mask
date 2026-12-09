// Pass 2: context-free replacement. Two global name maps, one company map, fixed rules for the rest.

import { findPatterns, splitEmail } from './detect/patterns.ts';
import type { Lexicon } from './lexicon.ts';
import type { Register } from './register.ts';
import { fold, Matcher, type Hit } from './text/matcher.ts';
import { foldUmlauts, matchCase, nameKey, spellings, stripDiacritics } from './text/normalize.ts';
import type { Edit, MaskGroup, Rewrite } from './types.ts';

export interface MaskOptions {
  groups: Record<MaskGroup, boolean>;
  style: 'realistic' | 'placeholder';
  keepFirstNames: boolean;
  /** Words the user wants masked everywhere (project codenames). */
  customWords: string[];
}

export interface RestoreEntry {
  type: 'first' | 'last' | 'org' | 'domain' | 'street' | 'custom' | 'email' | 'name';
  original: string;
  substitute: string;
}

interface Rep {
  kind: 'first' | 'last' | 'name' | 'org' | 'domain' | 'street' | 'custom';
  to: string;
  ambiguous: boolean;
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
  private matcher: Matcher<Rep>;
  private placeholderOf = new Map<string, string>(); // token key → Person_001
  readonly counts: Record<string, number> = {};
  private seed: number;

  constructor(reg: Register, opts: MaskOptions, seed: string, previous?: RestoreEntry[]) {
    this.reg = reg;
    this.lex = reg.lex;
    this.opts = opts;
    this.seed = hash(seed);
    this.assign(previous ?? []);
    this.matcher = new Matcher(this.patterns());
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
      for (const p of this.reg.pairs.values()) {
        const f = this.firstMap.get(nameKey(p.first));
        const l = this.lastMap.get(nameKey(p.last));
        if (!f || !l) continue;
        const to = this.opts.style === 'placeholder' ? l : `${f} ${l}`;
        const toRev = this.opts.style === 'placeholder' ? l : `${l}, ${f}`;
        for (const fs of spellings(p.first))
          for (const ls of spellings(p.last)) {
            add([`${fs} ${ls}`], { kind: 'name', to, ambiguous: false });
            add([`${fs.charAt(0)}. ${ls}`], { kind: 'name', to: this.opts.style === 'placeholder' ? l : `${f.charAt(0)}. ${l}`, ambiguous: false });
            add([`${ls}, ${fs}`], { kind: 'name', to: toRev, ambiguous: false });
            add([`${ls}, ${fs.charAt(0)}.`], { kind: 'name', to: this.opts.style === 'placeholder' ? l : `${l}, ${f.charAt(0)}.`, ambiguous: false });
            // usernames: mmueller, maxmueller, max.mueller is covered by the token maps
            add([`${fs.charAt(0)}${ls}`.toLowerCase(), `${fs}${ls}`.toLowerCase()], { kind: 'name', to: `${f.charAt(0)}${l}`.toLowerCase(), ambiguous: false });
          }
      }
      for (const t of this.reg.activeTokens('first')) {
        const to = this.firstMap.get(t.key);
        if (!to || to === t.text) continue;
        add(withGenitive(spellings(t.text)), { kind: 'first', to, ambiguous: t.ambiguous });
      }
      for (const t of this.reg.activeTokens('last')) {
        const to = this.lastMap.get(t.key);
        if (!to) continue;
        add(withGenitive(spellings(t.text)), { kind: 'last', to, ambiguous: t.ambiguous });
      }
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
          // a distinctive word that is also an ordinary word is only replaced as part of the full name
          if (this.lex.isOrdinary(d) && !this.lex.isLexiconName(d)) continue;
          if (d.length < 3) continue;
          add(spellings(d), { kind: 'org', to, ambiguous: false });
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
    const edits = this.edits(seg.text);
    return edits.length ? edits : undefined;
  };

  edits(text: string): Edit[] {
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
    const hits = this.matcher.find(text, folded).filter((h) => !h.pattern.value.ambiguous || this.readsAsName(text, h));
    const edits: Edit[] = [];
    let fi = 0;
    const all = [...fixed.sort((a, b) => a.start - b.start)];
    // fixed edits win over name hits that overlap them
    for (const h of hits) {
      while (fi < all.length && all[fi]!.end <= h.start) fi++;
      if (all.some((f) => f.start < h.end && h.start < f.end)) continue;
      const found = text.slice(h.start, h.end);
      edits.push({ start: h.start, end: h.end, text: this.render(h.pattern.value, found) });
      this.counts[h.pattern.value.kind] = (this.counts[h.pattern.value.kind] ?? 0) + 1;
    }
    for (const f of all) this.counts.fixed = (this.counts.fixed ?? 0) + (f ? 1 : 0);
    return [...edits, ...all].sort((a, b) => a.start - b.start).filter((e, i, arr) => i === 0 || e.start >= arr[i - 1]!.end);
  }

  maskText(text: string): string {
    let out = '';
    let at = 0;
    for (const e of this.edits(text)) {
      out += text.slice(at, e.start) + e.text;
      at = e.end;
    }
    return out + text.slice(at);
  }

  private render(rep: Rep, found: string): string {
    let to = rep.to;
    // genitive: Müllers → Beckers
    if ((rep.kind === 'first' || rep.kind === 'last') && /s$/i.test(found) && !/s$/i.test(rep.to) && found.length > 2) {
      const base = found.slice(0, -1);
      if (this.firstMap.has(nameKey(base)) || this.lastMap.has(nameKey(base))) to = `${rep.to}s`;
    }
    return matchCase(to, found.replace(/[­​]/g, ''));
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
      newLocal = local.replace(/[\p{L}]+/gu, (w) => {
        const k = nameKey(w);
        const to = this.firstMap.get(k) ?? this.lastMap.get(k) ?? this.customMap.get(k);
        if (to) return matchCase(asciiName(to), w);
        // mmueller: initial + surname
        if (w.length > 3 && this.lastMap.has(nameKey(w.slice(1)))) return matchCase(`${w.charAt(0)}${asciiName(this.lastMap.get(nameKey(w.slice(1)))!)}`, w);
        return w;
      });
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
    return out;
  }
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

