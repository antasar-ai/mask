// Mutation tests for masking and putting names back.
//
// Seed cases are short project files (status report, minutes, Jira and DevOps exports, an issue JSON, a mail, an
// offer in Word, a budget in Excel, English notes) with planted people, companies, contact data and IDs, and with
// words that must stay. An operator changes one thing: how a name is written, which ordinary word appears, how an
// AI's answer uses the stand-ins, or which earlier restore file a job continues from. Every mutant goes through the
// public MaskJob API and is checked against fixed invariants (see check()). Failures are grouped by operator and
// invariant, and one of each group is shrunk to a short reproduction.
//
//   node tools/fixtures/src/mutate.ts             full run: every operator on every seed with the oracle model,
//                                                 markStandIns on and off
//   node tools/fixtures/src/mutate.ts --quick     the CI subset, one run per operator variant (about 5 seconds;
//                                                 mutate.test.ts runs the same against a list of known defects)
//     --only <text>     operators, variants or seeds whose id contains the text (comma-separated: any of them)
//     --modes oracle          oracle: a fake model that labels exactly the planted people and companies.
//                             silent (a model that finds nothing) on request: the model decides every name, so
//                             silent shows only what fixed shapes catch (emails and the names in them, mentions)
//     --options '{"style":"placeholder"}'   JobOptions for every run, passed through as given (with markStandIns
//                                           in it, the markStandIns sweep is off)
//     --json <file>     every failing run as JSON      --no-shrink      --verbose (print every failing run)
//
// Deterministic: fixed masking seed, fixed inputs, no clock. Exits 1 when a run fails.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync } from 'fflate';
import {
  DEFAULT_OPTIONS,
  docxHandler,
  emlHandler,
  fromUtf8,
  HandlerRegistry,
  LEXICON_FILES,
  Lexicon,
  MaskJob,
  msgHandler,
  parseLexiconFiles,
  pptxHandler,
  readRestoreFile,
  Restorer,
  textFallbackHandler,
  textFamilyHandlers,
  utf8,
  writeRestoreFile,
  xlsxHandler,
  type JobOptions,
  type LexiconFiles,
  type NerModel,
  type NerSpan,
  type RestoreEntry,
} from '@antasar/mask-core';
import { decodeEntities, extractViews } from './extract.ts';
import { writeDocx, writeXlsx, type DocxBlock } from './office.ts';
import { writeEml } from './writers/eml.ts';

const ROOT = join(import.meta.dirname, '../../..');

// ---- setup ------------------------------------------------------------------------------------------------------

export interface Env {
  lex: Lexicon;
  registry: HandlerRegistry;
}

/** The real word lists and every handler the app ships except PDF. */
export function loadEnv(): Env {
  const files = Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles;
  const registry = new HandlerRegistry([docxHandler, xlsxHandler, pptxHandler, emlHandler, msgHandler, ...textFamilyHandlers, textFallbackHandler]);
  return { lex: new Lexicon(parseLexiconFiles(files)), registry };
}

export type Mode = 'silent' | 'oracle';
export type Options = Record<string, unknown>;

// ---- people and planted values ----------------------------------------------------------------------------------

export interface Person {
  first: string;
  last: string;
  gender: 'f' | 'm';
  email: string;
  phone: string;
}

const person = (first: string, last: string, gender: 'f' | 'm', email: string, phone: string): Person => ({ first, last, gender, email, phone });

export const PEOPLE = {
  /** In the surname list, with an umlaut. */
  anna: person('Anna', 'Müller', 'f', 'anna.mueller@helix-logistik.de', '+49 89 4512 3378'),
  /** A surname no list knows. */
  tobias: person('Tobias', 'Quaschning', 'm', 'tobias.quaschning@nordwerk-it.de', '0171 2345678'),
  /** A surname that reads as a compound (Weiß + Haupt), with ß. */
  juergen: person('Jürgen', 'Weißhaupt', 'm', 'juergen.weisshaupt@helix-logistik.de', '+49 30 9876 5432'),
  /** A surname that is also a word. */
  sabine: person('Sabine', 'Wolf', 'f', 'sabine.wolf@helix-logistik.de', '+49 711 723 105 75'),
  claire: person('Claire', 'Dubois', 'f', 'claire.dubois@lumen-conseil.fr', '+33 1 42 68 53 00'),
  rolf: person('Rolf', 'Zimmermann', 'm', 'rolf.zimmermann@nordwerk-it.de', '+41 44 123 45 67'),
  priya: person('Priya', 'Raghunathan', 'f', 'priya.raghunathan@nordwerk-it.de', '+49 40 3344 5566'),
};
type Who = keyof typeof PEOPLE;
const OTHERS = [PEOPLE.rolf, PEOPLE.priya];

const PARTICLE = /^(?:van|von|der|den|de|la|le|du|dos|da|das|del|di|zu|ten|ter)$/i;
const full = (p: Person) => `${p.first} ${p.last}`;
const hon = (p: Person) => (p.gender === 'f' ? 'Frau' : 'Herr');
/** Surname words that identify: no particles. */
const surnameWords = (last: string) => last.split(/[\s-]+/).filter((w) => w && !PARTICLE.test(w));
const core = (p: Person) => surnameWords(p.last).join('');
const up = (s: string) => s.toLocaleUpperCase('de-DE');
const low = (s: string) => s.toLocaleLowerCase('de-DE');
const ascii = (s: string) => s.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ß/g, 'ss');
const bare = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss');
const gen = (s: string) => (/[sßxz]$/.test(s) ? `${s}'` : `${s}s`);
const initials = (p: Person) => `${p.first[0]}${surnameWords(p.last)[0]![0]}`.toUpperCase();
const hasUmlaut = (p: Person) => /[äöüßÄÖÜ]/.test(p.first + p.last);
const login = (p: Person) => low(ascii(p.first[0] + core(p)));

export interface Planted {
  value: string;
  /** id: becomes a placeholder ([id]); login: a user name, replaced by a stand-in login. */
  kind: 'name' | 'email' | 'phone' | 'id' | 'login' | 'org' | 'street';
}

/** Values every seed may contain; only those present in a mutant's input are checked. */
const LITERALS: Planted[] = [
  { value: 'DE89 3704 0044 0532 0130 00', kind: 'id' },
  { value: 'PN-556849', kind: 'id' },
  { value: '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077', kind: 'id' },
  { value: 'Helix', kind: 'org' },
  { value: 'Nordwerk', kind: 'org' },
  { value: 'Hauptstraße', kind: 'street' },
];

function plantedOf(people: Person[], extra: Planted[]): Planted[] {
  const out: Planted[] = [...LITERALS, ...extra];
  for (const p of people) {
    out.push({ value: p.first, kind: 'name' }, { value: p.email, kind: 'email' }, { value: p.phone, kind: 'phone' });
    for (const w of surnameWords(p.last)) out.push({ value: w, kind: 'name' });
  }
  const seen = new Set<string>();
  return out.filter((v) => v.value.length > 1 && !seen.has(`${v.kind}:${v.value.toLowerCase()}`) && seen.add(`${v.kind}:${v.value.toLowerCase()}`));
}

// ---- documents --------------------------------------------------------------------------------------------------

export type Kind = 'txt' | 'md' | 'csv' | 'json' | 'eml' | 'docx' | 'xlsx';
const TEXT_KINDS = new Set<Kind>(['txt', 'md', 'csv', 'json']);

/**
 * A file as rows, so the shrinker can drop rows and words in any format. Text and paragraphs: one cell per row;
 * a Markdown row with several cells is a table row. CSV, JSON issues and sheets: rows[0] is the header (JSON: paths).
 */
export interface Doc {
  path: string;
  kind: Kind;
  rows: string[][];
  meta?: Record<string, string>;
}

const buildCache = new Map<string, Uint8Array>();

export async function build(doc: Doc): Promise<Uint8Array> {
  const key = JSON.stringify(doc);
  let b = buildCache.get(key);
  if (!b) buildCache.set(key, (b = await buildUncached(doc)));
  return b;
}

async function buildUncached(doc: Doc): Promise<Uint8Array> {
  const m = doc.meta ?? {};
  switch (doc.kind) {
    case 'txt':
      return utf8(doc.rows.map((r) => r.join('\t')).join('\n') + '\n');
    case 'md':
      return utf8(doc.rows.map((r) => (r.length > 1 ? `| ${r.join(' | ')} |` : r[0]!)).join('\n') + '\n');
    case 'csv':
      return utf8(doc.rows.map((r) => r.map((c) => csvCell(c, m.delim ?? ',')).join(m.delim ?? ',')).join('\r\n') + '\r\n');
    case 'json': {
      const [head, ...rows] = doc.rows;
      const items = rows.map((r) => {
        const o: Record<string, unknown> = {};
        head!.forEach((path, i) => r[i] && setPath(o, path, r[i]!));
        return o;
      });
      return utf8(JSON.stringify({ [m.root ?? 'issues']: items }, null, 2) + '\n');
    }
    case 'eml':
      return writeEml({
        from: { name: m.from ?? '', email: m.fromEmail ?? 'pmo@helix-logistik.de' },
        to: [{ name: m.to ?? '', email: m.toEmail ?? 'team@nordwerk-it.de' }],
        cc: m.cc ? [{ name: m.cc, email: m.ccEmail ?? 'office@nordwerk-it.de' }] : undefined,
        subject: m.subject ?? 'Status',
        date: new Date('2026-03-14T09:30:00Z'),
        bodyText: doc.rows.map((r) => r.join(' ')).join('\n'),
      });
    case 'docx': {
      const blocks: DocxBlock[] = [];
      for (const r of doc.rows) {
        const last = blocks[blocks.length - 1];
        if (r.length > 1) last?.kind === 'table' ? last.rows.push(r) : blocks.push({ kind: 'table', rows: [r] });
        else blocks.push(blocks.length === 0 ? { kind: 'h', text: r[0]! } : { kind: 'p', text: r[0]! });
      }
      return fixedTimes(await writeDocx({ title: m.title ?? 'Dokument', creator: m.creator ?? '', lastModifiedBy: m.creator ?? '', blocks }));
    }
    case 'xlsx':
      return fixedTimes(await writeXlsx({ creator: m.creator ?? '', lastModifiedBy: m.creator ?? '', sheets: [{ name: 'Tabelle1', rows: doc.rows }] }));
  }
}

/** The Office writers stamp the current time into the package and its properties: fixed, so inputs repeat. */
function fixedTimes(bytes: Uint8Array): Uint8Array {
  const parts: Record<string, Uint8Array> = unzipSync(bytes);
  const core = parts['docProps/core.xml'];
  if (core) parts['docProps/core.xml'] = utf8(fromUtf8(core).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '2026-03-14T09:30:00Z'));
  return zipSync(parts, { level: 6, mtime: new Date('2026-03-14T09:30:00Z') });
}

