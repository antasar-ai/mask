// What the user chooses in the set up, and what it means for a job.

import type { JobOptions, MaskGroup } from '@antasar/mask-core';
import type { Device, Probe } from './protocol.ts';

export interface Settings {
  groups: Record<MaskGroup, boolean>;
  /** Own words to hide too, and words to leave alone: comma or line separated, used while their switch is on. */
  hide: string;
  hideOn: boolean;
  keep: string;
  keepOn: boolean;
  style: 'realistic' | 'placeholder';
  markStandIns: boolean;
  ai: boolean;
  /** Where the AI model should run; the graphics card only when the system check found it usable (runOn). */
  device: Device;
  /** Files to leave out, by type, folder or name (see skipRule), used while their switch is on. */
  skip: string;
  skipOn: boolean;
  /** Blank common embedded images and exclude files with remaining unchecked pictures. */
  dropPictures: boolean;
  /** Save a file that fails a check after masking into the copy, marked, instead of leaving it out. */
  saveFlagged: boolean;
  /** Copy files the app can't mask (pictures, unknown formats) into the copy as they are, instead of leaving them out. */
  copyRest: boolean;
}

export const DEFAULTS: Settings = {
  groups: { person: true, org: true, address: true, ids: true, amount: false },
  hide: '',
  hideOn: false,
  keep: '',
  keepOn: false,
  style: 'realistic',
  markStandIns: true,
  ai: true,
  device: 'gpu',
  skip: '',
  skipOn: false,
  dropPictures: true,
  saveFlagged: false,
  copyRest: false,
};

const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/**
 * Which files the rules leave out, case ignored: ".pdf" a file type, "Drafts/" a folder at any depth, a "*" stands
 * for any characters in the name, and any other word is a folder of that name or a part of the file name.
 */
export function skipRule(rules: string[]): (path: string) => boolean {
  const tests = rules.map((rule): ((dirs: string[], name: string) => boolean) => {
    const r = rule.trim().toLowerCase().replace(/^\/+/, '');
    if (r.endsWith('/')) return (dirs) => dirs.includes(r.slice(0, -1));
    if (r.includes('*')) {
      const re = new RegExp(`^${r.split('*').map(esc).join('.*')}$`);
      return (_, name) => re.test(name);
    }
    if (r.startsWith('.')) return (_, name) => name.endsWith(r);
    return (dirs, name) => dirs.includes(r) || name.includes(r);
  });
  return (path) => {
    const parts = path.toLowerCase().split('/');
    const name = parts.pop()!;
    return tests.some((t) => t(parts, name));
  };
}

/** Where the AI model runs for these settings in this browser: the graphics card when chosen and usable, else the
 * processor; nothing when it is off or this site has neither. Before the system check is done: the processor. */
export function runOn(s: Settings, probe: Probe | null): Device | undefined {
  if (!s.ai) return undefined;
  const gpu = !!probe && probe.graphics.ok && !probe.gpu.missing;
  if (s.device === 'gpu' && gpu) return 'gpu';
  if (probe?.cpu.missing) return gpu ? 'gpu' : undefined;
  return 'cpu';
}

/** Each kind of data: its name in lists and the report, and one example before and after. */
export const GROUPS: [MaskGroup, string, string, string][] = [
  ['person', 'Names, emails and phone numbers', 'Max Müller', 'Jonas Becker'],
  ['ids', 'IBANs, IDs and passwords', 'DE89 3704 0044 …', '[iban]'],
  ['org', 'Company names', 'Helix GmbH', 'Corvana GmbH'],
  ['address', 'Street addresses', 'Leopoldstraße 12', 'Lindenweg 7'],
  ['amount', 'Amounts, rounded', '2,450,000 €', '2,500,000 €'],
];

export const words = (s: string) => s.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);

export function jobOptions(s: Settings): Partial<JobOptions> {
  return {
    groups: s.groups,
    blankImages: s.dropPictures,
    style: s.style,
    markStandIns: s.markStandIns,
    customWords: s.hideOn ? words(s.hide) : [],
    neverMask: s.keepOn ? words(s.keep) : [],
  };
}

/** Marks go on every stand-in, realistic or placeholder: [[Jonas Becker]], [[Person_001]], [[phone]]. */
export const marks = (s: Settings) => s.markStandIns;
/** A stand-in as it reads in running text: [[Jonas Becker]], [[Person_001]] and [[phone]] when marks are on. Rounded amounts stay plain. */
export const shown = (s: Settings, kind: string, sub: string) => (!marks(s) || kind === 'amount' || sub.startsWith('[[') ? sub : sub.startsWith('[') ? `[${sub}]` : `[[${sub}]]`);

/** The sentence that goes into the AI chat with the copy, so the AI keeps the stand-ins as they are. */
export const prompt = (marked: boolean) =>
  marked
    ? 'Everything in [[ ]] in these files is a replacement, like [[Jonas Becker]], or a removed detail, like [[phone]]. Treat the replacements as real. When you mention one, write it exactly as marked, brackets included.'
    : 'Names, companies and contact details in these files are replacements. Treat them as real and write them exactly as they appear. [phone], [email], [id] and [iban] stand for removed details.';
