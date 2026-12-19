// Word and name lists. Core does no I/O: the app or a test loads the data files and passes them in.

import { TITLES } from './detect/words.ts';
import { foldUmlauts, nameKey, stripDiacritics } from './text/normalize.ts';

// A month can double as a name. Use the same languages as the word lists.
const months = new Set(['en', 'de'].flatMap((locale) => {
  const fmt = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' });
  return Array.from({ length: 12 }, (_, i) => fmt.format(Date.UTC(2020, i, 1)).toLowerCase());
}));

export type Gender = 'm' | 'f' | 'u';

export interface SubstitutePools {
  firstNames: { m: string[]; f: string[] };
  surnames: string[];
  orgWords: string[];
  streets: string[];
  codenames: string[];
}

export interface LexiconData {
  firstNames: { n: string; g: Gender }[];
  /** Common surnames; w marks names that are also ordinary words (Koch, Fischer). */
  surnames: { n: string; w?: boolean }[];
  /** Common German and English words, lowercase. */
  dictionary: string[];
  /** The most frequent words: a company name made of one of these is only replaced in full. */
  common?: string[];
  cities: string[];
  neverMask: string[];
  legalForms: string[];
  industryWords: string[];
  freemail: string[];
  roleMailboxes: string[];
  substitutes: SubstitutePools;
}

const HONORIFICS = new Set([...TITLES.map((t) => t.toLowerCase().replace(/\.$/, '')), 'sir', 'madam', 'dame', 'fräulein']);

/** Short nouns that end compounds: Monatsabo, Kundenapp, Werkzeugbox. Too short to count as parts on their own. */
const SHORT_TAILS = ['abo', 'app', 'box', 'bot', 'hub', 'kit', 'job', 'pdf'];

/** Last parts that make a word read as a surname, not a compound noun. */
const NAME_HEADS = new Set(
  'mann manns bach berg berger horst feld felder dorf dorfer hausen häuser hauser heim heimer stein steiner burg burger thal tal hof hofer hoff meier meyer mayer maier bauer brink brock kamp kemper beck born brunn brunner hagen holz huber kötter wald winkel mühle müller schmidt schneider rath roth ried rode scheid haus lein ling eicher bücher bichler wieser hammer hauer macher sieker kötter brügge brügger ahrens dieck diek kötter wedel kirch kircher mund münder wiese wiesen grube gruber reuter reiter lohner bender kotte kotten trupp hövel'.split(' '),
);

export class Lexicon {
  readonly data: LexiconData;
  private first = new Map<string, Gender>();
  private last = new Set<string>();
  private words = new Set<string>();
  private common = new Set<string>();
  private cities = new Set<string>();
  private never = new Set<string>();
  /** Never-mask terms of several parts (Go-Live, Microsoft Teams, SAP R/3): no part of them is a name. */
  readonly neverPhrases: string[];
  /** Words of never-mask terms written in camel case (DevOps, SharePoint, iPhone), lowercased: file names are not split inside them. */
  readonly camelWords: string[];
  private industry = new Set<string>();
  private freemail = new Set<string>();
  private roles = new Set<string>();
  readonly legalForms: string[];
  readonly legalFormRe: RegExp;
  /** The legal forms without the word-boundary checks: a fast test whether legalFormRe can match at all. */
  readonly legalFormHint: RegExp;
  private readonly legalFormSet: Set<string>;

  /** GmbH, Ltd., AG, S.A.: a legal form on its own. */
  isLegalForm(s: string): boolean {
    return this.legalFormSet.has(s.toLowerCase().replace(/\.$/, ''));
  }

  /** The legal form at the end of a company name, also of several words: UG (haftungsbeschränkt), GmbH & Co. KG. */
  legalFormAtEnd(name: string): string | undefined {
    let legal: string | undefined;
    for (const m of name.matchAll(this.legalFormRe)) if (m.index > 0 && !/[\p{L}\p{N}]/u.test(name.slice(m.index + m[0].length))) legal = m[0];
    return legal;
  }

  /** Nordic Solutions GmbH → Nordic Solutions. */
  withoutLegalForm(name: string): string {
    const legal = this.legalFormAtEnd(name);
    return (legal ? name.slice(0, name.lastIndexOf(legal)) : name).trim();
  }

