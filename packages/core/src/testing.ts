// Test helpers, not part of the package index: a small lexicon (the real lists live in packages/core/data
// and are loaded by the app), and handler helpers that collect segments or replace plain words.

import type { NerModel, NerSpan } from './detect/classify.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { MaskJob, type FileOutcome, type JobFile } from './job.ts';
import { Lexicon, type LexiconData } from './lexicon.ts';
import type { Edit, FileIssue, FormatHandler, Rewrite, Segment } from './types.ts';

export const TEST_LEXICON: LexiconData = {
  firstNames: [
    { n: 'Anna', g: 'f' }, { n: 'Max', g: 'm' }, { n: 'Rolf', g: 'm' }, { n: 'Sabine', g: 'f' }, { n: 'Jürgen', g: 'm' },
    { n: 'Mark', g: 'm' }, { n: 'Petra', g: 'f' }, { n: 'Thomas', g: 'm' }, { n: 'Julia', g: 'f' }, { n: 'Klaus', g: 'm' },
    { n: 'Ernst', g: 'm' }, { n: 'Stefan', g: 'm' }, { n: 'Katrin', g: 'f' }, { n: 'Michael', g: 'm' }, { n: 'Laura', g: 'f' },
  ],
  surnames: [
    { n: 'Müller' }, { n: 'Schmidt' }, { n: 'Zimmermann' }, { n: 'Koch', w: true }, { n: 'Fischer', w: true }, { n: 'Weber', w: true },
    { n: 'Becker', w: true }, { n: 'Hoffmann' }, { n: 'Wagner', w: true }, { n: 'Krause' }, { n: 'Lehmann' }, { n: 'Brandt' },
  ],
  dictionary: [
    'mark', 'koch', 'fischer', 'weber', 'becker', 'wagner', 'ernst', 'der', 'die', 'das', 'und', 'oder', 'bitte', 'projekt', 'status',
    'termin', 'budget', 'risiko', 'meilenstein', 'team', 'kunde', 'freigabe', 'hallo', 'viele', 'grüße', 'danke', 'gruß', 'logistik',
    'ticket', 'aufgabe', 'bericht', 'woche', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'sprint', 'release', 'go-live',
    'the', 'and', 'please', 'project', 'meeting', 'review', 'summary', 'update', 'next', 'steps', 'owner', 'risk', 'migration',
    'rollout', 'server', 'datenbank', 'schnittstelle', 'abnahme', 'test', 'tests', 'phase', 'plan', 'zeitplan', 'lieferung', 'neue',
    'neuer', 'alte', 'heute', 'morgen', 'gestern', 'einführung', 'leitung', 'gruppe', 'service', 'services', 'portal', 'systems',
  ],
  cities: ['Berlin', 'München', 'Hamburg', 'Wien', 'Zürich', 'Frankfurt', 'Köln', 'Stuttgart'],
  neverMask: ['Microsoft', 'SharePoint', 'Teams', 'Jira', 'Azure', 'Outlook', 'Excel', 'SAP', 'Confluence', 'Windows', 'Go-Live'],
  legalForms: ['GmbH', 'AG', 'SE', 'KG', 'GmbH & Co. KG', 'e.V.', 'Ltd.', 'Inc.', 'LLC', 'mbH'],
  industryWords: ['Logistik', 'Systems', 'Consulting', 'Software', 'Bau', 'Holding', 'Group', 'Services', 'Technik', 'Versicherung', 'Bank', 'Energie', 'IT', 'Solutions'],
  freemail: ['gmail.com', 'gmx.de', 'web.de', 'outlook.com', 'hotmail.com', 'yahoo.com', 't-online.de'],
  roleMailboxes: ['info', 'support', 'noreply', 'no-reply', 'service', 'kontakt', 'office', 'admin', 'helpdesk', 'pmo', 'team'],
  substitutes: {
    firstNames: {
      m: ['Jonas', 'Lukas', 'Felix', 'Paul', 'Elias', 'Noah', 'Leon', 'Finn', 'Tim', 'Ben'],
      f: ['Lea', 'Mia', 'Emma', 'Hanna', 'Lina', 'Clara', 'Ida', 'Nora', 'Greta', 'Ella'],
    },
    surnames: ['Tannhorn', 'Lindqvist', 'Moorbach', 'Felsberg', 'Quellmann', 'Eichhagen', 'Sommerfeld', 'Brückner', 'Kesselring', 'Ahrenholz', 'Wiesental', 'Grauwald'],
    orgWords: ['Corvana', 'Altrion', 'Belvanta', 'Norwick', 'Quintara', 'Selvio', 'Taurin', 'Veltaro'],
    streets: ['Lindenhof', 'Ahornweg', 'Birkenallee', 'Eschenring', 'Ulmenstraße'],
    codenames: ['Nordlicht', 'Granit', 'Kompass', 'Leuchtturm', 'Sextant'],
  },
};

