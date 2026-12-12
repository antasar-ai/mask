// Leak checker: finds planted values from ground-truth.json in a masked output folder.
// Usage: node tools/fixtures/src/leakcheck.ts --truth fixtures-out/s1/ground-truth.json --out <masked folder>
//          [--report report.json] [--min-recall 0.95] [--min person=0.99 --min email=1] [--min-keep 0.9] [--quiet]
// Independent of packages/core: text comes from extract.ts, which pulls strings out of the bytes by brute force.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { asciiSlug, nameParts, translit } from './cast.ts';
import { extractViews, extractWarnings } from './extract.ts';
import type { GroundTruth, Planted, TruthFile, TruthPerson } from './truth.ts';

export interface Leak {
  file: string;
  outFile: string;
  type: string;
  where: string;
  form?: string;
  value: string;
  needle: string;
  context: string;
}

export interface Bucket {
  planted: number;
  leaked: number;
  recall: number;
}

export interface LeakReport {
  truth: string;
  out: string;
  summary: Bucket & { files: number; checkedFiles: number; missingFiles: number };
  byType: Record<string, Bucket>;
  byFormat: Record<string, Bucket>;
  byWhere: Record<string, Bucket>;
  byForm: Record<string, Bucket>;
  keep: { total: number; survived: number; rate: number; lost: { file: string; value: string }[] };
  leaks: Leak[];
  missing: string[];
  /** Output paths (files and folders) that contain a planted name, codename or org word. */
  pathLeaks: { path: string; value: string }[];
  /** Output files that no truth file maps to. */
  extraOutputs: string[];
  warnings: string[];
}

// ---------- matching ----------

const L = '\\p{L}\\p{N}';

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Regex source matching a name with umlaut variants (ü|ue|u, ß|ss) and flexible whitespace. */
function variantSource(s: string): string {
  let out = '';
  for (const ch of s) {
    const low = ch.toLowerCase();
    if (low === 'ä') out += '(?:ä|ae|a)';
    else if (low === 'ö') out += '(?:ö|oe|o)';
    else if (low === 'ü') out += '(?:ü|ue|u)';
    else if (low === 'ß') out += '(?:ß|ss)';
    else if (/\s/.test(ch)) out += '\\s+';
    else out += esc(ch);
  }
  return out;
}

/** Whole word, case-insensitive, with umlaut variants and an optional genitive ending. */
function wordRegex(s: string): RegExp {
  // a two-letter part (Lo, Li, Ng) is searched as written: in any case it occurs inside garbled binary text
  return new RegExp(`(?<![${L}])${variantSource(s)}(?:s|'s|’s|')?(?![${L}])`, s.length <= 2 ? 'u' : 'iu');
}

/** The same regex with the g flag, for findRegex with a skip. */
const everywhere = (re: RegExp) => new RegExp(re.source, `${re.flags}g`);

function fold(s: string): string {
  return asciiSlug(s).replace(/[^a-z0-9]/g, '');
}

function snippet(text: string, index: number, len: number): string {
  const a = Math.max(0, index - 40);
  const b = Math.min(text.length, index + len + 40);
  return text.slice(a, b).replace(/\s+/g, ' ').trim();
}

/** Mail local parts and @mentions, folded, split into segments. */
function handleTokens(text: string): { tok: string; index: number }[] {
  const out: { tok: string; index: number }[] = [];
  for (const m of text.matchAll(/([\p{L}\p{N}._%+-]+)@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu)) out.push({ tok: m[1] as string, index: m.index });
  for (const m of text.matchAll(/(?<![\p{L}\p{N}.])@([\p{L}\p{N}._-]{2,})/gu)) out.push({ tok: m[1] as string, index: m.index });
  for (const m of text.matchAll(/\[~(?:accountid:)?([^\]]+)\]/g)) out.push({ tok: m[1] as string, index: m.index });
  return out;
}

interface FileText {
  views: string[];
  compact: string;
  phoneRuns: string[];
  handles: { tok: string; index: number; view: number }[];
}

function phoneRuns(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:\+|00)?[\d(][\d \t\r\n/.\-()]{4,}\d/g)) {
    let run = m[0].replace(/\(0\)/g, '');
    const intl = /^\s*(\+|00)/.test(run);
    let digits = run.replace(/\D/g, '');
    if (intl) {
      if (run.trim().startsWith('00')) digits = digits.slice(2);
      if (digits.startsWith('49')) digits = '0' + digits.slice(2);
    }
    out.push(digits);
    run = '';
  }
  return out;
}