function csvCell(c: string, delim: string): string {
  return c.includes(delim) || /["\r\n]/.test(c) || c !== c.trim() ? `"${c.replace(/"/g, '""')}"` : c;
}

function setPath(o: Record<string, unknown>, path: string, v: string) {
  const keys = path.split('.');
  let at = o;
  for (const k of keys.slice(0, -1)) at = (at[k] ??= {}) as Record<string, unknown>;
  at[keys[keys.length - 1]!] = v;
}

/** The file as a person reads it, for reproductions. */
async function show(doc: Doc): Promise<string> {
  if (TEXT_KINDS.has(doc.kind)) return fromUtf8(await build(doc)).trimEnd();
  const meta = Object.entries(doc.meta ?? {}).map(([k, v]) => `${k}: ${v}`);
  return [...meta, ...(meta.length ? [''] : []), ...doc.rows.map((r) => r.join(' | '))].join('\n');
}

// ---- seeds ------------------------------------------------------------------------------------------------------

interface Slots {
  /** The person the operator works on. */
  s: Person;
  o: Person[];
  /** Running text the operator adds (a paragraph, a description cell, a body line). */
  lines: string[];
  /** A whole value in a person column. */
  cell?: string;
  /** The file name without extension. */
  file?: string;
}

interface Seed {
  id: string;
  sites: ('cell' | 'file')[];
  /** Words of the seed that must stay. */
  keep: string[];
  docs(v: Slots): Doc[];
}

const one = (...lines: string[]) => lines.map((l) => [l]);

export const SEEDS: Seed[] = [
  {
    id: 'status-md',
    sites: ['cell', 'file'],
    keep: ['Rollout-Plan', 'Kundenportal', 'SharePoint', 'PLM-748', 'Lenkungskreis', 'Berlin', 'März'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Projekt Phoenix/${file ?? 'Statusbericht_KW12'}.md`,
        kind: 'md',
        rows: [
          ['# Statusbericht KW 12'],
          [''],
          ['Rolle', 'Name', 'E-Mail'],
          ['---', '---', '---'],
          ['Projektleitung', full(s), s.email],
          ['Architektur', full(o[0]!), o[0]!.email],
          ...(cell ? [['Test', cell, '-']] : []),
          [''],
          ['Der Rollout-Plan für das Kundenportal liegt in SharePoint. PLM-748 ist erledigt.'],
          ['Nächster Lenkungskreis am 14. März in Berlin.'],
          ...lines.map((l) => [l]),
          [''],
          [`Freigabe Budget: ${full(o[1]!)}`],
        ],
      },
    ],
  },
  {
    id: 'minutes-txt',
    sites: ['file'],
    keep: ['Jour fixe', 'Teams', 'SAP', 'Datenmigration', 'Testdaten'],
    docs: ({ s, o, lines, file }) => [
      {
        path: `Protokolle/${file ?? 'Protokoll_2026-03-14'}.txt`,
        kind: 'txt',
        rows: one(
          'Protokoll Jour fixe, 14.03.2026, Ort: Teams',
          `Teilnehmer: ${full(s)} (${s.email}), ${full(o[0]!)}, ${full(o[1]!)}`,
          '',
          `1. ${full(s)} berichtet: Die Datenmigration nach SAP läuft.`,
          `2. ${hon(s)} ${s.last} klärt mit der Helix Logistik GmbH die Testdaten.`,
          ...lines,
          '',
          `Rückfragen: Tel. ${s.phone}`,
        ),
      },
    ],
  },
  {
    id: 'jira-csv',
    sites: ['cell', 'file'],
    keep: ['PLM-101', 'PLM-102', 'Datenmigration', 'Abnahme', 'Freitag'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Export/${file ?? 'jira-export'}.csv`,
        kind: 'csv',
        meta: { delim: ',' },
        rows: [
          ['Key', 'Summary', 'Assignee', 'Reporter', 'Description'],
          ['PLM-101', 'Datenmigration vorbereiten', full(s), full(o[0]!), `Bitte mit ${o[0]!.last} abstimmen, Kontakt ${s.email}.`],
          ['PLM-102', 'Abnahme planen', full(o[1]!), full(s), 'Die Helix Logistik GmbH liefert die Testdaten bis Freitag.'],
          ...(cell ? [['PLM-103', 'Review', cell, full(o[0]!), 'Review']] : []),
          ...lines.map((l, i) => [`PLM-${110 + i}`, 'Notiz', full(o[1]!), full(o[0]!), l]),
        ],
      },
    ],
  },
  {
    id: 'devops-csv',
    sites: ['cell', 'file'],
    keep: ['Kundenportal', 'Rollout-Plan', 'User Story', 'Akzeptanzkriterien'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Export/${file ?? 'devops-workitems'}.csv`,
        kind: 'csv',
        meta: { delim: ';' },
        rows: [
          ['ID', 'Work Item Type', 'Title', 'Assigned To', 'State', 'Description'],
          ['4711', 'User Story', 'Kundenportal: Login', `${full(s)} <${s.email}>`, 'Active', `Akzeptanzkriterien mit ${full(o[0]!)} klären; Testkonto DE89 3704 0044 0532 0130 00.`],
          ['4712', 'Bug', 'Rollout-Plan; Export', `${full(o[1]!)} <${o[1]!.email}>`, 'New', `"Freigabe" durch ${hon(s)} ${s.last}, Personalnummer PN-556849.`],
          ...(cell ? [['4713', 'Task', 'Review', cell, 'New', 'Review']] : []),
          ...lines.map((l, i) => [`${4720 + i}`, 'Task', 'Notiz', `${full(o[0]!)} <${o[0]!.email}>`, 'New', l]),
        ],
      },
    ],
  },
  {
    id: 'jira-json',
    sites: ['cell', 'file'],
    keep: ['PLM-748', 'Kundenportal', 'Go-Live', 'Mai', 'Monatsabo'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Export/${file ?? 'jira-issues'}.json`,
        kind: 'json',
        rows: [
          ['key', 'fields.summary', 'fields.assignee.displayName', 'fields.assignee.emailAddress', 'fields.assignee.accountId', 'fields.description'],
          ['PLM-748', 'Schnittstelle zum Kundenportal', full(s), s.email, '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077', `Abgestimmt mit ${full(o[0]!)}. Der Go-Live ist im Mai.`],
          ['PLM-749', 'Monatsabo abrechnen', full(o[1]!), o[1]!.email, '', `${s.first} prüft die Rechnung der Nordwerk IT AG.`],
          ...(cell ? [['PLM-750', 'Review', cell, '', '', 'Review']] : []),
          ...lines.map((l, i) => [`PLM-${760 + i}`, 'Notiz', full(o[0]!), '', '', l]),
        ],
      },
    ],
  },
  {
    id: 'mail-eml',
    sites: ['cell', 'file'],
    keep: ['Rollout', 'Abnahme', 'Montag', 'Zugspitze', 'München'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Mails/${file ?? 'Re_Abnahme'}.eml`,
        kind: 'eml',
        meta: { from: full(s), fromEmail: s.email, to: full(o[0]!), toEmail: o[0]!.email, cc: cell ?? full(o[1]!), ccEmail: o[1]!.email, subject: 'Re: Abnahme Kundenportal' },
        rows: one(
          `Hallo ${o[0]!.first},`,
          '',
          'anbei der Stand zum Rollout. Die Abnahme ist für Montag geplant, Raum Zugspitze.',
          ...lines,
          '',
          'Viele Grüße',
          full(s),
          `Helix Logistik GmbH | Hauptstraße 12, 80331 München | Tel. ${s.phone}`,
        ),
      },
    ],
  },
  {
    id: 'offer-docx',
    sites: ['cell', 'file'],
    keep: ['Monatsabo', 'Jahresabo', 'Kundenportal', 'Juni', 'Projektleitung'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Angebote/${file ?? 'Angebot_Kundenportal'}.docx`,
        kind: 'docx',
        meta: { creator: full(s), title: 'Angebot' },
        rows: [
          ['Angebot Kundenportal'],
          ['Das Monatsabo kostet 49 EUR je Nutzer, das Jahresabo 490 EUR.'],
          [`Ansprechpartner: ${hon(s)} ${full(s)}, ${s.email}`],
          ['Name', 'Rolle', 'E-Mail'],
          [full(s), 'Projektleitung', s.email],
          [full(o[0]!), 'Architektur', o[0]!.email],
          ...(cell ? [[cell, 'Test', '-']] : []),
          ...lines.map((l) => [l]),
          ['Gültig bis 30. Juni 2026. Rechnung an die Nordwerk IT AG.'],
        ],
      },
    ],
  },
  {
    id: 'budget-xlsx',
    sites: ['cell', 'file'],
    keep: ['Projektleitung', 'Budgetverantwortung', 'Architektur'],
    docs: ({ s, o, lines, cell, file }) => [
      {
        path: `Budget/${file ?? 'Budget_2026'}.xlsx`,
        kind: 'xlsx',
        meta: { creator: full(s) },
        rows: [
          ['Name', 'Rolle', 'E-Mail', 'Telefon', 'Bemerkung'],
          [full(s), 'Projektleitung', s.email, s.phone, 'Budgetverantwortung'],
          [full(o[0]!), 'Architektur', o[0]!.email, o[0]!.phone, '-'],
          ...(cell ? [[cell, 'Test', '-', '-', '-']] : []),
          ...lines.map((l) => ['-', '-', '-', '-', l]),
        ],
      },
    ],
  },
  {
    id: 'notes-en-md',
    sites: ['file'],
    keep: ['Weekly sync', 'Jira', 'May', 'SOW', 'Best regards'],
    docs: ({ s, o, lines, file }) => [
      {
        path: `Notes/${file ?? 'weekly-sync'}.md`,
        kind: 'md',
        rows: one(
          '# Weekly sync',
          '',
          `Attendees: ${full(s)}, ${full(o[0]!)} (${o[0]!.email})`,
          `- ${s.first} will update the Jira board before May.`,
          `- Action: ${o[0]!.last} sends the SOW to ${s.email}.`,
          ...lines,
          '',
          'Best regards,',
          full(s),
        ),
      },
    ],
  },
];

// ---- operators: names --------------------------------------------------------------------------------------------

interface Variant {
  id: string;
  line?: string;
  cell?: string;
  file?: string;
  planted?: Planted[];
  keep?: string[];
  /** More files with these lines, for mentions that only occur outside the seed. */
  extra?: string[][];
}

interface NameOp {
  op: string;
  about: string;
  /** Default: Anna Müller, Tobias Quaschning, Sabine Wolf, Jürgen Weißhaupt. */
  people?: () => Person[];
  others?: (p: Person) => Person[];
  answers?: boolean;
  variants(p: Person): Variant[];
}

const SUBJECTS: Who[] = ['anna', 'tobias', 'sabine', 'juergen'];
const R = PEOPLE.rolf;

const NAME_OPS: NameOp[] = [
  {
    op: 'case',
    about: 'capitals and lower case',
    variants: (p) => [
      { id: 'upper-full', line: `Rückmeldung von ${up(full(p))} fehlt noch.`, cell: up(full(p)) },
      { id: 'upper-last', line: `Bitte ${up(p.last)} informieren.` },
      { id: 'upper-line', line: `OFFENER PUNKT: ${up(full(p))} KLÄRT DAS BUDGET` },
      { id: 'lower-full', line: `abstimmung mit ${low(full(p))} am montag.`, cell: low(full(p)) },
      { id: 'lower-last', line: `ping an ${low(p.last)} wegen budget` },
      { id: 'upper-file', file: `${up(p.last)}_Notizen` },
    ],
  },
  {
    op: 'genitive',
    about: 'Müllers, Müller’s, Müller\'s',
    variants: (p) => [
      { id: 's', line: `${gen(p.last)} Team liefert bis Freitag.` },
      { id: 'first-s', line: `${gen(p.first)} Urlaub verschiebt den Termin.` },
      { id: 'full-s', line: `Laut ${p.first} ${gen(p.last)} Einschätzung ist das Risiko gering.` },
      { id: 'apostrophe-s', line: `${p.last}'s team will deliver on Friday.` },
      { id: 'typographic', line: `${p.last}’s update is pending.` },
      { id: 'upper-s', line: `${up(p.last)}S TEAM` },
    ],
  },
  {
    op: 'umlaut',
    about: 'Müller, Mueller, Muller',
    variants: (p) =>
      !hasUmlaut(p)
        ? []
        : [
            { id: 'ue', line: `${hon(p)} ${ascii(p.last)} hat zugesagt.`, cell: `${ascii(p.first)} ${ascii(p.last)}`, file: `Protokoll_${ascii(p.last)}` },
            { id: 'bare', line: `${hon(p)} ${bare(p.last)} hat zugesagt.`, cell: `${bare(p.first)} ${bare(p.last)}` },
            { id: 'ue-full', line: `${ascii(full(p))} übernimmt den Test.` },
            { id: 'upper-ue', line: `Freigabe: ${up(ascii(p.last))}` },
          ],
  },
  {
    op: 'double-surname',
    about: 'hyphenated double surnames',
    answers: true,
    people: () => [
      { ...PEOPLE.anna, last: 'Müller-Hartmann', email: 'anna.mueller-hartmann@helix-logistik.de' },
      { ...PEOPLE.tobias, last: 'Quaschning-Lindqvist', email: 'tobias.quaschning-lindqvist@nordwerk-it.de' },
    ],
    variants: (p) => [
      { id: 'full', line: `${full(p)} übernimmt den Test.`, cell: full(p) },
      { id: 'honorific', line: `${hon(p)} ${p.last} meldet sich.` },
      { id: 'genitive', line: `${gen(p.last)} Bericht liegt vor.` },
      { id: 'first-part', line: `${hon(p)} ${p.last.split('-')[0]} meldet sich.` },
      { id: 'labelled-list', line: `Teilnehmer: ${full(p)}, ${full(R)}` },
    ],
  },
  {
    op: 'particle',
    about: 'van der, von, de la, dos',
    answers: true,
    people: () => [
      person('Lukas', 'van der Berg', 'm', 'lukas.vanderberg@nordwerk-it.de', '+31 20 794 6612'),
      person('Friederike', 'von Thurn', 'f', 'friederike.vonthurn@helix-logistik.de', '+49 89 2190 4471'),
      person('Carmen', 'de la Cruz', 'f', 'carmen.delacruz@nordwerk-it.de', '+34 91 522 6870'),
      person('Bruno', 'dos Santos', 'm', 'bruno.dos-santos@helix-logistik.de', '+351 21 342 7788'),
    ],
    variants: (p) => [
      { id: 'full', line: `${full(p)} übernimmt den Test.`, cell: full(p) },
      { id: 'honorific', line: `${hon(p)} ${p.last} meldet sich.` },
      { id: 'sentence-start', line: `${p.last[0]!.toUpperCase()}${p.last.slice(1)} hat zugesagt.` },
      { id: 'alone', line: `Rückfrage an ${p.last}.` },
      { id: 'last-first', line: `${p.last}, ${p.first} (extern)`, cell: `${p.last}, ${p.first}` },
      { id: 'upper', line: `${up(full(p))} FEHLT` },
    ],
  },
  {
    op: 'title',
    about: 'Dr., Prof., Herr/Frau, Mr/Ms',
    variants: (p) => [
      { id: 'dr', line: `Dr. ${full(p)} hat das Konzept geprüft.`, cell: `Dr. ${full(p)}` },
      { id: 'prof-dr', line: `Prof. Dr. ${full(p)} leitet den Workshop.` },
      { id: 'herr-frau', line: `${hon(p)} ${p.last} ist im Urlaub.` },
      { id: 'herr-frau-dr', line: `${hon(p)} Dr. ${p.last} ist im Urlaub.` },
      { id: 'mr-ms', line: `${p.gender === 'f' ? 'Ms' : 'Mr'} ${p.last} will join the call.` },
      { id: 'mr-ms-dot', line: `${p.gender === 'f' ? 'Ms.' : 'Mr.'} ${p.last} will join the call.` },
      { id: 'hr-fr', line: `${p.gender === 'f' ? 'Fr.' : 'Hr.'} ${p.last} fehlt entschuldigt.` },
      { id: 'dipl-ing', line: `Dipl.-Ing. ${full(p)} prüft die Statik.` },
    ],
  },
  {
    op: 'initials',
    about: 'AM, A. Müller, Müller, A.',
    variants: (p) => [
      { id: 'brackets', line: `Offene Punkte (${initials(p)}) bis Freitag.`, planted: [{ value: initials(p), kind: 'name' }] },
      { id: 'line-start', line: `${initials(p)}: prüft das Budget.`, planted: [{ value: initials(p), kind: 'name' }] },
      { id: 'cell', cell: initials(p), planted: [{ value: initials(p), kind: 'name' }] },
      { id: 'first-initial', line: `${p.first[0]}. ${p.last} übernimmt.` },
      { id: 'last-initial', line: `${p.last}, ${p.first[0]}. übernimmt.` },
    ],
  },
  {
    op: 'last-first',
    about: '"Last, First", also next to an email',
    variants: (p) => [
      { id: 'plain', line: `Rückmeldung: ${p.last}, ${p.first} (Architektur)`, cell: `${p.last}, ${p.first}` },
      { id: 'with-email', line: `${p.last}, ${p.first} <${p.email}>` },
      { id: 'into-email', line: `${p.last}, ${p.email}` },
      { id: 'initial', line: `${p.last}, ${p.first[0]}.` },
      { id: 'upper', line: `${up(p.last)}, ${p.first}` },
    ],
  },
  {
    op: 'glued',
    about: 'punctuation, brackets, underscores around a name',
    variants: (p) => [
      { id: 'underscore', line: `Datei _${p.last}_ prüfen` },
      { id: 'parens', line: `Verantwortlich (${p.last})` },
      { id: 'colon', line: `${p.last}: offen` },
      { id: 'square', line: `[${p.last}] Review` },
      { id: 'quotes', line: `„${full(p)}“ hat zugesagt.` },
      { id: 'slash', line: `Abstimmung ${p.last}/${R.last}` },
      { id: 'hash', line: `Tag: #${p.last}` },
      { id: 'angle', line: `<${full(p)}>` },
      { id: 'bold', line: `**${p.last}** prüft.` },
      { id: 'semicolon', line: `${full(p)};${full(R)}` },
      { id: 'dash', line: `Owner—${p.last}—Review` },
      { id: 'tab', line: `${full(p)}\t${p.email}` },
    ],
  },
  {
    op: 'file-name',
    about: 'names in file and folder names',
    variants: (p) => [
      { id: 'underscore', file: `Protokoll_${p.last}` },
      { id: 'full', file: `${p.first}_${p.last}_CV` },
      { id: 'camel', file: `Protokoll${p.last.replace(/[\s-]/g, '')}` },
      { id: 'spaced', file: `${p.last} ${p.first} - Statusbericht` },
      { id: 'date', file: `2026-03-14_${p.last}` },
      { id: 'ascii', file: `Notizen_${ascii(p.first)}_${ascii(p.last)}` },
    ],
  },
  {
    op: 'mention',
    about: 'emails, @mentions, logins',
    variants: (p) => [
      { id: 'at-dotted', line: `@${low(ascii(p.first))}.${low(ascii(core(p)))} bitte prüfen` },
      { id: 'at-login', line: `@${login(p)} bitte prüfen`, planted: [{ value: login(p), kind: 'login' }] },
      { id: 'jira', line: `[~${login(p)}] bitte freigeben`, planted: [{ value: login(p), kind: 'login' }] },
      { id: 'email-initial', line: `Kontakt: ${low(p.first[0]!)}.${low(ascii(core(p)))}@helix-logistik.de`, planted: [{ value: `${low(p.first[0]!)}.${low(ascii(core(p)))}@helix-logistik.de`, kind: 'email' }] },
      { id: 'email-login', line: `Kontakt: ${login(p)}@nordwerk-it.de`, planted: [{ value: `${login(p)}@nordwerk-it.de`, kind: 'email' }, { value: login(p), kind: 'login' }] },
      { id: 'freemail', line: `privat: ${low(ascii(p.first))}.${low(ascii(core(p)))}@gmail.com`, planted: [{ value: `${low(ascii(p.first))}.${low(ascii(core(p)))}@gmail.com`, kind: 'email' }] },
      { id: 'mailto', line: `[Mail](mailto:${p.email})` },
      { id: 'upper-email', line: `CC: ${up(p.email)}` },
    ],
  },
  {
    op: 'position',
    about: 'at line starts and ends, alone on a line',
    variants: (p) => [
      { id: 'alone', line: full(p) },
      { id: 'last-alone', line: p.last },
      { id: 'end', line: `Freigabe durch ${full(p)}` },
      { id: 'start', line: `${full(p)} gibt frei.` },
      { id: 'list', line: `- [ ] ${p.last} klärt das Budget` },
      { id: 'quote', line: `> ${full(p)} schrieb:` },
      { id: 'numbered', line: `1. ${p.last}` },
      { id: 'labelled-list', line: `Teilnehmer: ${full(p)}, ${full(R)}` },
      { id: 'section-caps', line: `§ 5 ${up(p.last)} haftet für Schäden.` },
      { id: 'number-caps', line: `Nr. 3 ${up(p.last)}, siehe Anlage` },
    ],
  },
  {
    op: 'cell',
    about: 'whole values in person columns',
    variants: (p) => [
      { id: 'full', cell: full(p) },
      { id: 'last-first', cell: `${p.last}, ${p.first}` },
      { id: 'extern', cell: `${full(p)} (extern)` },
      { id: 'two', cell: `${full(p)}; ${full(R)}` },
      { id: 'with-email', cell: `${full(p)} <${p.email}>` },
      { id: 'last-only', cell: p.last },
      { id: 'first-only', cell: p.first },
      { id: 'initial', cell: `${p.first[0]}. ${p.last}` },
      { id: 'padded', cell: `  ${full(p)}  ` },
    ],
  },
  {
    op: 'other-file',
    about: 'a mention only in another file, files in both orders',
    variants: (p) => [
      { id: 'genitive', extra: [[`${gen(p.last)} Rückmeldung fehlt.`]] },
      { id: 'spellings', extra: [[`${hon(p)} ${p.last} meldet sich.`], [`${up(p.last)}: ok`], [`Gruß an ${ascii(p.last)}`]] },
      { id: 'first-name', extra: [[`${p.first} ist ab Montag im Urlaub.`]] },
      { id: 'login', extra: [[`commit by ${login(p)}`]], planted: [{ value: login(p), kind: 'login' }] },
    ],
  },
  {
    op: 'shared-first-name',
    about: 'two people with the same first name',
    answers: true,
    others: (p) => [person(p.first, 'Schmidt', p.gender, `${low(ascii(p.first))}.schmidt@nordwerk-it.de`, '+49 69 7788 9900'), PEOPLE.priya],
    variants: (p) => [{ id: 'both', line: `${p.first} (${p.last}) und ${p.first} (Schmidt) stimmen sich ab.` }],
  },
  {
    op: 'word-name',
    about: 'surnames that are words, next to the word itself',
    people: () => [
      person('Kai', 'Lange', 'm', 'kai.lange@helix-logistik.de', '+49 351 4401 2210'),
      person('Paul', 'Best', 'm', 'paul.best@helix-logistik.de', '+49 221 5544 3321'),
      person('Eva', 'May', 'f', 'eva.may@nordwerk-it.de', '+49 621 7733 1122'),
      PEOPLE.sabine,
    ],
    answers: true,
    variants: (p) => {
      const word: Record<string, string> = { Lange: 'Das dauert noch lange.', Best: 'Best Practices sind dokumentiert.', May: 'The review is in May.', Wolf: 'Werk Wolfsburg' };
      const keep = word[p.last]!;
      return [
        { id: 'honorific', line: `${hon(p)} ${p.last} sagt: ${keep}`, keep: [keep] },
        { id: 'full', line: `${full(p)} sagt: ${keep}`, keep: [keep] },
        { id: 'genitive', line: `${gen(p.last)} Team. ${keep}`, keep: [keep] },
        { id: 'alone', line: `Rückfrage an ${p.last}. ${keep}`, keep: [keep] },
      ];
    },
  },
  {
    op: 'company-like-name',
    about: 'a company named like a person in the file (Kahler IT AG and Anselm Kähler)',
    answers: true,
    variants: (p) => {
      const w = surnameWords(p.last).pop()!;
      return [
        { id: 'ascii', line: `Die ${ascii(w)} IT AG liefert die Lizenzen, ${full(p)} prüft die Rechnung.` },
        { id: 'bare', line: `Angebot der ${bare(w)} Consulting GmbH liegt vor; ${hon(p)} ${p.last} gibt frei.` },
        { id: 'same', line: `${w} Software GmbH ist Unterauftragnehmer. Ansprechpartner dort ist nicht ${full(p)}.` },
        { id: 'domain', line: `Rechnung an info@${low(ascii(w))}-it.de, Kopie an ${p.email}.` },
      ];
    },
  },
];