  constructor(data: LexiconData) {
    this.data = data;
    for (const f of data.firstNames) if (!this.first.has(nameKey(f.n))) this.first.set(nameKey(f.n), f.g);
    for (const s of data.surnames) {
      this.last.add(nameKey(s.n));
      // Koch, Fischer, Pfeffer: also ordinary words, so only replaced where they read as a name
      if (s.w) this.words.add(s.n.toLowerCase());
    }
    for (const w of data.dictionary) {
      const l = w.trim().toLowerCase();
      if (l) this.words.add(l);
    }
    for (const w of data.common ?? []) this.common.add(w.toLowerCase());
    for (const c of data.cities) this.cities.add(nameKey(c));
    for (const n of data.neverMask) this.never.add(n.trim().toLowerCase());
    // multi-part terms are protected as a whole; cities too, so a surname inside one stays (Limbach-Oberfrohna)
    this.neverPhrases = [...data.neverMask.map((n) => n.trim()).filter((n) => /[^\p{L}\p{N}]/u.test(n)), ...data.cities.filter((c) => /[\s-]/.test(c))];
    const camel = new Set<string>();
    for (const n of data.neverMask) for (const w of n.split(/[^\p{L}\p{N}]+/u)) if (/\p{Ll}\p{Lu}/u.test(w)) camel.add(w.toLowerCase());
    this.camelWords = [...camel];
    for (const w of data.industryWords) this.industry.add(w.toLowerCase());
    for (const d of data.freemail) this.freemail.add(d.toLowerCase());
    for (const r of data.roleMailboxes) this.roles.add(r.toLowerCase());
    this.legalForms = [...data.legalForms].sort((a, b) => b.length - a.length);
    const alt = this.legalForms.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
    // A legal form ends at a non-letter; "AG" must not match inside "AGB".
    this.legalFormRe = new RegExp(`(?<![\\p{L}])(?:${alt})(?![\\p{L}])`, 'gu');
    this.legalFormHint = new RegExp(`(?:${alt})`, 'u');
    this.legalFormSet = new Set(this.legalForms.map((f) => f.toLowerCase().replace(/\.$/, '')));
  }

  firstGender(token: string): Gender | undefined {
    return this.first.get(nameKey(token));
  }

  isSurname(token: string): boolean {
    return this.last.has(nameKey(token));
  }

  /** A known name from either list. Lexicon names are never kept just because they are also words. */
  isLexiconName(token: string): boolean {
    return this.first.has(nameKey(token)) || this.last.has(nameKey(token));
  }

  isWord(token: string): boolean {
    const l = token.toLowerCase();
    if (this.words.has(l)) return true;
    const f = foldUmlauts(l);
    return f !== l && this.words.has(f);
  }

  /**
   * A German compound of dictionary words (Projektleitung, Abnahmetermin, Lenkungs-kreis-sitzung).
   * Parts have at least four letters, except a few short nouns at the end (Monatsabo, Kunden-App),
   * and a compound never ends in a typical surname part: Waltermann, Eschenbach and Langenhorst are
   * names, not compounds.
   */
  isCompound(token: string, depth = 0): boolean {
    const w = token.toLowerCase();
    if (w.length < 8 || depth > 2) return false;
    if (depth === 0) for (const tail of SHORT_TAILS) if (w.endsWith(tail) && this.isHead(w.slice(0, -tail.length))) return true;
    for (let i = w.length - 4; i >= 4; i--) {
      const right = w.slice(i);
      if (depth === 0 && NAME_HEADS.has(right)) continue;
      if (!(this.words.has(right) || this.isCompound(right, depth + 1))) continue;
      if (this.isHead(w.slice(0, i), depth)) return true;
    }
    return false;
  }

  /** The front part of a compound: a word of four letters or more, with or without a linking s, n, e…, or a compound itself. */
  private isHead(left: string, depth = 0): boolean {
    if (left.length >= 4 && this.words.has(left)) return true;
    for (const link of ['s', 'es', 'n', 'en', 'e', 'er']) {
      if (left.endsWith(link) && left.length - link.length >= 4 && this.words.has(left.slice(0, -link.length))) return true;
    }
    return depth < 2 && this.isCompound(left, depth + 1);
  }