export const testLexicon = () => new Lexicon(TEST_LEXICON);

/**
 * A stand-in for the AI model: it marks the people, companies and postal addresses a test names, as whole words
 * wherever they stand, with a score of 0.95. Name each spelling the model would mark ("Anna Müller", "Herrn
 * Zimmermann" → "Zimmermann").
 */
export function namesModel(people: string[], orgs: string[] = [], addresses: string[] = []): NerModel {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = (xs: string[]) => (xs.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...xs].sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'gu') : undefined);
  const find: [RegExp | undefined, NerSpan['label']][] = [[re(people), 'person'], [re(orgs), 'org'], [re(addresses), 'address']];
  return {
    id: 'names-model',
    async detect(texts) {
      return texts.map((t) => {
        const spans: NerSpan[] = [];
        for (const [r, label] of find) if (r) for (const m of t.matchAll(r)) spans.push({ start: m.index, end: m.index + m[0].length, label, score: 0.95 });
        return spans.sort((a, b) => a.start - b.start);
      });
    },
  };
}

export async function collectSegments(handler: FormatHandler, bytes: Uint8Array, path = 'test', registry?: HandlerRegistry): Promise<Segment[]> {
  const segs: Segment[] = [];
  const rewrite: Rewrite = (s) => {
    segs.push(s);
    return undefined;
  };
  const reg = registry ?? new HandlerRegistry([handler]);
  await handler.process(bytes, reg.context(path, 'scan', rewrite, () => {}));
  return segs;
}

/** A rewrite that replaces every whole-word occurrence of the keys of `map`. */
export function wordRewrite(map: Record<string, string>): Rewrite {
  const keys = Object.keys(map).sort((a, b) => b.length - a.length);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = keys.length ? new RegExp(`(?<![\\p{L}\\p{N}])(${keys.map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
  return (seg) => {
    if (!re) return undefined;
    const edits: Edit[] = [];
    for (const m of seg.text.matchAll(re)) edits.push({ start: m.index, end: m.index + m[0].length, text: map[m[0]]! });
    return edits.length ? edits : undefined;
  };
}

export async function rewriteWith(handler: FormatHandler, bytes: Uint8Array, map: Record<string, string>, path = 'test', registry?: HandlerRegistry) {
  const issues: (FileIssue & { path: string })[] = [];
  const reg = registry ?? new HandlerRegistry([handler]);
  const output = await handler.process(bytes, reg.context(path, 'write', wordRewrite(map), (i) => issues.push(i)));
  return { output, issues };
}

/**
 * Masks the same files twice, from two jobs that scanned them alike: once the way one thread does
 * (writeFile in input order), once the way write workers do (a job rebuilt from a cloned writeSnapshot()
 * rewrites the files in reverse order, the scanning job records the outcomes in input order).
 * newJob must return a job with its own lexicon and handlers each time, like a fresh worker.
 */
export async function writeBothWays(newJob: () => MaskJob, files: JobFile[], decide: (job: MaskJob) => void = () => {}, model?: NerModel) {
  const scanned = async () => {
    const j = newJob();
    for (const f of files) await j.scanFile(f);
    await j.classify(model);
    decide(j);
    return j;
  };
  const one = await scanned();
  const single: ({ path: string; bytes: Uint8Array } | null)[] = [];
  for (const f of files) single.push(await one.writeFile(f));

  const coordinator = await scanned();
  const fresh = newJob();
  const helper = MaskJob.fromSnapshot(fresh.lex, fresh.handlers, structuredClone(coordinator.writeSnapshot()));
  const outcomes = new Map<string, FileOutcome>();
  for (const f of [...files].reverse()) if (coordinator.files.get(f.path)?.status !== 'skipped') outcomes.set(f.path, await helper.rewriteFile(f));
  const parallel = files.map((f) => (outcomes.has(f.path) ? coordinator.record(outcomes.get(f.path)!) : null));
  return { one, coordinator, helper, single, parallel };
}