// ---- operators: words that must stay ------------------------------------------------------------------------------

interface KeepOp {
  op: string;
  about: string;
  lines: string[];
  keep: string[];
}

const KEEP_OPS: KeepOp[] = [
  {
    op: 'keep-compound',
    about: 'German compounds, also with short parts',
    lines: [
      'Das Monatsabo kostet 49 EUR je Nutzer.',
      'Monatsabo und Jahresabo werden im April verlängert.',
      'Kundenapp und Kundenportal laufen stabil.',
      'Der Rollout-Plan steht, der Testlauf ist grün.',
      'Datenbus-Anbindung offen, Lizenzpool erschöpft.',
      'Chatbot, Webhook und Abo-Modell sind freigegeben.',
      'Teamevent im Juli; Werkzeugbox bestellt.',
    ],
    keep: ['Monatsabo', 'Jahresabo', 'Kundenapp', 'Kundenportal', 'Rollout-Plan', 'Testlauf', 'Datenbus-Anbindung', 'Lizenzpool', 'Chatbot', 'Webhook', 'Abo-Modell', 'Teamevent', 'Werkzeugbox'],
  },
  {
    op: 'keep-product',
    about: 'products and tools',
    lines: [
      'Migration von SAP nach S/4HANA, Tickets in Jira, Ablage in SharePoint.',
      'Abstimmung in Teams, Doku in Confluence, Monitoring mit Grafana.',
      'ServiceNow und Salesforce sind angebunden; Okta, Miro und Webex auch.',
      'Workday-Schnittstelle und Power BI Bericht.',
      'Deployment mit Kubernetes und Terraform über GitLab.',
    ],
    keep: ['SAP', 'S/4HANA', 'Jira', 'SharePoint', 'Teams', 'Confluence', 'Grafana', 'ServiceNow', 'Salesforce', 'Okta', 'Miro', 'Webex', 'Workday-Schnittstelle', 'Power BI', 'Kubernetes', 'Terraform', 'GitLab'],
  },
  {
    op: 'keep-role',
    about: 'roles and bodies',
    lines: [
      'Projektleiterin, Scrum Master und Product Owner sind informiert.',
      'Werkstudent und Sachbearbeiterin prüfen die Belege.',
      'Der Lenkungskreis tagt; PMO und CIO sind eingeladen.',
      'Teamleitung Logistik und Fachbereich Einkauf stimmen zu.',
    ],
    keep: ['Projektleiterin', 'Scrum Master', 'Product Owner', 'Werkstudent', 'Sachbearbeiterin', 'Lenkungskreis', 'PMO', 'CIO', 'Teamleitung', 'Fachbereich Einkauf'],
  },
  {
    op: 'keep-month',
    about: 'months and dates',
    lines: ['Go-Live im Mai, Hypercare bis Juni.', 'Start am 3. März, Ende im August.', 'Deadline: April 2026.', 'Kick-off in May, review in June.', 'Termine: 25/Jan/26 und 03-Mar-2026.'],
    keep: ['Mai', 'Juni', 'März', 'August', 'April', 'May', 'June', 'Jan', 'Mar'],
  },
  {
    op: 'keep-city',
    about: 'cities, also with several parts',
    lines: [
      'Standorte: Berlin, Frankfurt am Main und Limbach-Oberfrohna.',
      'Workshop in Garmisch-Partenkirchen, danach St. Gallen.',
      'Lager in Halle (Saale) und Mülheim an der Ruhr.',
      'Büro in Bad Homburg, Kunde in Freiburg im Breisgau.',
      'Rechenzentrum Castrop-Rauxel, Backup in Wien und Zürich.',
    ],
    keep: ['Berlin', 'Frankfurt am Main', 'Limbach-Oberfrohna', 'Garmisch-Partenkirchen', 'St. Gallen', 'Halle (Saale)', 'Mülheim an der Ruhr', 'Bad Homburg', 'Freiburg im Breisgau', 'Castrop-Rauxel', 'Wien', 'Zürich'],
  },
  {
    op: 'keep-ticket',
    about: 'ticket keys, also with name-like prefixes',
    lines: ['PLM-748, OPS-1203 und SAP-1234 sind erledigt.', 'MAX-77 und EVA-3 blockieren das Release.', 'Siehe ANNA-12 und BEST-42.'],
    keep: ['PLM-748', 'OPS-1203', 'SAP-1234', 'MAX-77', 'EVA-3', 'ANNA-12', 'BEST-42'],
  },
  {
    op: 'keep-word-name',
    about: 'words that are also names',
    lines: [
      'Best Practices sind dokumentiert.',
      'Das Kind-Ticket hängt am Epic.',
      'We may need more time; the review is in May.',
      'Workshop in Paris, danach Berlin.',
      'Das dauert noch lange, sagt der Lenkungskreis.',
      'Der Wolf im Schafspelz: Schatten-IT.',
      'Frank und frei: das Budget reicht nicht.',
      'Im Ernst, die Lizenzen fehlen.',
      'Mark the ticket as done. Will this work? Grant access to the repo.',
    ],
    keep: ['Best Practices', 'Kind-Ticket', 'may', 'May', 'Paris', 'lange', 'Wolf', 'Frank', 'Ernst', 'Mark', 'Will', 'Grant'],
  },
  {
    op: 'keep-english',
    about: 'English common words',
    lines: ['Please review the summary and update the risk log.', 'Next steps: Migration, Testing, Go-Live.', 'Owner: tbd. Status: Green. Hope this helps.', 'Lessons Learned and Root Cause are in the wiki.'],
    keep: ['Migration', 'Testing', 'Go-Live', 'Green', 'Hope', 'Lessons Learned', 'Root Cause'],
  },
  {
    op: 'keep-closing',
    about: 'a closing followed by a team, not a person',
    lines: ['Viele Grüße\nProjektteam Logistik', 'Thanks\nService Desk Nord', 'Best regards\nRelease Management'],
    keep: ['Projektteam Logistik', 'Service Desk Nord', 'Release Management'],
  },
  {
    op: 'keep-article',
    about: 'words after das/ein/im/zum',
    lines: ['Das Kind, ein Wolf, im Mai, zum Paris-Termin.', 'Der Koch der Kantine kündigt.', 'Das Quorum fehlt, ein Rebriefing folgt.', 'Im Hypercare zum Deep-Dive, per Hotfix.'],
    keep: ['Kind', 'Wolf', 'Mai', 'Paris-Termin', 'Koch', 'Quorum', 'Rebriefing', 'Hypercare', 'Deep-Dive', 'Hotfix'],
  },
];

