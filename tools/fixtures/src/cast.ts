// The cast of a corpus: people, organisations, addresses, IBANs and codenames drawn from the held-out test pools.
// Only tools/fixtures/data/test-*.json is used for planted values; those lists are disjoint from the tool's own
// substitute pools, so any planted value found in a masked output is a real leak.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Rng } from './rng.ts';
import type { PersonForm, TruthAddress, TruthOrg, TruthPerson } from './truth.ts';

export interface FirstName {
  n: string;
  g: string;
}
export interface Company {
  name: string;
  distinctive: string[];
  domain: string;
}
export interface CityEntry {
  plz: string;
  city: string;
}

export interface Pools {
  firstNames: FirstName[];
  surnames: string[];
  companies: Company[];
  streets: string[];
  cities: CityEntry[];
  codenames: string[];
  /** Files that came from _stub-*.json instead of the real pools. */
  stubbed: string[];
}

export const DATA_DIR = fileURLToPath(new URL('../data/', import.meta.url));

function loadPool<T>(name: string, stubbed: string[]): T {
  const real = DATA_DIR + `test-${name}.json`;
  if (existsSync(real)) return JSON.parse(readFileSync(real, 'utf8')) as T;
  const stub = DATA_DIR + `_stub-${name}.json`;
  if (existsSync(stub)) {
    stubbed.push(stub);
    return JSON.parse(readFileSync(stub, 'utf8')) as T;
  }
  throw new Error(`Missing name pool ${real}`);
}

export function loadPools(): Pools {
  const stubbed: string[] = [];
  return {
    firstNames: loadPool<FirstName[]>('first-names', stubbed),
    surnames: loadPool<string[]>('surnames', stubbed),
    companies: loadPool<Company[]>('companies', stubbed),
    streets: loadPool<string[]>('streets', stubbed),
    cities: loadPool<CityEntry[]>('cities', stubbed),
    codenames: loadPool<string[]>('codenames', stubbed),
    stubbed,
  };
}

/**
 * For checker self-tests only: shifts every letter of the planted pools by 7 (cities stay, they are keep strings).
 * A corpus generated from scrambled pools with the same seed is what a perfect masker would write.
 */
export function scramblePools(p: Pools): Pools {
  return {
    firstNames: p.firstNames.map((f) => ({ n: scramble(f.n), g: f.g })),
    surnames: p.surnames.map(scramble),
    companies: p.companies.map((c) => ({ name: scramble(c.name), distinctive: c.distinctive.map(scramble), domain: scramble(c.domain) })),
    streets: p.streets.map(scramble),
    cities: p.cities,
    codenames: p.codenames.map(scramble),
    stubbed: p.stubbed,
  };
}

/** Caesar shift for ASCII letters, keeping case; legal forms (GmbH, AG, KG, SE, Ltd, Co.) are kept. */
export function scramble(s: string): string {
  return s.replace(/[A-Za-z]+/g, (w) =>
    /^(GmbH|AG|KG|SE|Ltd|Co|de|com|io|uk|von|van|der|zu|IT|Services|Consulting|Software|Partners|Beratung|Analytics|Logistik|straße|weg|allee|gasse|ring|stieg)$/.test(w)
      ? w
      : w.replace(/[A-Za-z]/g, (ch) => {
          const base = ch <= 'Z' ? 65 : 97;
          return String.fromCharCode(base + ((ch.charCodeAt(0) - base + 7) % 26));
        }),
  );
}

/** Shifts every digit by 3: used with scramblePools so phones and IBANs differ too. */
export function shiftDigits(s: string): string {
  return s.replace(/\d/g, (d) => String((Number(d) + 3) % 10));
}

// ---------- spelling helpers ----------

const TRANSLIT: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss', ẞ: 'SS' };

/** ü→ue, ß→ss; other diacritics are kept. */
export function translit(s: string): string {
  return s.replace(/[äöüÄÖÜßẞ]/g, (ch) => TRANSLIT[ch] ?? ch);
}

/** ASCII form for mail addresses and user names: transliterate, strip other diacritics, keep [a-z0-9.-]. */
export function asciiSlug(s: string): string {
  return translit(s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '');
}

export function hasUmlaut(s: string): boolean {
  return /[äöüÄÖÜß]/.test(s);
}

const PARTICLES = new Set(['von', 'van', 'de', 'der', 'zu', 'den', 'du', 'la', 'le', 'da', 'di', 'vom', 'zur', 'ter']);