function prepare(views: string[]): FileText {
  const uniq = [...new Set(views.filter((v) => v && v.length > 0))];
  const handles: FileText['handles'] = [];
  uniq.forEach((v, i) => {
    for (const h of handleTokens(v)) handles.push({ ...h, view: i });
  });
  return {
    views: uniq,
    compact: uniq.join('\n').replace(/\s+/g, '').toUpperCase(),
    phoneRuns: uniq.flatMap(phoneRuns),
    handles,
  };
}

interface Hit {
  needle: string;
  context: string;
}

function findRegex(ft: FileText, re: RegExp, needle: string, skip?: (v: string, at: number, len: number) => boolean): Hit | null {
  for (const v of ft.views) {
    if (!skip) {
      const m = re.exec(v);
      if (m) return { needle, context: snippet(v, m.index, m[0].length) };
      continue;
    }
    re.lastIndex = 0;
    for (const m of v.matchAll(re)) if (!skip(v, m.index, m[0].length)) return { needle, context: snippet(v, m.index, m[0].length) };
  }
  return null;
}

/** The match sits in a run of 40+ base64 characters with letters of both cases and a digit. */
/** Two capitals that are something else: the legal form after a company name (Albora IT AG, Calium Immobilien KG),
 * AM/PM after a time (2:22 AM). */
function notInitials(v: string, at: number, len: number): boolean {
  const s = v.slice(at, at + len);
  const before = v.slice(Math.max(0, at - 24), at);
  if (/^(?:AG|KG|SE|UG|OG|GmbH|EG|EV)$/.test(s) && /\p{L}[\p{L}\p{M}.&-]*\s+$/u.test(before)) return true;
  return /^(?:AM|PM)$/.test(s) && /\d{1,2}[:.]\d{2}\s*$/.test(before);
}

function inBase64Run(v: string, at: number, len: number): boolean {
  const B64 = /[A-Za-z0-9+/=]/;
  let a = at;
  let b = at + len;
  while (a > 0 && B64.test(v[a - 1]!)) a--;
  while (b < v.length && B64.test(v[b]!)) b++;
  const run = v.slice(a, b);
  return run.length >= 40 && /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
}

function findInHandles(ft: FileText, name: string, others: string[] = []): Hit | null {
  const n = fold(name);
  if (n.length < 3) return null;
  // inside a longer handle the rest must be an initial or another part of the same name (mmueller, annamueller):
  // "bert" inside the substitute "bertram" is chance
  const rest = new Set(others.map(fold).filter((o) => o && o !== n));
  const counts = (s: string) => {
    const at = s.indexOf(n);
    if (at < 0) return false;
    const r = s.slice(0, at) + s.slice(at + n.length);
    return r.length <= 2 || rest.has(r) || [...rest].some((o) => r === o.charAt(0) + o || r === o + o.charAt(0));
  };
  for (const h of ft.handles) {
    const segs = asciiSlug(h.tok).split(/[._+-]+/);
    if (segs.some((s) => s === n || (n.length >= 4 && counts(s)))) {
      const v = ft.views[h.view] as string;
      return { needle: `${name} in ${h.tok}`, context: snippet(v, h.index, h.tok.length) };
    }
  }
  return null;
}

/** Search terms for a person entry: the first and last name parts the planted value contains. */
function personNeedles(p: Planted, person: TruthPerson | undefined): string[] {
  if (!person) return [p.value];
  const parts = [...nameParts(person.first), ...nameParts(person.last)].filter((x) => x.length >= 2);
  const fv = fold(p.value);
  const hit = parts.filter((x) => fv.includes(fold(x)));
  return hit.length ? hit : [p.value];
}