// ---- operators: the AI's answer ------------------------------------------------------------------------------

/**
 * Answer templates. {A} is the operator's person, {B} the first other person; .f first name, .l surname, .mail
 * email, .hon Herr/Frau. Pipes change how a slot is written: up, low, gen (genitive), br (line break inside),
 * mark ([[…]] around the stand-in only), mark-sp, mark-gen ([[Beckers]]), mark-br, single ([…] on both sides),
 * broken ([[… on both sides), echo (the stand-in surname as an ordinary word, on both sides).
 */
const ANSWER_OPS: { id: string; text: string }[] = [
  { id: 'plain', text: 'Zusammenfassung: {A} verantwortet den Rollout-Plan. {A.l} sieht ein Risiko im Budget; {B} klärt das bis Freitag mit {A.f}.' },
  { id: 'english', text: 'Summary: {A} owns the migration and {B.l} reviews it. Ask {A.f} before May.' },
  { id: 'genitive', text: '{A.l|gen} Team liefert, {A.f|gen} Urlaub verschiebt den Termin.' },
  { id: 'possessive', text: "{A.l}'s team delivers; {B.f}'s vacation moves the date." },
  { id: 'caps', text: 'OFFEN: {A|up} UND {B.l|up}.' },
  { id: 'lower', text: 'cc {A|low}, {B.l|low}' },
  { id: 'alone', text: '{A.f} und {B.f} sind informiert. Rückfrage an {A.l}, Kopie an {B.l}.' },
  { id: 'line-break', text: 'Verantwortlich:\n{A|br}\nVertretung: {B|br}' },
  { id: 'markdown', text: '**{A}** übernimmt; _{B.l}_ prüft. [{A}](mailto:{A.mail})' },
  { id: 'title', text: '{A.hon} {A.l} und Dr. {B} stimmen zu.' },
  { id: 'list', text: '- {A}\n- {B}\n- {A.l}, {A.f}' },
  { id: 'table', text: '| Name | Rolle |\n|---|---|\n| {A} | PL |\n| {B} | Architektur |' },
  { id: 'json', text: '{"owner": "{A}", "reviewer": "{B.l}"}' },
  { id: 'json-escapes', text: '{"note": "Verantwortlich:\\n{A}\\tVertretung:\\n{B.l}"}' },
  { id: 'marks-kept', text: '{A|mark} verantwortet; {B.l|mark}s Team prüft.' },
  { id: 'marks-spaces', text: '{A|mark-sp} und {B|mark-sp}' },
  { id: 'marks-genitive-inside', text: '{A.l|mark-gen} Team liefert.' },
  { id: 'marks-line-break', text: '{A|mark-br} hat zugesagt.' },
  { id: 'marks-first-only', text: '{A.f|mark} {A.l} hat zugesagt.' },
  { id: 'single-brackets', text: '{A|single} hat zugesagt.' },
  { id: 'broken-marks', text: '{A|broken} hat zugesagt.' },
  { id: 'echo', text: 'Ein {A.l|echo} ist kein Name. {A} bleibt.' },
];

interface Names {
  f: string;
  l: string;
  full: string;
  mail: string;
  hon: string;
}

function renderAnswer(text: string, a: Names, b: Names, side: 'stand-in' | 'real', echo: string): string {
  return text.replace(/\{([AB])(?:\.(f|l|mail|hon))?(?:\|([a-z-]+))?\}/g, (_, who: string, part: string | undefined, pipe: string | undefined) => {
    const n = who === 'A' ? a : b;
    const v = part === 'f' ? n.f : part === 'l' ? n.l : part === 'mail' ? n.mail : part === 'hon' ? n.hon : n.full;
    const si = side === 'stand-in';
    switch (pipe) {
      case 'up':
        return up(v);
      case 'low':
        return low(v);
      case 'gen':
        return gen(v);
      case 'br':
        return v.replace(/ /g, '\n');
      case 'mark':
        return si ? `[[${v}]]` : v;
      case 'mark-sp':
        return si ? `[[ ${v} ]]` : v;
      case 'mark-gen':
        return si ? `[[${gen(v)}]]` : gen(v);
      case 'mark-br':
        return si ? `[[${v.replace(/ /g, '\n')}]]` : v.replace(/ /g, '\n');
      case 'single':
        return `[${v}]`;
      case 'broken':
        return `[[${v}]`;
      case 'echo':
        return echo;
      default:
        return v;
    }
  });
}

// ---- mutants ----------------------------------------------------------------------------------------------------

export interface Mutant {
  id: string;
  op: string;
  variant: string;
  seed: string;
  docs: Doc[];
  people: Person[];
  extraPlanted: Planted[];
  keep: string[];
  /** Lines with a mention of people[0], for the consistency check. */
  lines: string[];
  answers?: boolean;
  /** The unchanged seed with this cast: other mutants with the same cast report only what fails beyond it. */
  baseline?: boolean;
  /** A second job that continues from the first one's restore file. */
  followUp?: (standIn: Names) => { docs: Doc[]; people: Person[]; collide?: boolean };
}