/** Name parts worth searching for: hyphenated names stay whole, particles are dropped. */
export function nameParts(name: string): string[] {
  return name.split(/\s+/).filter((t) => t.length > 1 && !PARTICLES.has(t.toLowerCase()));
}

// ---------- IBAN and phone ----------

function mod97(digits: string): number {
  let r = 0;
  for (const ch of digits) r = (r * 10 + Number(ch)) % 97;
  return r;
}

/** A German IBAN with a valid mod-97 check: DE + 2 check digits + 8-digit bank code + 10-digit account. */
export function germanIban(rng: Rng): string {
  const bban = rng.pick(['1', '2', '3', '5', '6', '7']) + rng.digits(7) + rng.digits(10);
  const check = 98 - mod97(bban + '131400'); // D=13, E=14, then 00
  return `DE${String(check).padStart(2, '0')}${bban}`;
}

function rebuildIban(bban: string): string {
  const check = 98 - mod97(bban + '131400');
  return `DE${String(check).padStart(2, '0')}${bban}`;
}

export function ibanValid(iban: string): boolean {
  const s = iban.replace(/\s+/g, '').toUpperCase();
  const moved = s.slice(4) + s.slice(0, 4);
  const digits = moved.replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55));
  return mod97(digits) === 1;
}

export function ibanGrouped(iban: string): string {
  return iban.replace(/(.{4})/g, '$1 ').trim();
}

const AREA_CODES = ['30', '40', '89', '69', '221', '211', '711', '511', '421', '351', '341', '911', '228', '6221'];
const MOBILE = ['151', '152', '160', '162', '170', '171', '172', '173', '175', '176', '177', '179', '1512', '1523'];

export interface Phone {
  area: string;
  subscriber: string;
  ext?: string;
  mobile: boolean;
}

function makePhone(rng: Rng): Phone {
  if (rng.chance(0.35)) return { area: rng.pick(MOBILE), subscriber: rng.digits(7), mobile: true };
  const area = rng.pick(AREA_CODES);
  const len = area.length >= 4 ? 5 : area.length === 3 ? 6 : 6;
  return { area, subscriber: String(rng.int(2, 9)) + rng.digits(len - 1), ext: rng.digits(rng.pick([2, 3])), mobile: false };
}

export function phoneDigits(p: Phone): string {
  return '0' + p.area + p.subscriber + (p.ext ?? '');
}

/** DE formats: +49 89 123456-78, 089/12345678, 0171 2345678, +49 (0)89 12345678, 0049 89 12345678, (089) 123456 78. */
export function formatPhone(p: Phone, style: number): string {
  const sub = p.subscriber;
  const ext = p.ext ?? '';
  const full = sub + ext;
  switch (style % 7) {
    case 0:
      return p.ext ? `+49 ${p.area} ${sub}-${ext}` : `+49 ${p.area} ${sub}`;
    case 1:
      return `0${p.area}/${full}`;
    case 2:
      return `0${p.area} ${full}`;
    case 3:
      return `+49 (0)${p.area} ${full}`;
    case 4:
      return `0049 ${p.area} ${full}`;
    case 5:
      return `(0${p.area}) ${sub.slice(0, 3)} ${sub.slice(3)}${ext ? ' ' + ext : ''}`;
    default:
      return `+49${p.area}${full}`;
  }
}

// ---------- cast ----------

export interface Person extends TruthPerson {
  phoneParts: Phone;
}

export interface Cast {
  people: Person[];
  orgs: TruthOrg[];
  addresses: TruthAddress[];
  /** org id → address id */
  orgAddress: Map<string, string>;
  /** org id → IBAN */
  orgIban: Map<string, string>;
  ibans: string[];
  codenames: string[];
  /** Cities not used in any address, safe to keep in text. */
  keepCities: string[];
  /** Self-test mode: numbers are shifted (see scramblePools). */
  shiftNumbers: boolean;
}

