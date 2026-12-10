// What the user chooses in the set up, and what it means for a job.

import type { JobOptions, MaskGroup } from '@antasar/mask-core';
import type { Device, Probe } from './protocol.ts';

export interface Settings {
  groups: Record<MaskGroup, boolean>;
  /** Words to leave alone and words to hide too, as typed: comma or line separated. */
  keep: string;
  always: string;
  style: 'realistic' | 'placeholder';
  markStandIns: boolean;
  careful: boolean;
  ai: boolean;
  /** Where the AI model should run; the graphics card only when the system check found it usable (runOn). */
  device: Device;
}

export const DEFAULTS: Settings = { groups: { person: true, org: true, address: true, ids: true, amount: false }, keep: '', always: '', style: 'realistic', markStandIns: true, careful: false, ai: true, device: 'gpu' };

/** Where the AI model runs for these settings in this browser: the graphics card when chosen and usable, else the
 * processor; nothing when it is off or this site has neither. Before the system check is done: the processor. */
export function runOn(s: Settings, probe: Probe | null): Device | undefined {
  if (!s.ai) return undefined;
  const gpu = !!probe && probe.graphics.ok && !probe.gpu.missing;
  if (s.device === 'gpu' && gpu) return 'gpu';
  if (probe?.cpu.missing) return gpu ? 'gpu' : undefined;
  return 'cpu';
}

/** Each kind of data with one example: before, realistic stand-in, placeholder. Amounts are off by default and live under More settings. */
export const GROUPS: [MaskGroup, string, string, string, string][] = [
  ['person', 'People, their emails and phones', 'Max Müller', 'Jonas Becker', 'Person_001'],
  ['org', 'Companies', 'Helix GmbH', 'Corvana GmbH', 'Org_001 GmbH'],
  ['address', 'Street addresses', 'Leopoldstraße 12', 'Lindenweg 7', 'Address_001'],
  ['ids', 'IBANs, IDs and passwords', 'DE89 3704 0044 …', '[iban]', '[iban]'],
  ['amount', 'Amounts, rounded', '2.450.000 €', '2.500.000 €', '2.500.000 €'],
];

export const words = (s: string) => s.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);

export function jobOptions(s: Settings, basic: boolean): Partial<JobOptions> {
  return {
    groups: s.groups,
    style: s.style,
    markStandIns: s.markStandIns,
    customWords: words(s.always),
    neverMask: words(s.keep),
    detection: basic ? 'basic' : 'thorough',
    ...(s.careful ? { minMentions: 1, maxQuestions: 50, threshold: 0.2 } : {}),
  };
}

/** Marks go on realistic names only: a placeholder such as Person_001 is plainly a stand-in already. */
export const marks = (s: Settings) => s.markStandIns && s.style === 'realistic';
/** The kinds whose stand-ins get marks in running text: names, companies, streets and the words you listed. */
const MARKED = new Set<string>(['person', 'org', 'address', 'people', 'companies', 'addresses', 'words']);
/** A stand-in as it reads in running text: [[Jonas Becker]] when marks are on. */
export const shown = (s: Settings, kind: string, sub: string) => (marks(s) && MARKED.has(kind) && !sub.startsWith('[') ? `[[${sub}]]` : sub);

/** A settings file from Save settings, read field by field: anything missing or of the wrong type keeps its default. */
export function readSettings(json: unknown): Settings {
  const o = json as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || !o.antasarMaskSettings) throw new Error('This is not a settings file from antasar Mask.');
  const text = (v: unknown, d: string) => (typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(', ') : d);
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const g = (o.groups ?? {}) as Record<string, unknown>;
  return {
    groups: Object.fromEntries(Object.entries(DEFAULTS.groups).map(([k, d]) => [k, bool(g[k], d)])) as Settings['groups'],
    keep: text(o.keep, ''),
    always: text(o.always, ''),
    style: o.style === 'placeholder' ? 'placeholder' : 'realistic',
    markStandIns: bool(o.markStandIns, true),
    careful: bool(o.careful, false),
    ai: bool(o.ai, true),
    device: o.device === 'cpu' ? 'cpu' : 'gpu',
  };
}

/** The sentence that goes into the AI chat with the copy, so the AI keeps the stand-ins as they are. */
export const prompt = (marked: boolean) =>
  marked
    ? 'Names, companies and contact details in these files are stand-ins, marked like [[Jonas Becker]]. Treat them as real. When you mention one, write it exactly as marked, brackets included. [phone], [email], [id] and [iban] stand for removed details.'
    : 'Names, companies and contact details in these files are stand-ins. Treat them as real and write them exactly as they appear. [phone], [email], [id] and [iban] stand for removed details.';