export function buildMutants(): Mutant[] {
  const out: Mutant[] = [];
  for (const seed of SEEDS) {
    const s = PEOPLE.anna;
    out.push({ id: `identity@${seed.id}`, op: 'identity', variant: 'seed', baseline: true, seed: seed.id, docs: seed.docs({ s, o: OTHERS, lines: [] }), people: [s, ...OTHERS], extraPlanted: [], keep: seed.keep, lines: [], answers: true });
  }
  for (const op of NAME_OPS) {
    const people = op.people?.() ?? SUBJECTS.map((w) => PEOPLE[w]);
    for (const p of people) {
      const o = op.others?.(p) ?? OTHERS;
      for (const [vi, v] of op.variants(p).entries()) {
        const forms: ['line' | 'cell' | 'file' | 'extra', Partial<Slots>][] = [];
        if (v.line !== undefined) forms.push(['line', { lines: [v.line] }]);
        if (v.cell !== undefined) forms.push(['cell', { cell: v.cell }]);
        if (v.file !== undefined) forms.push(['file', { file: v.file }]);
        if (v.extra) forms.push(['extra', {}]);
        for (const [site, slot] of forms) {
          for (const seed of SEEDS) {
            if ((site === 'cell' || site === 'file') && !seed.sites.includes(site)) continue;
            const docs = seed.docs({ s: p, o, lines: [], ...slot });
            if (site === 'extra') v.extra!.forEach((rows, i) => docs.push({ path: `Notizen/notiz-${i + 1}.txt`, kind: 'txt', rows: rows.map((r) => [r]) }));
            out.push({
              id: `${op.op}/${v.id}${forms.length > 1 ? `:${site}` : ''}/${p.last}@${seed.id}`,
              op: op.op,
              variant: forms.length > 1 ? `${v.id}:${site}` : v.id,
              seed: seed.id,
              docs,
              people: [p, ...o],
              extraPlanted: v.planted ?? [],
              keep: [...seed.keep, ...(v.keep ?? [])],
              lines: site === 'line' ? [v.line!] : site === 'extra' ? v.extra!.flat() : [],
              answers: op.answers && vi === 0,
            });
          }
        }
      }
    }
  }
  for (const op of KEEP_OPS) {
    for (const seed of SEEDS) {
      const s = PEOPLE.anna;
      out.push({ id: `${op.op}@${seed.id}`, op: op.op, variant: 'all', seed: seed.id, docs: seed.docs({ s, o: OTHERS, lines: op.lines }), people: [s, ...OTHERS], extraPlanted: [], keep: [...seed.keep, ...op.keep], lines: [] });
    }
  }
  // reconstruction: a second folder masked with the first one's restore file
  for (const seed of SEEDS) {
    const s = PEOPLE.anna;
    const docs = seed.docs({ s, o: OTHERS, lines: [] });
    out.push({
      id: `follow-up/same-people@${seed.id}`,
      op: 'follow-up',
      variant: 'same-people',
      seed: seed.id,
      docs,
      people: [s, ...OTHERS],
      extraPlanted: [],
      keep: seed.keep,
      lines: [],
      followUp: () => ({ docs: [...seed.docs({ s, o: OTHERS, lines: [`${hon(s)} ${s.last} übernimmt ab April.`] }), { path: 'Neu/team.txt', kind: 'txt', rows: one(`Neu im Team: ${full(PEOPLE.claire)} (${PEOPLE.claire.email})`) }], people: [s, ...OTHERS, PEOPLE.claire] }),
    });
    out.push({
      id: `follow-up/real-person-named-like-a-stand-in@${seed.id}`,
      op: 'follow-up',
      variant: 'real-person-named-like-a-stand-in',
      seed: seed.id,
      docs,
      people: [s, ...OTHERS],
      extraPlanted: [],
      keep: seed.keep,
      lines: [],
      followUp: (sub) => {
        const twin = person(sub.f, sub.l, s.gender, `${low(ascii(sub.f))}.${low(ascii(sub.l))}@nordwerk-it.de`, '+49 40 1122 3344');
        return { docs: [...seed.docs({ s, o: OTHERS, lines: [] }), { path: 'Neu/team.txt', kind: 'txt', rows: one(`Neu im Team: ${full(twin)} (${twin.email})`, `${hon(twin)} ${twin.last} übernimmt den Test.`) }], people: [s, ...OTHERS, twin], collide: true };
      },
    });
  }
  // the unchanged seed with each operator's own cast (Lukas van der Berg, Kai Lange): reported under that
  // operator as variant "cast", and the baseline for the operator's other variants
  const have = new Set(out.filter((m) => m.baseline).map((m) => castKey(m)));
  for (const m of [...out]) {
    const key = castKey(m);
    if (have.has(key)) continue;
    have.add(key);
    const seed = SEEDS.find((x) => x.id === m.seed)!;
    const [s, ...o] = m.people;
    const op = m.people.every((p) => Object.values(PEOPLE).includes(p)) ? 'identity' : m.op;
    out.push({ id: `${op}/cast/${s!.last}@${seed.id}`, op, variant: `cast/${s!.last}`, baseline: true, seed: seed.id, docs: seed.docs({ s: s!, o, lines: [] }), people: m.people, extraPlanted: [], keep: seed.keep, lines: [], answers: true });
  }
  return out;
}

/** Seed and people of a mutant. */
const castKey = (m: Mutant) => `${m.seed}|${m.people.map(full).join(',')}`;

// operators whose leaks show on some seeds only (a dotted login, a surname-first file name): every seed runs
const EVERY_SEED = new Set(['mention', 'file-name']);

/** The CI subset: every operator and variant once, on one seed each (rotating), first person only. */
export function quickMutants(all: Mutant[]): Mutant[] {
  const seen = new Set<string>();
  let i = 0;
  const pick: Mutant[] = [];
  for (const m of all) {
    if (EVERY_SEED.has(m.op)) {
      pick.push(m);
      continue;
    }
    const key = `${m.op}/${m.variant}`;
    if (seen.has(key)) continue;
    const want = SEEDS[i % SEEDS.length]!.id;
    // the variant's rotating seed if it supports the site, else the first seed it runs on
    const sameKey = all.filter((x) => `${x.op}/${x.variant}` === key && x.people[0] === m.people[0]);
    const chosen = sameKey.find((x) => x.seed === want) ?? sameKey[0]!;
    seen.add(key);
    pick.push(chosen);
    i++;
  }
  return pick;
}

// ---- running a job ----------------------------------------------------------------------------------------------

const SILENT: NerModel = { id: 'silent', detect: async (texts) => texts.map(() => []) };

/**
 * A fake model that labels exactly the planted people's names, as one span per name, the planted companies with
 * the words up to their legal form (Helix Logistik GmbH), never inside an email or a host name, and the planted
 * streets with their number and postcode (Hauptstraße 12, 80331), as the model marks an address.
 */
function oracle(people: Person[], keep: string[]): NerModel {
  const words = [...new Set(people.flatMap((p) => [p.first, ...surnameWords(p.last)]))].filter((w) => w.length > 1);
  const orgs = LITERALS.filter((l) => l.kind === 'org').map((l) => l.value);
  const streets = LITERALS.filter((l) => l.kind === 'street').map((l) => l.value);
  const streetRe = new RegExp(`(?<![\\p{L}])(?:${streets.join('|')})[ \\t]+\\d{1,4}[a-z]?(?:,[ \\t]*\\d{5})?`, 'gu');
  const orgRe = new RegExp(`(?<![\\p{L}\\p{N}@.-])(?:${orgs.join('|')})(?:(?:[ \\t]+\\p{Lu}[\\p{L}&]*){0,2}[ \\t]+(?:GmbH|AG|SE|KG))?(?![\\p{L}\\p{N}]|[.-][\\p{L}\\p{N}])`, 'gu');
  const re = new RegExp(`(?<![\\p{L}\\p{N}@._])(?:${words.map(variantSource).join('|')})(?:s|'s|’s)?(?![\\p{L}\\p{N}@]|[._][\\p{L}\\p{N}])`, 'giu');
  // one name runs on along its line, as the model reads it: never across a line break or into the next cell
  const join = /^(?:[ \t-]+|[ \t]+(?:(?:van|von|der|den|de|la|dos|da|del|zu)[ \t]+)+)$/i;
  return {
    id: 'oracle',
    async detect(texts) {
      return texts.map((t) => {
        const spans: NerSpan[] = [];
        for (const m of blank(t, keep).matchAll(re)) {
          const prev = spans[spans.length - 1];
          if (prev && join.test(t.slice(prev.end, m.index))) prev.end = m.index + m[0].length;
          else {
            const lead = /(?:(?:van|von|de|dos|da)(?:\s+(?:der|den|la))?\s+)$/i.exec(t.slice(Math.max(0, m.index - 12), m.index));
            spans.push({ start: m.index - (lead?.[0].length ?? 0), end: m.index + m[0].length, label: 'person', score: 0.95 });
          }
        }
        for (const m of t.matchAll(orgRe)) spans.push({ start: m.index, end: m.index + m[0].length, label: 'org', score: 0.95 });
        for (const m of t.matchAll(streetRe)) spans.push({ start: m.index, end: m.index + m[0].length, label: 'address', score: 0.95 });
        return spans.sort((a, b) => a.start - b.start);
      });
    },
  };
}

interface JobRun {
  job: MaskJob;
  ins: Map<string, Uint8Array>;
  outs: Map<string, { path: string; bytes: Uint8Array } | null>;
}

async function runJob(env: Env, docs: Doc[], mode: Mode, opts: Options, people: Person[], keep: string[], extra: Partial<JobOptions> = {}): Promise<JobRun> {
  const ins = new Map<string, Uint8Array>();
  for (const d of docs) ins.set(d.path, await build(d));
  const job = new MaskJob(env.lex, env.registry, { seed: 'mutate', ...opts, ...extra } as Partial<JobOptions>);
  const file = (path: string) => {
    const bytes = ins.get(path)!;
    return { path, size: bytes.length, read: async () => bytes };
  };
  for (const d of docs) await job.scanFile(file(d.path));
  await job.classify(mode === 'silent' ? SILENT : oracle(people, keep));
  const outs = new Map<string, { path: string; bytes: Uint8Array } | null>();
  for (const d of docs) outs.set(d.path, await job.writeFile(file(d.path)));
  return { job, ins, outs };
}

// ---- invariants -------------------------------------------------------------------------------------------------

export type Invariant = 'leak' | 'restore' | 'answer' | 'written' | 'parse' | 'consistent' | 'deterministic' | 'order' | 'keep';

export interface Failure {
  inv: Invariant;
  /** 1 leak or wrong name restored, 2 broken file, 3 over-masking or unstable stand-ins, 4 cosmetic. */
  harm: 1 | 2 | 3 | 4;
  /** What failed, without positions: the same defect has the same signature in every mutant. */
  sig: string;
  detail: string;
  /** The answer variant, for answer failures. */
  via?: string;
}

const HARM: Record<Invariant, 1 | 2 | 3 | 4> = { leak: 1, restore: 1, answer: 1, written: 2, parse: 2, consistent: 3, deterministic: 3, order: 3, keep: 3 };