export function buildCast(pools: Pools, rng: Rng, nPeople = 40, shiftNumbers = false): Cast {
  const comps = rng.sample(pools.companies, 8);
  const orgs: TruthOrg[] = comps.map((c, i) => ({
    id: `o${i + 1}`,
    name: c.name,
    distinctive: c.distinctive.slice(),
    domain: c.domain,
  }));

  const cityPick = rng.sample(pools.cities, 12);
  const streets = rng.sample(pools.streets, 6);
  const addresses: TruthAddress[] = streets.map((street, i) => {
    const c = cityPick[i] as CityEntry;
    return { id: `a${i + 1}`, street, number: String(rng.int(1, 140)) + (rng.chance(0.15) ? 'a' : ''), plz: c.plz, city: c.city };
  });
  const addrCities = new Set(addresses.map((a) => a.city));
  const keepCities = cityPick.slice(6).map((c) => c.city).filter((c) => !addrCities.has(c));

  const orgAddress = new Map<string, string>();
  const orgIban = new Map<string, string>();
  const ibans: string[] = [];
  orgs.forEach((o, i) => {
    const a = addresses[i];
    if (a) orgAddress.set(o.id, a.id);
    if (i < 5) {
      let iban = germanIban(rng);
      if (shiftNumbers) iban = rebuildIban(shiftDigits(iban.slice(4)));
      ibans.push(iban);
      orgIban.set(o.id, iban);
    }
  });

  // Unique surnames and unique (first, last) pairs; a few people share a first name on purpose.
  const lasts = rng.sample(
    pools.surnames.filter((s) => s.length > 2),
    nPeople,
  );
  const firsts = rng.shuffle(pools.firstNames.filter((f) => f.n.length > 2));
  const people: Person[] = [];
  const usedUser = new Set<string>();
  for (let i = 0; i < lasts.length; i++) {
    const last = lasts[i] as string;
    const fn = (i % 13 === 12 ? firsts[i - 1] : firsts[i % firsts.length]) as FirstName;
    // Spread people across orgs: half at the client (o1), the rest at consultancies and vendors.
    const org = i < nPeople / 2 ? (orgs[0] as TruthOrg) : (orgs[1 + (i % (orgs.length - 1))] as TruthOrg);
    const r = rng.next();
    const title = r < 0.12 ? 'Dr.' : r < 0.15 ? 'Prof. Dr.' : undefined;
    const g = fn.g === 'm' || fn.g === 'f' ? fn.g : 'u';
    const fs = asciiSlug(fn.n.split(/[\s]/)[0] as string);
    const ls = asciiSlug(last.replace(/\s+/g, '-'));
    const emailStyle = rng.int(0, 9);
    const local = emailStyle < 7 ? `${fs}.${ls}` : emailStyle < 9 ? `${fs[0]}.${ls}` : `${ls}`;
    let username = `${fs[0]}${ls.replace(/[.-]/g, '')}`;
    while (usedUser.has(username)) username += String(rng.int(1, 9));
    usedUser.add(username);
    const phone = makePhone(rng);
    if (shiftNumbers) {
      phone.subscriber = shiftDigits(phone.subscriber);
      if (phone.ext) phone.ext = shiftDigits(phone.ext);
    }
    const person: Person = {
      id: `p${i + 1}`,
      first: fn.n,
      last,
      gender: g,
      email: `${local}@${org.domain}`,
      phone: formatPhone(phone, 0),
      phoneDigits: phoneDigits(phone),
      username,
      org: org.id,
      phoneParts: phone,
    };
    if (title) person.title = title;
    people.push(person);
  }

  return {
    people,
    orgs,
    addresses,
    orgAddress,
    orgIban,
    ibans,
    codenames: rng.sample(pools.codenames, 3),
    keepCities,
    shiftNumbers,
  };
}

/** Surface form of a person; also used by the NER eval set. */
export function personForm(p: TruthPerson, form: PersonForm, lang: 'de' | 'en'): string {
  const full = `${p.first} ${p.last}`;
  switch (form) {
    case 'full':
      return full;
    case 'title':
      return `${p.title ?? 'Dr.'} ${full}`;
    case 'first':
      return p.first;
    case 'last':
      return p.last;
    case 'salutation': {
      if (p.gender === 'u') return full;
      const t = p.title ? `${p.title} ` : '';
      if (lang === 'de') return `${p.gender === 'm' ? 'Herr' : 'Frau'} ${t}${p.last}`;
      return `${p.gender === 'm' ? 'Mr' : 'Ms'} ${t}${p.last}`;
    }
    case 'genitive':
      if (lang === 'en') return `${p.last}'s`;
      return /[sßxz]$/.test(p.last) ? `${p.last}'` : `${p.last}s`;
    case 'lower':
      return full.toLowerCase();
    case 'upper':
      return p.last.toUpperCase();
    case 'translit':
      return translit(full);
    case 'initials':
      return (p.first[0] ?? '').toUpperCase() + (nameParts(p.last)[0]?.[0] ?? p.last[0] ?? '').toUpperCase();
    case 'last-first':
      return `${p.last}, ${p.first}`;
    case 'mention':
      return `@${p.first.split(/\s/)[0]}`;
    case 'username':
      return p.username;
  }
}