function checkPlanted(p: Planted, ft: FileText, truth: Index): Hit | null {
  switch (p.type) {
    case 'person': {
      const person = truth.people.get(p.entity);
      if (p.form === 'initials') {
        // two capitals occur by chance in base64 (attachments, images): a hit inside such a run does not count
        return findRegex(ft, new RegExp(`(?<![${L}])${esc(p.value)}(?![${L}])`, 'gu'), p.value, (v, at, len) => inBase64Run(v, at, len) || notInitials(v, at, len));
      }
      if (p.form === 'username') {
        const h = findRegex(ft, new RegExp(esc(p.value), 'i'), p.value);
        if (h) return h;
      }
      for (const n of personNeedles(p, person)) {
        // "Bär" is also searched as "baer" and "bar", in any case: inside base64 (attachments, images) that occurs by chance
        const h = findRegex(ft, everywhere(wordRegex(n)), n, inBase64Run) ?? findInHandles(ft, n, person ? [...nameParts(person.first), ...nameParts(person.last)] : []);
        if (h) return h;
      }
      return null;
    }
    case 'email': {
      const h = findRegex(ft, new RegExp(esc(p.value), 'i'), p.value);
      if (h) return h;
      const local = p.value.split('@')[0] ?? '';
      return local.length >= 3 ? findRegex(ft, new RegExp(`(?<![\\w.])${esc(local)}@`, 'i'), `${local}@`) : null;
    }
    case 'phone': {
      const person = truth.people.get(p.entity);
      // a bare number (an Excel cell that lost its leading zero) is searched as written
      const digits = /^\d+$/.test(p.value) ? p.value : (person?.phoneDigits ?? p.value.replace(/\D/g, ''));
      const run = ft.phoneRuns.find((r) => r.includes(digits));
      if (!run) return null;
      // locate a readable context: the last 4 digits
      const tail = digits.slice(-4);
      const ctx = findRegex(ft, new RegExp(tail.split('').join('[\\s/.\\-]*')), digits);
      return { needle: digits, context: ctx?.context ?? run };
    }
    case 'iban': {
      const iban = p.entity.replace(/\s+/g, '').toUpperCase();
      if (!ft.compact.includes(iban)) return null;
      const ctx = findRegex(ft, new RegExp(iban.slice(-4).split('').join('\\s*')), iban);
      return { needle: iban, context: ctx?.context ?? iban };
    }
    case 'org': {
      const org = truth.orgs.get(p.entity);
      if (org && p.value === org.domain) return findRegex(ft, new RegExp(esc(org.domain), 'i'), org.domain);
      const words = (org?.distinctive ?? []).filter((d) => p.value.toLowerCase().includes(d.toLowerCase()));
      for (const w of words.length ? words : [p.value]) {
        const h = findRegex(ft, everywhere(wordRegex(w)), w, inBase64Run);
        if (h) return h;
      }
      return null;
    }
    case 'address': {
      const a = truth.addresses.get(p.entity);
      const street = a?.street ?? p.value.split(/\s\d/)[0] ?? p.value;
      const variants = [street];
      if (/straße$/i.test(street)) variants.push(street.replace(/straße$/i, 'str.'), street.replace(/straße$/i, 'strasse'));
      for (const v of variants) {
        const h = findRegex(ft, new RegExp(`(?<![${L}])${variantSource(v)}(?![${L}])`, 'iu'), v);
        if (h) return h;
      }
      return null;
    }
    case 'custom':
      return findRegex(ft, wordRegex(p.value), p.value);
    case 'id':
    default:
      return findRegex(ft, new RegExp(esc(p.value), 'i'), p.value);
  }
}

// ---------- files ----------

interface Index {
  people: Map<string, TruthPerson>;
  orgs: Map<string, GroundTruth['orgs'][number]>;
  addresses: Map<string, GroundTruth['addresses'][number]>;
}

function listFiles(root: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  const walk = (d: string) => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const e of entries.sort()) {
      const abs = join(d, e);
      const rel = relative(root, abs).split(sep).join('/');
      if (statSync(abs).isDirectory()) {
        dirs.push(rel);
        walk(abs);
      } else files.push(rel);
    }
  };
  walk(root);
  return { files, dirs };
}

/** Maps a truth path to an output path: exact, or with planted file-name values as wildcards (.msg may become .eml). */
function mapOutput(f: TruthFile, outputs: Set<string>, taken: Set<string>): string | null {
  if (outputs.has(f.path) && !taken.has(f.path)) return f.path;
  const values = [...new Set(f.planted.filter((p) => p.where === 'filename').map((p) => p.value))].sort((a, b) => b.length - a.length);
  let src = esc(f.path);
  for (const v of values) src = src.split(esc(v)).join('(.+?)');
  if (/\\\.msg$/.test(src)) src = src.replace(/\\\.msg$/, '\\.(?:msg|eml)');
  if (src === esc(f.path) && !f.path.endsWith('.msg')) return null;
  const re = new RegExp(`^${src}$`, 'u');
  for (const o of outputs) if (!taken.has(o) && re.test(o)) return o;
  return null;
}

function bucket(): Bucket {
  return { planted: 0, leaked: 0, recall: 1 };
}

function add(map: Record<string, Bucket>, key: string, leaked: boolean): void {
  const b = (map[key] ??= bucket());
  b.planted++;
  if (leaked) b.leaked++;
}