/** Runs one mutant and checks every invariant. */
export async function check(env: Env, m: Mutant, mode: Mode, opts: Options, deep = false): Promise<Failure[]> {
  const fails: Failure[] = [];
  const fail = (inv: Invariant, sig: string, detail: string, harm = HARM[inv], via?: string) => fails.push({ inv, harm, sig, detail, via });
  const run = await runJob(env, m.docs, mode, opts, m.people, m.keep);
  const { job } = run;
  const masker = job.getMasker();
  const inViews = new Map<string, string[]>();
  for (const d of m.docs) inViews.set(d.path, extractViews(run.ins.get(d.path)!, d.path));
  const planted = plantedOf(m.people, m.extraPlanted).filter((v) => m.docs.some((d) => findValue([d.path, ...inViews.get(d.path)!].map((t) => blank(t, m.keep)), v)));

  // 1. every file is written, and still parses with the same structure
  for (const d of m.docs) {
    const o = run.outs.get(d.path);
    if (!o) {
      const r = job.files.get(d.path);
      fail('written', `${r?.reason}: ${(r?.detail ?? '').replace(/\(.*$/, '').replace(/\d+/g, '#').slice(0, 60)}`, `${d.path} skipped: ${r?.reason} ${r?.detail ?? ''}`);
      continue;
    }
    const p = parseProblem(d, run.ins.get(d.path)!, o.bytes);
    if (p) fail('parse', p.replace(/\d+/g, '#'), `${d.path}: ${p}`);
  }

  // 2. no planted value survives, in any part or in the output path
  for (const v of planted) {
    for (const d of m.docs) {
      const o = run.outs.get(d.path);
      if (!o) continue;
      const hit = findValue([o.path, ...extractViews(o.bytes, o.path)].map((t) => blank(t, m.keep)), v);
      if (!hit) continue;
      const known = masker.maskText(v.value) !== v.value;
      fail('leak', `${v.value}|${known ? 'masked elsewhere' : 'never masked'}`, `${o.path}: "${v.value}" (${v.kind}, ${known ? 'masked elsewhere' : 'never masked'}) in …${hit}…`);
      break;
    }
  }

  // 3. words that must stay are still there, as often as before
  for (const k of m.keep) {
    let before = 0;
    let after = 0;
    for (const d of m.docs) {
      const o = run.outs.get(d.path);
      if (!o) continue;
      before += maxCount(inViews.get(d.path)!, k);
      after += maxCount(extractViews(o.bytes, o.path), k);
    }
    if (after < before) fail('keep', k, `"${k}" ${before}× → ${after}×${keepContext(m, run, k)}`);
  }

  // 4. the restore file puts the original text back exactly (placeholders for phones and IDs aside)
  const entries = readRestoreFile(writeRestoreFile(job.restoreData())).entries;
  const restorer = new Restorer(entries);
  const words = nameWords(entries, m.people);
  const literals = planted.filter((v) => v.kind === 'phone' || v.kind === 'id').map((v) => v.value);
  for (const d of m.docs) {
    const o = run.outs.get(d.path);
    if (!o) continue;
    let orig: string;
    let back: string;
    if (TEXT_KINDS.has(d.kind)) {
      orig = fromUtf8(run.ins.get(d.path)!);
      back = restorer.restore(fromUtf8(o.bytes)).text;
    } else if (d.kind === 'docx' || d.kind === 'xlsx') {
      const r = await env.registry.process(o.path, o.bytes, 'write', (seg) => {
        const e = restorer.edits(seg.text);
        return e.length ? e : undefined;
      });
      if (!r.output) continue;
      // parts the masking dropped (comments, thumbnails) are not compared
      const names = Object.keys(unzipSync(r.output)).filter((n) => /\.xml$/.test(n)).sort();
      orig = officeText(run.ins.get(d.path)!, names);
      back = officeText(r.output, names);
    } else continue;
    for (const diff of compareRestore(orig, back, literals, words)) fail('restore', `${diff.cls}: ${sigOf(diff, words)}`, `${d.path}: ${diff.cls}: want "${diff.want}", got "${diff.got}" in …${diff.context}…`, diff.harm);
  }

  // 5. one person, one stand-in: the full name's stand-in is the first name's plus the surname's, in every spelling
  const standIn = (p: Person): Names => ({ f: masker.maskText(p.first), l: masker.maskText(p.last), full: masker.maskText(full(p)), mail: masker.maskText(p.email), hon: hon(p) });
  for (const p of m.people) {
    const s = standIn(p);
    if (s.f !== p.first && s.l !== p.last && s.full !== `${s.f} ${s.l}`) fail('consistent', full(p), `${full(p)} → ${s.full}, but ${p.first} → ${s.f} and ${p.last} → ${s.l}`);
  }
  // each surname word in a mention line becomes that word's stand-in, in whatever spelling the line has it
  const subject = m.people[0]!;
  for (const line of m.lines) {
    const masked = masker.maskText(line);
    for (const w of surnameWords(subject.last)) {
      const v: Planted = { value: w, kind: 'name' };
      const sw = masker.maskText(w);
      if (sw === w || !findValue([line], v) || findValue([masked], v)) continue;
      if (!foldName(masked).includes(foldName(sw))) fail('consistent', `${w} in a mention`, `"${line}" → "${masked}", but ${w} → ${sw}`);
    }
  }

  // 6. an AI's answer written with the stand-ins gets the real names back where a stand-in is, and nowhere else
  if (m.answers) {
    const [a, b] = [m.people[0]!, m.people[1]!];
    const sa = standIn(a);
    const sb = standIn(b);
    const ra: Names = { f: a.first, l: a.last, full: full(a), mail: a.email, hon: hon(a) };
    const rb: Names = { f: b.first, l: b.last, full: full(b), mail: b.email, hon: hon(b) };
    // a stand-in that is also an ordinary word, as an AI might use the word
    const echo = entries.find((e) => (e.type === 'last' || e.type === 'first') && env.lex.isWord(e.substitute))?.substitute;
    if (sa.full !== ra.full && sb.full !== rb.full && sa.full === `${sa.f} ${sa.l}`) {
      for (const op of ANSWER_OPS) {
        if (op.id === 'echo' && !echo) continue;
        const answer = renderAnswer(op.text, sa, sb, 'stand-in', echo ?? '');
        const want = renderAnswer(op.text, ra, rb, 'real', echo ?? '');
        const got = restorer.restore(answer).text;
        for (const diff of compareRestore(want, got, [], words)) fail('answer', `${diff.cls}: ${sigOf(diff, words)}`, `answer "${flat(answer)}" → "${flat(got)}"; want "${diff.want}", got "${diff.got}"`, diff.harm, op.id);
      }
    }
  }

  // 7. a follow-up job with this job's restore file
  if (m.followUp) {
    const data = readRestoreFile(writeRestoreFile(job.restoreData()));
    const next = m.followUp(standIn(subject));
    const run2 = await runJob(env, next.docs, mode, opts, next.people, m.keep, { previous: data.entries, previousSeed: data.seed });
    const masker2 = run2.job.getMasker();
    for (const d of next.docs) if (!run2.outs.get(d.path)) fail('written', `follow-up: ${run2.job.files.get(d.path)?.reason}`, `follow-up ${d.path} skipped: ${run2.job.files.get(d.path)?.reason} ${run2.job.files.get(d.path)?.detail ?? ''}`);
    for (const p of m.people) {
      const before = masker.maskText(full(p));
      const after = masker2.maskText(full(p));
      // a stand-in that is now a real person's name is drawn again: privacy before consistency
      if (before !== after && !(next.collide && p === subject)) fail('consistent', `follow-up: ${full(p)}`, `${full(p)} → ${before} in the first job, ${after} in the follow-up`);
    }
    const added = next.people.filter((p) => !m.people.includes(p));
    for (const v of plantedOf(added, []).filter((x) => !LITERALS.includes(x))) {
      for (const d of next.docs) {
        const o = run2.outs.get(d.path);
        if (!o) continue;
        const hit = findValue([o.path, ...extractViews(o.bytes, o.path)], v);
        if (hit) {
          fail('leak', `follow-up: ${next.collide ? 'stand-in' : v.kind}`, `${o.path}: "${v.value}" of a person new in the follow-up in …${hit}…${next.collide ? ' (that person is named like an earlier stand-in)' : ''}`);
          break;
        }
      }
    }
    const r2 = new Restorer(run2.job.restoreData().entries);
    const words2 = nameWords(run2.job.restoreData().entries, next.people);
    for (const d of next.docs) {
      const o = run2.outs.get(d.path);
      if (!o || !TEXT_KINDS.has(d.kind)) continue;
      for (const diff of compareRestore(fromUtf8(run2.ins.get(d.path)!), r2.restore(fromUtf8(o.bytes)).text, literals, words2)) fail('restore', `follow-up ${diff.cls}: ${sigOf(diff, words2)}`, `follow-up ${d.path}: ${diff.cls}: want "${diff.want}", got "${diff.got}" in …${diff.context}…`, diff.harm);
    }
  }

  // 8. the same input gives the same bytes; the files in another order give the same stand-ins
  const compare = async (inv: 'deterministic' | 'order', docs: Doc[]) => {
    const again = await runJob(env, docs, mode, opts, m.people, m.keep);
    for (const d of m.docs) {
      const x = run.outs.get(d.path);
      const y = again.outs.get(d.path);
      if (!x || !y) continue;
      if (x.path !== y.path) fail(inv, 'path', `${d.path}: written to ${x.path}, then to ${y.path}`);
      else if (!sameBytes(x.bytes, y.bytes)) fail(inv, `content ${d.kind}`, `${d.path}: ${firstDifference(x.bytes, y.bytes)}`);
    }
    const key = (es: RestoreEntry[]) => es.map((e) => `${e.type}:${e.original}→${e.substitute}`).sort().join('\n');
    const other = again.job.restoreData().entries;
    if (key(job.restoreData().entries) !== key(other)) fail(inv, 'restore entries', `restore entries differ: ${symmetricDifference(job.restoreData().entries, other)}`);
  };
  if (deep) await compare('deterministic', m.docs);
  if (m.docs.length > 1) await compare('order', [...m.docs].reverse());
  return fails;
}

// ---- matching helpers ---------------------------------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Regex source for a name with umlaut spellings (ü|ue|u, ß|ss) and any whitespace. */
function variantSource(s: string): string {
  let out = '';
  for (const ch of s) {
    const l = ch.toLowerCase();
    if (l === 'ä') out += '(?:ä|ae|a)';
    else if (l === 'ö') out += '(?:ö|oe|o)';
    else if (l === 'ü') out += '(?:ü|ue|u)';
    else if (l === 'ß') out += '(?:ß|ss)';
    else if (/\s/.test(ch)) out += '\\s+';
    else out += esc(ch);
  }
  return out;
}

const regexCache = new Map<string, RegExp[]>();

/** Names: whole word with umlaut spellings and a genitive, any case from four letters on (else as written), and
 * glued to a lower-case letter (ProtokollMüller). Emails and IDs: as written, any case. Phones: the digits. */
function valueRegexes(v: Planted): RegExp[] {
  const key = `${v.kind}:${v.value}`;
  let res = regexCache.get(key);
  if (res) return res;
  if (v.kind === 'phone') {
    const digits = v.value.replace(/\D/g, '').slice(-8);
    // the last 8 digits end the number: "01234 56789" holds 1234 5678, but not at its end
    res = [new RegExp(`${digits.split('').join('[ ./()-]?')}(?![\\d])`, 'g')];
  } else if (v.kind === 'email' || v.kind === 'id' || v.kind === 'login') {
    res = [new RegExp(`(?<![\\p{L}\\p{N}])${esc(v.value).replace(/ /g, '\\s*')}(?![\\p{L}\\p{N}])`, 'giu')];
  } else {
    const src = variantSource(v.value);
    res = [new RegExp(`(?<![\\p{L}\\p{N}])${src}(?:s|'s|’s|')?(?![\\p{L}\\p{N}])`, v.value.length >= 4 ? 'giu' : 'gu')];
    if (/^\p{Lu}\p{Ll}/u.test(v.value)) res.push(new RegExp(`(?<=\\p{Ll})${src}(?!\\p{Ll})`, 'gu'));
  }
  regexCache.set(key, res);
  return res;
}

/** The first place a planted value occurs, with some context; undefined when it occurs nowhere. */
function findValue(texts: string[], v: Planted): string | undefined {
  for (const t of texts) {
    for (const re of valueRegexes(v)) {
      re.lastIndex = 0;
      const m = re.exec(t);
      if (m) return t.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, ' ');
    }
  }
  return undefined;
}

/** Words that must stay are taken out before searching for planted values ("ANNA-12" is a ticket, not Anna). */
function blank(t: string, keep: string[]): string {
  let out = t;
  for (const k of keep) if (out.includes(k)) out = out.split(k).join(' '.repeat(k.length));
  return out;
}

