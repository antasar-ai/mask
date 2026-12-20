// Text building with planted-value tracking. Templates insert markers for personal data; render() resolves them
// into plain text and records where each value went (for the ground truth) or its character span (for the eval set).

import { asciiSlug, formatPhone, hasUmlaut, ibanGrouped, personForm, type Cast, type Person } from './cast.ts';
import type { Rng } from './rng.ts';
import type { PersonForm, Planted, PlantedType, PlantedWhere, TruthAddress, TruthFile, TruthOrg } from './truth.ts';

export type EvalLabel = 'person' | 'email' | 'phone' | 'address' | 'org' | 'iban' | 'id';

export interface Mark {
  type: PlantedType;
  entity: string;
  value: string;
  form?: PersonForm;
  label: EvalLabel | null;
}

export interface Span {
  start: number;
  end: number;
  mark: Mark;
}

const OPEN = '';
const CLOSE = '';
const MARKER = /(\d+)/g;

export const VENDORS = [
  'SAP',
  'SAP S/4HANA',
  'Jira',
  'Confluence',
  'Azure DevOps',
  'ServiceNow',
  'Salesforce',
  'Microsoft Teams',
  'SharePoint',
  'Power BI',
  'Workday',
  'GitLab',
];

/** Ordinary capitalised German and English nouns that a masker must leave alone. */
export const KEEP_WORDS = [
  'Lenkungskreis',
  'Meilenstein',
  'Abnahme',
  'Schnittstelle',
  'Datenmigration',
  'Berechtigungskonzept',
  'Testdaten',
  'Rollout',
  'Projektleitung',
  'Testmanagement',
  'Cutover',
  'Fachbereich',
  'Lastenheft',
  'Pflichtenheft',
  'Risiko',
  'Budget',
  'Controlling',
  'Steuerkreis',
  'Freigabe',
  'Change Request',
  'Arbeitspaket',
  'Steering Committee',
  'Go-Live',
  'Hypercare',
  'Sprint Review',
  'Backlog',
  'Milestone',
  'Release',
  'Stakeholder',
  'Datenschutz',
  'Weiterhin',
  'Rechnung',
];

const PROJECT_KEYS = ['MIG', 'ERP', 'CRM', 'DWH', 'PLM', 'OPS'];

export class Ctx {
  readonly cast: Cast;
  readonly rng: Rng;
  readonly lang: 'de' | 'en';
  readonly marks: Mark[] = [];
  readonly team: Person[];
  readonly projectKey: string;
  file: TruthFile | null;

  constructor(cast: Cast, rng: Rng, lang: 'de' | 'en', file: TruthFile | null = null, team?: Person[]) {
    this.cast = cast;
    this.rng = rng;
    this.lang = lang;
    this.file = file;
    this.team = team ?? rng.sample(cast.people, rng.int(8, 14));
    this.projectKey = PROJECT_KEYS[Math.abs(cast.people.length * 7 + (cast.codenames[0]?.length ?? 0)) % PROJECT_KEYS.length] as string;
  }

  get de(): boolean {
    return this.lang === 'de';
  }

  /** German or English, by the context's language. */
  l(de: string, en: string): string {
    return this.de ? de : en;
  }

  private mark(m: Mark): string {
    this.marks.push(m);
    return `${OPEN}${this.marks.length - 1}${CLOSE}`;
  }

  /** A team member, or any person of the cast with probability 0.2. */
  who(): Person {
    return this.rng.chance(0.2) ? this.rng.pick(this.cast.people) : this.rng.pick(this.team);
  }

  randomForm(p: Person): PersonForm {
    const r = this.rng.next();
    // Genitive and "Last, First" only fit some sentences; templates ask for them explicitly.
    if (r < 0.4) return 'full';
    if (r < 0.55) return 'first';
    if (r < 0.67) return 'last';
    if (r < 0.77) return 'salutation';
    if (r < 0.84) return p.title ? 'title' : 'full';
    if (r < 0.91) return hasUmlaut(p.first + p.last) ? 'translit' : 'full';
    if (r < 0.96) return 'lower';
    return 'upper';
  }

  /** A person in the given form (random person and form when omitted). */
  p(form?: PersonForm, person?: Person): string {
    const who = person ?? this.who();
    let f = form ?? this.randomForm(who);
    if (f === 'translit' && !hasUmlaut(who.first + who.last)) f = 'full';
    if (f === 'title' && !who.title) f = 'full';
    const value = personForm(who, f, this.lang);
    return this.mark({ type: 'person', entity: who.id, value, form: f, label: f === 'username' ? null : 'person' });
  }

  /** Any planted value in a spelling of the caller's choice. */
  raw(type: PlantedType, entity: string, value: string, label: EvalLabel | null = null): string {
    return this.mark({ type, entity, value, label });
  }

  /** A person written in a spelling of the caller's choice, e.g. "Mueller" in a file name. */
  pv(person: Person, value: string, form: PersonForm): string {
    return this.mark({ type: 'person', entity: person.id, value, form, label: 'person' });
  }

  /** Person name for metadata and headers: always "First Last". */
  name(person: Person): string {
    return this.p('full', person);
  }

  email(person?: Person): string {
    const who = person ?? this.who();
    return this.mark({ type: 'email', entity: who.id, value: who.email, label: 'email' });
  }

  phone(person?: Person, style?: number): string {
    const who = person ?? this.who();
    const value = formatPhone(who.phoneParts, style ?? this.rng.int(0, 6));
    return this.mark({ type: 'phone', entity: who.id, value, label: 'phone' });
  }

  username(person?: Person): string {
    return this.p('username', person);
  }