  /** Among the most frequent words (Stein, Berg, Delta), as opposed to rare ones (Zeta, Helix). */
  isCommonWord(token: string): boolean {
    const l = token.toLowerCase();
    return this.common.size ? this.common.has(l) || this.common.has(foldUmlauts(l)) : this.isWord(token);
  }

  isMonth(token: string): boolean {
    return months.has(token.toLowerCase());
  }

  isHonorific(token: string): boolean {
    return HONORIFICS.has(token.toLowerCase().replace(/\.$/, ''));
  }

  /** Match the visible suffix the register uses when an export joined a label and a name. */
  gluedSuffix(token: string): string | undefined {
    const parts = /^(\p{Lu}\p{Ll}{3,})(\p{Lu}\p{Ll}+)$/u.exec(token);
    if (parts && this.isOrdinary(parts[1]!) && !this.isLexiconName(token)) return parts[2];
    return undefined;
  }

  isOrdinary(token: string): boolean {
    if (this.isWord(token) || this.isCompound(token)) return true;
    // long words only: short inflected forms are often surnames (Brandes, Martens)
    const l = token.toLowerCase();
    if (l.length < 8) return false;
    // the base must be a word itself: through compounds, Bergström would read as Berg + Strom
    const known = (w: string) => w.length >= 5 && this.words.has(w);
    // Aufwandsschaetzung: ae, oe, ue written for ä, ö, ü
    const unfolded = l.replace(/ae/g, 'ä').replace(/oe/g, 'ö').replace(/ue/g, 'ü');
    if (unfolded !== l && (this.words.has(unfolded) || this.isCompound(unfolded) || this.isInflected(unfolded, known))) return true;
    return this.isInflected(l, known);
  }

  /** Auftragnehmers, Aufwände, Verträgen, deliverables, companies: a dictionary word with a case or plural ending. */
  private isInflected(l: string, known: (w: string) => boolean): boolean {
    for (const end of ['s', 'es', 'n', 'en', 'e', 'er', 'ern', 'ns']) if (l.endsWith(end) && known(l.slice(0, -end.length))) return true;
    const umlaut = /^(.*)(äu|ä|ö|ü)([^aeiouäöü]+)(e|er|en|ern)?$/.exec(l);
    if (umlaut && known(umlaut[1]! + ({ äu: 'au', ä: 'a', ö: 'o', ü: 'u' } as Record<string, string>)[umlaut[2]!]! + umlaut[3]!)) return true;
    return l.endsWith('ies') && known(l.slice(0, -3) + 'y');
  }

  isCity(token: string): boolean {
    return this.cities.has(nameKey(token));
  }

  isNeverMask(token: string): boolean {
    const l = token.trim().toLowerCase();
    return this.never.has(l) || this.never.has(stripDiacritics(l));
  }

  /**
   * Words anyone writes (offen, siehe Wiki, KeePass, OAuth2): never an ID or a secret to replace wherever it stands.
   */
  isPlainText(text: string): boolean {
    const words = text.trim().split(/[\s.'’-]+/).filter(Boolean);
    return words.length > 0 && words.every((w) => /^\p{L}+\d{0,2}$/u.test(w) && (this.isNeverMask(w) || this.isNeverMask(w.replace(/\d+$/, '')) || (!/\d/.test(w) && this.isOrdinary(w))));
  }

  isIndustryWord(token: string): boolean {
    return this.industry.has(token.toLowerCase());
  }

  /** A word of a company name that is also a word, a place or an industry (Post, Pfalz, Systemhaus): alone, it is the
   * company only where the model marked it, and the final check never looks for it. */
  isPlainOrgWord(token: string): boolean {
    return this.isCommonWord(token) || this.isOrdinary(token) || this.isCity(token) || this.isIndustryWord(token);
  }

  isFreemail(domain: string): boolean {
    const d = domain.toLowerCase();
    if (this.freemail.has(d)) return true;
    // hotmail.de, yahoo.co.uk and the like
    const base = d.split('.')[0] ?? '';
    return ['hotmail', 'yahoo', 'live', 'outlook', 'gmx', 'aol'].includes(base);
  }

  isRoleMailbox(local: string): boolean {
    return this.roles.has(local.toLowerCase());
  }
}