function countWord(t: string, k: string): number {
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(k)}(?![\\p{L}\\p{N}])`, 'gu');
  return [...t.matchAll(re)].length;
}

/** Occurrences in the view that has most of them: views decode the same file in several ways. */
function maxCount(views: string[], k: string): number {
  return Math.max(0, ...views.map((v) => countWord(v, k)));
}

function keepContext(m: Mutant, run: JobRun, k: string): string {
  for (const d of m.docs) {
    const o = run.outs.get(d.path);
    if (!o || !TEXT_KINDS.has(d.kind)) continue;
    const a = fromUtf8(run.ins.get(d.path)!).split('\n');
    const b = fromUtf8(o.bytes).split('\n');
    const i = a.findIndex((l) => countWord(l, k) > countWord(b[a.indexOf(l)] ?? '', k));
    if (i >= 0) return `: "${a[i]!.trim()}" → "${(b[i] ?? '').trim()}"`;
  }
  return '';
}

/** Case, accents and umlaut spellings folded: Müller, Mueller, MULLER → muller. */
const foldName = (s: string) => bare(s).toLowerCase().replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u');

/** Stand-in words and real-name words of a job, to tell what a restore difference is. */
function nameWords(entries: RestoreEntry[], people: Person[]): NameWords {
  const subs = new Set<string>();
  const reals = new Set<string>();
  for (const e of entries) {
    if (e.type === 'email' || e.type === 'initials' || e.type === 'domain') continue;
    for (const w of e.substitute.split(/[^\p{L}]+/u)) if (w.length > 2) subs.add(foldName(w));
    for (const w of e.original.split(/[^\p{L}]+/u)) if (w.length > 2 && !PARTICLE.test(w)) reals.add(foldName(w));
  }
  for (const p of people) {
    for (const w of [p.first, ...surnameWords(p.last)]) reals.add(foldName(w));
    reals.add(foldName(login(p)));
  }
  // logins made of a stand-in: mheinze, mathildaheinze
  const firsts = entries.filter((e) => e.type === 'first').map((e) => foldName(e.substitute));
  for (const e of entries.filter((x) => x.type === 'last')) for (const f of firsts) subs.add(f[0] + foldName(e.substitute)), subs.add(f + foldName(e.substitute));
  for (const w of reals) subs.delete(w);
  return { subs, reals };
}

const flat = (x: string) => x.replace(/\n/g, '⏎');

/** What a restore difference looks like, as a group signature. */
function sigOf(d: RestoreDiff, words: NameWords): string {
  const cosmetic = d.harm === 4;
  const shape = (x: string) => {
    let t = x
      .replace(/⏎/g, ' ')
      .replace(/[\p{L}'’]+/gu, (w, at: number, all: string) =>
        PARTICLE_WORDS.has(w.toLowerCase()) && !/[.@-]/.test(all[at - 1] ?? '') ? '‹particle›' : words.reals.has(foldName(unescaped(w))) ? `${w.slice(0, w.length - unescaped(w).length)}‹name›` : words.subs.has(foldName(unescaped(w))) ? `${w.slice(0, w.length - unescaped(w).length)}‹stand-in›` : /^\p{Lu}$/u.test(w) ? '‹initial›' : w,
      )
      .replace(/(?:‹particle› ?)+/g, '‹particle› ');
    if (!cosmetic) t = t.replace(/\[\[|\]\]/g, '');
    return t.trim().slice(0, 40);
  };
  return `"${shape(d.want)}" → "${shape(d.got)}"`;
}

/** A word after a JSON escape: \nAnna reads as nAnna. */
const unescaped = (w: string) => w.replace(/^[ntr](?=\p{Lu})/u, '');

const PARTICLE_WORDS = new Set(['van', 'von', 'der', 'den', 'de', 'la', 'dos', 'da', 'zu']);

interface RestoreDiff {
  cls: string;
  harm: 1 | 4;
  want: string;
  got: string;
  context: string;
}

/**
 * Compares a restored text with the text it should be. Placeholders ([phone], [id]) stand for the planted
 * literal at that place. Each differing stretch (word diff, near stretches joined) is classified: a stand-in
 * left, a real name where none belongs, a name or part of one lost, other text changed (harm 1), or only case,
 * umlaut spelling, apostrophe, genitive s or brackets (cosmetic).
 */
function compareRestore(want: string, got: string, literals: string[], words: NameWords): RestoreDiff[] {
  const norm = (s: string) => {
    let t = s.replace(/\[(?:phone|date|iban|id|secret)\]/g, '[*]');
    for (const l of [...literals].sort((x, y) => y.length - x.length)) t = t.split(l).join('[*]');
    return t;
  };
  const a = norm(want);
  const b = norm(got);
  if (a === b) return [];
  // restoring keeps the lines of a file: compare line by line, so the word diff stays small
  const la = a.split('\n');
  const lb = b.split('\n');
  const pairs: [string, string][] = la.length === lb.length && la.length > 1 ? la.map((x, i) => [x, lb[i]!] as [string, string]).filter(([x, y]) => x !== y) : [[a, b]];
  const out: RestoreDiff[] = [];
  for (const [x, y] of pairs) {
    for (const h of wordDiff(x, y)) {
      // a phone, ID or tracker login became a placeholder: not restorable, by design
      if (/^\[?\[\*\]\]?$/.test(h.got)) continue;
      const d = classifyDiff(h.want, h.got, words, flat(y.slice(Math.max(0, h.at - 40), h.at + h.got.length + 40)));
      if (!out.some((o) => o.cls === d.cls && o.want === d.want && o.got === d.got)) out.push(d);
    }
  }
  return out.slice(0, 4);
}

/** Differing stretches of two texts by words (LCS); stretches less than 12 characters apart are joined. */
function wordDiff(a: string, b: string): { want: string; got: string; at: number }[] {
  const tok = (x: string) => x.match(/[\p{L}\p{N}'’]+|[^\p{L}\p{N}'’]/gu) ?? [];
  const ta = tok(a);
  const tb = tok(b);
  const n = ta.length;
  const m = tb.length;
  if (n * m > 4_000_000) return [{ want: a, got: b, at: 0 }];
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = ta[i] === tb[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { want: string; got: string; at: number; gap: string }[] = [];
  let i = 0;
  let j = 0;
  let pos = 0;
  let cur: { want: string; got: string; at: number; gap: string } | undefined;
  let gap = '';
  while (i < n || j < m) {
    if (i < n && j < m && ta[i] === tb[j]) {
      if (cur) gap += tb[j];
      pos += tb[j]!.length;
      i++;
      j++;
      continue;
    }
    if (!cur || gap.length >= 12) out.push((cur = { want: '', got: '', at: pos, gap: '' }));
    else (cur.want += gap), (cur.got += gap);
    gap = '';
    if (j < m && (i === n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) (cur.got += tb[j]), (pos += tb[j]!.length), j++;
    else (cur.want += ta[i]), i++;
  }
  return out.map(({ want, got, at }) => ({ want: want.trim(), got: got.trim(), at }));
}

export interface NameWords {
  subs: Set<string>;
  reals: Set<string>;
}

function classifyDiff(w: string, g: string, words: NameWords, context: string): RestoreDiff {
  const wordsOf = (x: string) => x.split(/[^\p{L}]+/u).filter((y) => y.length > 1).map((y) => foldName(unescaped(y)));
  const cosmetic = (x: string) => foldName(x).replace(/\[|\]/g, '').replace(/['’]/g, '').replace(/s+\b/g, '').replace(/\s+/g, ' ').trim();
  let cls: string;
  let harm: 1 | 4 = 1;
  if (wordsOf(g).some((x) => words.subs.has(x))) cls = 'stand-in left';
  else if (cosmetic(w) === cosmetic(g)) (cls = 'spelling, case or brackets'), (harm = 4);
  else if (wordsOf(g).some((x) => words.reals.has(x) && !wordsOf(w).includes(x))) cls = 'real name where none belongs';
  else if (wordsOf(w).some((x) => words.reals.has(x)) || /\b(?:van|von|de|dos|der|la)\b/i.test(w)) cls = 'name or part of a name lost';
  else if (/^\p{Lu}\.?$/u.test(w) && /^\p{Lu}\.?$/u.test(g)) cls = 'wrong initial';
  else cls = 'text changed';
  return { cls, harm, want: flat(w), got: flat(g), context };
}

/** The text of an Office file: the text nodes of the named XML parts, one per line, in part order. */
function officeText(bytes: Uint8Array, names: string[]): string {
  const parts = unzipSync(bytes);
  const nodes = (xml: string) => decodeEntities(xml.replace(/<[^>]*>/g, '\n')).replace(/\n\s*\n+/g, '\n').trim();
  return names.map((n) => `${n}\n${nodes(fromUtf8(parts[n] ?? new Uint8Array()))}`).join('\n');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function firstDifference(a: Uint8Array, b: Uint8Array): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const show = (x: Uint8Array) => new TextDecoder('latin1').decode(x.subarray(Math.max(0, i - 20), i + 30)).replace(/[^\x20-\x7e]/g, '.');
  return `bytes differ at ${i}: "${show(a)}" vs "${show(b)}"`;
}

function symmetricDifference(a: RestoreEntry[], b: RestoreEntry[]): string {
  const ka = new Set(a.map((e) => `${e.original}→${e.substitute}`));
  const kb = new Set(b.map((e) => `${e.original}→${e.substitute}`));
  return [...[...ka].filter((k) => !kb.has(k)).map((k) => `-${k}`), ...[...kb].filter((k) => !ka.has(k)).map((k) => `+${k}`)].slice(0, 6).join(', ');
}

// ---- structure checks ---------------------------------------------------------------------------------------------

function parseProblem(d: Doc, input: Uint8Array, output: Uint8Array): string | undefined {
  try {
    switch (d.kind) {
      case 'txt':
      case 'md': {
        const a = fromUtf8(input).split('\n');
        const b = fromUtf8(output).split('\n');
        if (a.length !== b.length) return `${a.length} lines became ${b.length}`;
        if (d.kind === 'md') for (let i = 0; i < a.length; i++) if (pipes(a[i]!) !== pipes(b[i]!)) return `line ${i + 1}: table columns ${pipes(a[i]!)} → ${pipes(b[i]!)}`;
        return undefined;
      }
      case 'csv': {
        const delim = d.meta?.delim ?? ',';
        const a = parseCsv(fromUtf8(input), delim);
        const b = parseCsv(fromUtf8(output), delim);
        if (!b) return 'unterminated quote';
        if (a!.length !== b.length) return `${a!.length} rows became ${b.length}`;
        for (let i = 0; i < a!.length; i++) if (a![i]!.length !== b[i]!.length) return `row ${i + 1}: ${a![i]!.length} columns became ${b[i]!.length}`;
        return undefined;
      }
      case 'json': {
        const shape = (x: unknown): unknown => (Array.isArray(x) ? x.map(shape) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, shape(v)])) : typeof x);
        const a = JSON.stringify(shape(JSON.parse(fromUtf8(input))));
        const b = JSON.stringify(shape(JSON.parse(fromUtf8(output))));
        return a === b ? undefined : 'keys or types changed';
      }
      case 'eml':
        return emlProblem(new TextDecoder('latin1').decode(input), new TextDecoder('latin1').decode(output));
      case 'docx':
      case 'xlsx': {
        const a = unzipSync(input);
        const b = unzipSync(output);
        // the handler may drop parts (comments, thumbnails); it must not add any or lose the main part
        const added = Object.keys(b).filter((n) => !(n in a));
        if (added.length) return `parts added: ${added.join(', ')}`;
        const main = d.kind === 'docx' ? 'word/document.xml' : 'xl/workbook.xml';
        if (!b[main]) return `${main} missing`;
        for (const [n, data] of Object.entries(b)) {
          if (!/\.(xml|rels)$/.test(n)) continue;
          const p = xmlProblem(fromUtf8(data));
          if (p) return `${n}: ${p}`;
        }
        const count = (x: Record<string, Uint8Array>, part: string, re: RegExp) => [...fromUtf8(x[part] ?? new Uint8Array()).matchAll(re)].length;
        const [part, re] = d.kind === 'docx' ? ['word/document.xml', /<w:p[ >]/g] : ['xl/sharedStrings.xml', /<si>/g];
        if (count(a, part, re) !== count(b, part, re)) return `${part}: ${count(a, part, re)} paragraphs or strings became ${count(b, part, re)}`;
        return undefined;
      }
    }
  } catch (e) {
    return `does not parse: ${(e as Error).message.slice(0, 80)}`;
  }
}

const pipes = (l: string) => (l.match(/\|/g) ?? []).length;

/** RFC 4180 rows; undefined when a quote is left open. */
function parseCsv(text: string, delim: string): string[][] | undefined {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delim) row.push(cell), (cell = '');
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (quoted) return undefined;
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

function emlProblem(input: string, output: string): string | undefined {
  const head = output.split(/\r?\n\r?\n/)[0]!;
  for (const h of ['From', 'To', 'Subject']) if (!new RegExp(`^${h}:`, 'm').test(head)) return `header ${h} missing`;
  for (const line of head.split(/\r?\n/)) if (!/^[\x21-\x39\x3b-\x7e]+:/.test(line) && !/^[ \t]/.test(line)) return `broken header line "${line.slice(0, 40)}"`;
  for (const m of output.matchAll(/boundary="?([^";\r\n]+)"?/g)) if (!output.includes(`--${m[1]}--`)) return `boundary ${m[1]} not closed`;
  const dashes = (s: string) => s.split(/\r?\n/).filter((l) => l.startsWith('--')).length;
  if (dashes(input) !== dashes(output)) return `${dashes(input)} boundary lines became ${dashes(output)}`;
  if (output.split(/\r?\n/).some((l) => l.length > 998)) return 'line over 998 characters';
  return undefined;
}

/** Well-formedness, enough to catch a broken tag, an unescaped & or <, or a wrong nesting. */
function xmlProblem(s: string): string | undefined {
  const stack: string[] = [];
  const re = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|<|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g;
  for (const m of s.matchAll(re)) {
    if (m[0] === '<') return `stray < at ${m.index}`;
    if (m[0].startsWith('&')) return `unescaped & at ${m.index}`;
    if (!m[2]) continue;
    if (m[1]) {
      const open = stack.pop();
      if (open !== m[2]) return `</${m[2]}> closes <${open}>`;
    } else if (!m[4]) stack.push(m[2]);
  }
  return stack.length ? `<${stack.pop()}> not closed` : undefined;
}

// ---- running everything -----------------------------------------------------------------------------------------

export interface Config {
  quick: boolean;
  modes: Mode[];
  /** One run per option set; the default sweeps markStandIns when the checkout has it. */
  optionSets: Options[];
  only?: string;
  shrink: boolean;
  log?: (s: string) => void;
}

export function defaultOptionSets(extra?: Options): Options[] {
  if (extra && 'markStandIns' in extra) return [extra];
  if ('markStandIns' in DEFAULT_OPTIONS) return [{ ...extra, markStandIns: true }, { ...extra, markStandIns: false }];
  return [{ ...extra }];
}

export interface Outcome {
  m: Mutant;
  mode: Mode;
  opts: Options;
  fails: Failure[];
}

export interface Group {
  harm: number;
  op: string;
  inv: Invariant;
  sig: string;
  outcomes: Outcome[];
  repro?: string;
}

export interface Result {
  mutants: number;
  runs: number;
  seconds: number;
  failed: Outcome[];
  groups: Group[];
}

const optLabel = (o: Options) => (Object.keys(o).length ? Object.entries(o).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') : 'defaults');

export async function runAll(env: Env, cfg: Config): Promise<Result> {
  const t0 = performance.now();
  const all = buildMutants();
  let mutants = all;
  if (cfg.quick) mutants = quickMutants(mutants);
  if (cfg.only) {
    const keys = cfg.only.split(',');
    mutants = mutants.filter((m) => keys.some((k) => m.id.includes(k)));
  }
  const combos = cfg.modes.flatMap((mode) => cfg.optionSets.map((opts) => ({ mode, opts })));
  const failed: Outcome[] = [];
  let runs = 0;
  // A mutant fails only for what the operator added: failures the unchanged seed has in the same mode and
  // options belong to the seed (operator "identity") and are not repeated for every operator.
  const baseline = new Map<string, Set<string>>();
  const seedFailures = async (m: Mutant, mode: Mode, opts: Options) => {
    const key = `${castKey(m)}|${mode}|${optLabel(opts)}`;
    let b = baseline.get(key);
    if (!b) {
      const id = all.find((x) => x.baseline && castKey(x) === castKey(m));
      baseline.set(key, (b = new Set(id ? (await check(env, id, mode, opts)).map((f) => `${f.inv}|${f.sig}`) : [])));
      if (id) runs++;
    }
    return b;
  };
  for (const [i, m] of mutants.entries()) {
    // the quick subset gives each mutant one mode and option set, rotating, so all of them are covered
    const mine = cfg.quick ? [combos[i % combos.length]!] : combos;
    for (const [j, { mode, opts }] of mine.entries()) {
      // determinism needs a second run: once per mutant
      let fails = await check(env, m, mode, opts, j === 0 && (!cfg.quick || m.op === 'identity'));
      runs++;
      if (fails.length && !m.baseline) {
        const base = await seedFailures(m, mode, opts);
        fails = fails.filter((f) => !base.has(`${f.inv}|${f.sig}`));
      }
      if (fails.length) failed.push({ m, mode, opts, fails });
    }
    if (cfg.log && i % 100 === 99) cfg.log(`  ${i + 1}/${mutants.length} mutants, ${failed.length} failing runs, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }
  const groups = groupFailures(failed);
  if (cfg.shrink) for (const g of groups) g.repro = await reproduce(env, g);
  return { mutants: mutants.length, runs, seconds: (performance.now() - t0) / 1000, failed, groups };
}