  org(form: 'full' | 'short' | 'domain' = 'full', org?: TruthOrg): string {
    const o = org ?? this.rng.pick(this.cast.orgs);
    const value = form === 'full' ? o.name : form === 'short' ? (o.distinctive[0] ?? o.name) : o.domain;
    return this.mark({ type: 'org', entity: o.id, value, label: form === 'domain' ? null : 'org' });
  }

  orgOf(person: Person, form: 'full' | 'short' = 'full'): string {
    const o = this.cast.orgs.find((x) => x.id === person.org) ?? (this.cast.orgs[0] as TruthOrg);
    return this.org(form, o);
  }

  address(style: 'line' | 'lines' = 'line', addr?: TruthAddress): string {
    const a = addr ?? this.rng.pick(this.cast.addresses);
    const sep = style === 'line' ? ', ' : '\n';
    const value = `${a.street} ${a.number}${sep}${a.plz} ${a.city}`;
    return this.mark({ type: 'address', entity: a.id, value, label: 'address' });
  }

  iban(grouped?: boolean, iban?: string): string {
    const i = iban ?? this.rng.pick(this.cast.ibans);
    const value = grouped ?? this.rng.chance(0.6) ? ibanGrouped(i) : i;
    return this.mark({ type: 'iban', entity: i, value, label: 'iban' });
  }

  code(): string {
    const c = this.rng.pick(this.cast.codenames);
    return this.mark({ type: 'custom', entity: c, value: c, label: null });
  }

  /** A personnel or customer number (type id). */
  staffId(): string {
    let d = this.rng.digits(6);
    if (this.cast.shiftNumbers) d = d.replace(/\d/g, (x) => String((Number(x) + 3) % 10));
    const v = this.de ? `PN-${d}` : `EMP-${d}`;
    return this.mark({ type: 'id', entity: v, value: v, label: 'id' });
  }

  /** Random digits and hex letters of an ID; a perfect-mask corpus gets other ones in every place. */
  scramble(v: string): string {
    if (!this.cast.shiftNumbers) return v;
    return v.replace(/[0-9a-f]/g, (x) => (/\d/.test(x) ? String((Number(x) + 3) % 10) : 'bcdefa'['abcdef'.indexOf(x)]!));
  }

  /** An identifier planted as type id; its random part goes through scramble(). */
  id(prefix: string, random: string, suffix = ''): string {
    const v = `${prefix}${this.scramble(random)}${suffix}`;
    return this.mark({ type: 'id', entity: v, value: v, label: 'id' });
  }

  keep(s: string): string {
    this.file?.keep.push(s);
    return s;
  }

  date(): string {
    return this.keep(this.dateStr());
  }

  /** A date that is not recorded as a keep string (e.g. for file names). */
  dateStr(): string {
    const d = this.rng.int(1, 28);
    const m = this.rng.int(1, 12);
    const s = this.de
      ? `${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}.2026`
      : `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return s;
  }

  ticket(): string {
    return this.keep(`${this.projectKey}-${this.rng.int(10, 999)}`);
  }

  vendor(): string {
    return this.keep(this.rng.pick(VENDORS));
  }

  city(): string {
    const c = this.cast.keepCities.length > 0 ? this.rng.pick(this.cast.keepCities) : 'Berlin';
    return this.keep(c);
  }

  amount(): string {
    const n = this.rng.int(3, 950) * 1000 + (this.rng.chance(0.5) ? 500 : 0);
    if (this.rng.chance(0.25)) return this.de ? `${(n / 1e6 + 0.8).toFixed(1).replace('.', ',')} Mio. €` : `EUR ${(n / 1e6 + 0.8).toFixed(1)}m`;
    const s = this.de ? n.toLocaleString('de-DE') : n.toLocaleString('en-US');
    return this.de ? `${s} €` : `EUR ${s}`;
  }

  week(): string {
    return String(this.rng.int(2, 50));
  }

  /** Resolves markers and returns the text with spans. */
  spans(s: string): { text: string; spans: Span[] } {
    const spans: Span[] = [];
    let text = '';
    let at = 0;
    for (const m of s.matchAll(MARKER)) {
      text += s.slice(at, m.index);
      const mark = this.marks[Number(m[1])] as Mark;
      spans.push({ start: text.length, end: text.length + mark.value.length, mark });
      text += mark.value;
      at = m.index + m[0].length;
    }
    text += s.slice(at);
    return { text, spans };
  }

  /** Resolves markers, records every planted value in the current file with `where`, returns plain text. */
  t(s: string, where: PlantedWhere): string {
    const { text, spans } = this.spans(s);
    if (this.file) {
      for (const sp of spans) {
        const pl: Planted = { entity: sp.mark.entity, type: sp.mark.type, value: sp.mark.value, where };
        if (sp.mark.form) pl.form = sp.mark.form;
        this.file.planted.push(pl);
      }
      for (const w of KEEP_WORDS) if (text.includes(w)) this.file.keep.push(w);
      for (const v of VENDORS) if (text.includes(v)) this.file.keep.push(v);
    }
    return text;
  }
}

/** Removes duplicates and keep strings that occur inside planted values of the same file. */
export function finishTruthFile(f: TruthFile): TruthFile {
  const vals = f.planted.map((p) => p.value.toLowerCase());
  const keep = [...new Set(f.keep)].filter((k) => !vals.some((v) => v.includes(k.toLowerCase()) || k.toLowerCase().includes(v)));
  // Collapse exact duplicates of planted entries to keep the truth file readable.
  const seen = new Set<string>();
  const planted = f.planted.filter((p) => {
    const key = `${p.entity}|${p.type}|${p.value}|${p.where}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...f, planted, keep };
}

export function slugFile(s: string): string {
  return asciiSlug(s.replace(/\s+/g, '_'));
}