function finish(map: Record<string, Bucket>): void {
  for (const b of Object.values(map)) b.recall = b.planted ? 1 - b.leaked / b.planted : 1;
}

export interface LeakCheckOptions {
  truth: GroundTruth | string;
  out: string;
  /** Original path → output path, when the masker renamed files. Unlisted files are matched as before. */
  map?: Record<string, string>;
}

export async function leakCheck(opts: LeakCheckOptions): Promise<LeakReport> {
  const truthPath = typeof opts.truth === 'string' ? resolve(opts.truth) : '(in memory)';
  const truth: GroundTruth = typeof opts.truth === 'string' ? (JSON.parse(readFileSync(truthPath, 'utf8')) as GroundTruth) : opts.truth;
  const outRoot = resolve(opts.out);
  const idx: Index = {
    people: new Map(truth.people.map((p) => [p.id, p])),
    orgs: new Map(truth.orgs.map((o) => [o.id, o])),
    addresses: new Map(truth.addresses.map((a) => [a.id, a])),
  };
  extractWarnings.length = 0;
  const { files: outFiles, dirs } = listFiles(outRoot);
  const outputs = new Set(outFiles.filter((f) => f !== 'ground-truth.json' && !f.endsWith('.leak-report.json')));
  const taken = new Set<string>();

  const report: LeakReport = {
    truth: truthPath,
    out: outRoot,
    summary: { planted: 0, leaked: 0, recall: 1, files: truth.files.length, checkedFiles: 0, missingFiles: 0 },
    byType: {},
    byFormat: {},
    byWhere: {},
    byForm: {},
    keep: { total: 0, survived: 0, rate: 1, lost: [] },
    leaks: [],
    missing: [],
    pathLeaks: [],
    extraOutputs: [],
    warnings: [],
  };

  // Exact matches first so wildcard mapping cannot steal them.
  const mapping = new Map<TruthFile, string | null>();
  for (const f of truth.files) {
    const o = opts.map?.[f.path];
    if (o && outputs.has(o) && !taken.has(o)) {
      mapping.set(f, o);
      taken.add(o);
    }
  }
  for (const f of truth.files) if (!mapping.has(f) && outputs.has(f.path) && !taken.has(f.path)) {
    mapping.set(f, f.path);
    taken.add(f.path);
  }
  for (const f of truth.files) {
    if (mapping.has(f)) continue;
    const o = mapOutput(f, outputs, taken);
    mapping.set(f, o);
    if (o) taken.add(o);
  }

  for (const f of truth.files) {
    const outPath = mapping.get(f) ?? null;
    if (!outPath) {
      report.missing.push(f.path);
      continue;
    }
    report.summary.checkedFiles++;
    const bytes = new Uint8Array(readFileSync(join(outRoot, outPath)));
    const ft = prepare(extractViews(bytes, basename(outPath)));
    // glued words are split as a reader would: ProtokollMueller
    const pathText = prepare([outPath, outPath.replace(/[_-]+/g, ' '), outPath.replace(/[_-]+/g, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')]);
    for (const p of f.planted) {
      // File-name values in the file's own path are checked against the output path; attachment and ZIP entry
      // names live inside the file and are checked against its content.
      const onPath = p.where === 'filename' && f.path.includes(p.value);
      const hit = checkPlanted(p, onPath ? pathText : ft, idx);
      const leaked = hit !== null;
      report.summary.planted++;
      if (leaked) report.summary.leaked++;
      add(report.byType, p.type, leaked);
      add(report.byFormat, f.format, leaked);
      add(report.byWhere, p.where, leaked);
      if (p.form) add(report.byForm, p.form, leaked);
      if (hit) {
        const leak: Leak = { file: f.path, outFile: outPath, type: p.type, where: p.where, value: p.value, needle: hit.needle, context: hit.context };
        if (p.form) leak.form = p.form;
        report.leaks.push(leak);
      }
    }
    for (const k of [...new Set(f.keep)]) {
      report.keep.total++;
      if (ft.views.some((v) => v.includes(k))) report.keep.survived++;
      else report.keep.lost.push({ file: f.path, value: k });
    }
  }
  report.summary.missingFiles = report.missing.length;
  report.summary.recall = report.summary.planted ? 1 - report.summary.leaked / report.summary.planted : 1;
  for (const m of [report.byType, report.byFormat, report.byWhere, report.byForm]) finish(m);
  report.keep.rate = report.keep.total ? report.keep.survived / report.keep.total : 1;
  report.extraOutputs = [...outputs].filter((o) => !taken.has(o));

  // Every output path against every planted name, codename and org word.
  const terms: string[] = [];
  for (const p of truth.people) terms.push(...nameParts(p.first), ...nameParts(p.last));
  for (const o of truth.orgs) terms.push(...o.distinctive);
  terms.push(...truth.codenames);
  const termRes = [...new Set(terms.filter((t) => t.length >= 3))].map((t) => ({ t, re: wordRegex(t), tr: wordRegex(translit(t)) }));
  for (const pth of [...dirs, ...outputs]) {
    const text = pth.replace(/[_-]+/g, ' ');
    for (const { t, re, tr } of termRes) if (re.test(text) || tr.test(text)) report.pathLeaks.push({ path: pth, value: t });
  }
  report.warnings = [...new Set(extractWarnings)];
  return report;
}

// ---------- CLI ----------

function pct(b: Bucket): string {
  return `${(b.recall * 100).toFixed(1).padStart(5)}%  ${String(b.leaked).padStart(4)}/${String(b.planted).padEnd(5)}`;
}

export function formatReport(r: LeakReport): string {
  const lines: string[] = [];
  lines.push(`Leak check: ${r.out}`);
  lines.push(`files ${r.summary.checkedFiles}/${r.summary.files} checked, ${r.summary.missingFiles} missing, ${r.extraOutputs.length} extra`);
  lines.push(`recall ${pct(r.summary)} (recall = share of planted values NOT found; leaked/planted)`);
  const table = (title: string, m: Record<string, Bucket>) => {
    lines.push('', title);
    for (const [k, b] of Object.entries(m).sort()) lines.push(`  ${k.padEnd(12)} ${pct(b)}`);
  };
  table('by type', r.byType);
  table('by where', r.byWhere);
  table('by format', r.byFormat);
  table('by person form', r.byForm);
  lines.push('', `keep survival ${(r.keep.rate * 100).toFixed(1)}%  ${r.keep.survived}/${r.keep.total}`);
  if (r.pathLeaks.length) lines.push(`path leaks: ${r.pathLeaks.length}`);
  if (r.leaks.length) {
    lines.push('', `first leaks (${r.leaks.length} total):`);
    for (const l of r.leaks.slice(0, 15)) lines.push(`  [${l.type}/${l.where}] ${l.value} in ${l.outFile}: …${l.context}…`);
  }
  for (const w of r.warnings) lines.push(`warning: ${w}`);
  return lines.join('\n');
}

function args(): Map<string, string[]> {
  const m = new Map<string, string[]>();
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const k = a[i] as string;
    if (!k.startsWith('--')) continue;
    const v = a[i + 1] && !(a[i + 1] as string).startsWith('--') ? (a[++i] as string) : 'true';
    m.set(k.slice(2), [...(m.get(k.slice(2)) ?? []), v]);
  }
  return m;
}

if (import.meta.main) {
  const a = args();
  const truth = a.get('truth')?.[0];
  const out = a.get('out')?.[0];
  if (!truth || !out) {
    console.error('usage: leakcheck.ts --truth <ground-truth.json> --out <masked folder> [--report file] [--min-recall 0.95] [--min type=0.99] [--min-keep 0.9]');
    process.exit(2);
  }
  const r = await leakCheck({ truth, out });
  const reportPath = a.get('report')?.[0] ?? join(dirname(resolve(out)), `${basename(resolve(out))}.leak-report.json`);
  writeFileSync(reportPath, JSON.stringify(r, null, 2));
  if (!a.has('quiet')) console.log(formatReport(r));
  console.log(`report: ${reportPath}`);
  const fails: string[] = [];
  const minRecall = a.get('min-recall')?.[0];
  if (minRecall && r.summary.recall < Number(minRecall)) fails.push(`overall recall ${r.summary.recall.toFixed(3)} < ${minRecall}`);
  for (const spec of a.get('min') ?? []) {
    const [key, val] = spec.split('=');
    const b = r.byType[key ?? ''] ?? r.byWhere[key ?? ''] ?? r.byFormat[key ?? ''];
    if (b && b.recall < Number(val)) fails.push(`${key} recall ${b.recall.toFixed(3)} < ${val}`);
  }
  const minKeep = a.get('min-keep')?.[0];
  if (minKeep && r.keep.rate < Number(minKeep)) fails.push(`keep survival ${r.keep.rate.toFixed(3)} < ${minKeep}`);
  if (fails.length) {
    for (const f of fails) console.error(`FAIL ${f}`);
    process.exit(1);
  }
}