/** One group per operator, invariant and signature, most harmful first. */
function groupFailures(failed: Outcome[]): Group[] {
  const groups = new Map<string, Group>();
  for (const o of failed) {
    for (const f of o.fails) {
      const key = `${o.m.op}|${f.inv}|${f.sig}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { harm: f.harm, op: o.m.op, inv: f.inv, sig: f.sig, outcomes: [] }));
      g.outcomes.push(o);
    }
  }
  return [...groups.values()].sort((a, b) => a.harm - b.harm || b.outcomes.length - a.outcomes.length || a.op.localeCompare(b.op));
}

// ---- shrinking ----------------------------------------------------------------------------------------------------

const SHRINK_BUDGET = 150;

/** The shortest input of the group that still fails the same way: rows dropped, then words, as long as it fails. */
async function reproduce(env: Env, g: Group): Promise<string> {
  const size = (m: Mutant) => JSON.stringify(m.docs).length;
  const o = [...g.outcomes].sort((a, b) => size(a.m) - size(b.m))[0]!;
  let m = o.m;
  const shrinkable = !m.followUp && g.inv !== 'answer' && g.inv !== 'deterministic' && !(g.inv === 'leak' && g.sig.endsWith('never masked'));
  let budget = SHRINK_BUDGET;
  const stillFails = async (c: Mutant) => {
    if (budget-- <= 0) return false;
    try {
      return (await check(env, c, o.mode, o.opts, false)).some((f) => f.inv === g.inv && f.sig === g.sig);
    } catch {
      return false;
    }
  };
  if (shrinkable) {
    // whole files
    for (let i = m.docs.length - 1; i >= 0 && m.docs.length > 1; i--) {
      const c = { ...m, docs: m.docs.filter((_, j) => j !== i) };
      if (await stillFails(c)) m = c;
    }
    // rows (not a header row), then words in each cell
    for (let di = 0; di < m.docs.length; di++) {
      const header = ['csv', 'json', 'xlsx'].includes(m.docs[di]!.kind) ? 1 : 0;
      for (let ri = m.docs[di]!.rows.length - 1; ri >= header; ri--) {
        const c = withDoc(m, di, { ...m.docs[di]!, rows: m.docs[di]!.rows.filter((_, j) => j !== ri) });
        if (await stillFails(c)) m = c;
      }
      for (let ri = 0; ri < m.docs[di]!.rows.length; ri++) {
        for (let ci = 0; ci < m.docs[di]!.rows[ri]!.length; ci++) {
          const words = m.docs[di]!.rows[ri]![ci]!.split(' ');
          for (let wi = words.length - 1; wi >= 0 && words.length > 1; wi--) {
            const shorter = words.filter((_, j) => j !== wi);
            const rows = m.docs[di]!.rows.map((r, j) => (j === ri ? r.map((x, k) => (k === ci ? shorter.join(' ') : x)) : r));
            const c = withDoc(m, di, { ...m.docs[di]!, rows });
            if (await stillFails(c)) (m = c), words.splice(wi, 1);
          }
        }
      }
    }
  }
  const lines = [`mode ${o.mode}, ${optLabel(o.opts)}${shrinkable && m !== o.m ? ', shrunk' : ''}:`];
  for (const d of m.docs) lines.push(`  ${d.path}`, ...(await show(d)).split('\n').map((l) => `    | ${l}`));
  const f = (await check(env, m, o.mode, o.opts, g.inv === 'deterministic')).find((x) => x.inv === g.inv && x.sig === g.sig) ?? o.fails.find((x) => x.inv === g.inv && x.sig === g.sig)!;
  lines.push(`  → ${f.detail}`);
  return lines.join('\n');
}

function withDoc(m: Mutant, i: number, d: Doc): Mutant {
  return { ...m, docs: m.docs.map((x, j) => (j === i ? d : x)) };
}

// ---- report -------------------------------------------------------------------------------------------------------

const HARM_LABEL = ['', 'leak or wrong name restored', 'broken file', 'over-masking or unstable stand-ins', 'cosmetic'];

export function formatResult(r: Result, verbose = false): string {
  const out: string[] = [];
  const failedRuns = r.failed.length;
  out.push(`${r.mutants} mutants, ${r.runs} runs, ${failedRuns} failing runs, ${r.groups.length} failure groups, ${r.seconds.toFixed(1)} s`);
  if (!r.groups.length) return out.join('\n');
  out.push('', 'harm  operator            invariant      runs  signature');
  for (const g of r.groups) out.push(`${String(g.harm).padEnd(6)}${g.op.padEnd(20)}${g.inv.padEnd(15)}${String(g.outcomes.length).padStart(4)}  ${g.sig}`);
  out.push('');
  r.groups.forEach((g, i) => {
    const variants = [...new Set(g.outcomes.map((o) => `${o.m.variant}/${o.m.people[0]!.last}`))];
    const where = [...new Set(g.outcomes.map((o) => o.m.seed))];
    const modes = [...new Set(g.outcomes.map((o) => o.mode))];
    const opts = [...new Set(g.outcomes.map((o) => optLabel(o.opts)))];
    out.push(`[${i + 1}] harm ${g.harm} (${HARM_LABEL[g.harm]}) · ${g.op} · ${g.inv} · ${g.sig}`);
    out.push(`    ${g.outcomes.length} runs; variants: ${variants.slice(0, 12).join(', ')}${variants.length > 12 ? ` (+${variants.length - 12})` : ''}`);
    out.push(`    seeds: ${where.join(', ')}; modes: ${modes.join(', ')}; options: ${opts.join(' | ')}`);
    const via = [...new Set(g.outcomes.flatMap((o) => o.fails.filter((f) => f.inv === g.inv && f.sig === g.sig && f.via).map((f) => f.via!)))];
    if (via.length) out.push(`    answer variants: ${via.join(', ')}`);
    if (g.repro) out.push(...g.repro.split('\n').map((l) => `    ${l}`));
    else out.push(`    ${g.outcomes[0]!.fails.find((f) => f.inv === g.inv && f.sig === g.sig)!.detail}`);
    out.push('');
  });
  if (verbose) for (const o of r.failed) for (const f of o.fails) out.push(`${o.m.id} [${o.mode}, ${optLabel(o.opts)}] ${f.inv}: ${f.detail}`);
  return out.join('\n');
}

/** Stable keys of the failures, for a list of known defects. */
export function failureKeys(r: Result): string[] {
  return r.groups.map((g) => `${g.op} ${g.inv} ${g.sig}`);
}

// ---- command line -------------------------------------------------------------------------------------------------

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const flag = (name: string) => process.argv.includes(`--${name}`);
  const env = loadEnv();
  const extra = arg('options') ? (JSON.parse(arg('options')!) as Options) : undefined;
  const cfg: Config = {
    quick: flag('quick'),
    modes: (arg('modes') ?? 'oracle').split(',') as Mode[],
    optionSets: defaultOptionSets(extra),
    only: arg('only'),
    shrink: !flag('no-shrink'),
    log: (s) => console.error(s),
  };
  console.error(`modes ${cfg.modes.join(', ')}; option sets: ${cfg.optionSets.map(optLabel).join(' | ')}`);
  const result = await runAll(env, cfg);
  console.log(formatResult(result, flag('verbose')));
  const json = arg('json');
  if (json) writeFileSync(json, JSON.stringify(result.failed.map((o) => ({ id: o.m.id, mode: o.mode, options: o.opts, fails: o.fails })), null, 1));
  process.exit(result.failed.length ? 1 : 0);
}
