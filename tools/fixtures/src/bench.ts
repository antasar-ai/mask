// The benchmark: generate a corpus, mask it the way the app does, then let the independent leak
// checker search the output for every planted value.
//
//   node tools/fixtures/src/bench.ts [--seed 1] [--scale 1] [--oracle | --no-model] [--dtype q8|fp16|q4f16|fp32] [--threshold 0.3]
//     [--min-person 0.99] [--max-leaks 0] [--min-keep 1]   (CI: fail on any leak or any lost keep term)
//
//   The real model by default (models/). --oracle: a stand-in that marks exactly the people and companies planted in
//   the corpus, as a perfect model would: what is left is the masker's part (CI runs it, without the model download).
//   --no-model: fixed shapes only (emails, phones, IBANs, IDs, codenames); names leak by design.
//
// Exits 1 when a target is missed. Output goes to fixtures-out/ (gitignored).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  HandlerRegistry,
  LEXICON_FILES,
  Lexicon,
  MaskJob,
  parseLexiconFiles,
  textFallbackHandler,
  textFamilyHandlers,
  writeRestoreFile,
  type FormatHandler,
  type LexiconFiles,
  type NerModel,
} from '@antasar/mask-core';
import { formatReport, leakCheck } from './leakcheck.ts';
import { oracle } from './oracle.ts';
import type { GroundTruth } from './truth.ts';

const ROOT = join(import.meta.dirname, '../../..');
const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const seed = arg('seed', '1')!;
const scale = arg('scale', '1')!;
const threshold = Number(arg('threshold', '0.3'));
const useOracle = process.argv.includes('--oracle');
const useModel = !useOracle && !process.argv.includes('--no-model');
const corpus = join(ROOT, `fixtures-out/s${seed}-x${scale}`);
const out = join(ROOT, `fixtures-out/masked-s${seed}-x${scale}`);
const t = (label: string, t0: number) => console.log(`${label.padEnd(10)} ${((performance.now() - t0) / 1000).toFixed(1)} s`);

// ---- handlers: everything the formats packages export today ---------------------------------------

function isHandler(x: unknown): x is FormatHandler {
  const h = x as FormatHandler;
  return !!h && typeof h === 'object' && typeof h.id === 'string' && typeof h.accepts === 'function' && typeof h.process === 'function';
}

async function collectHandlers(): Promise<{ handlers: FormatHandler[]; missing: string[] }> {
  const found: FormatHandler[] = [];
  const missing: string[] = [];
  const tryImport = async (name: string, path: string, pick: (m: Record<string, unknown>) => FormatHandler[]) => {
    try {
      const m = (await import(path)) as Record<string, unknown>;
      const hs = pick(m);
      if (!hs.length) missing.push(`${name} (no handler exported yet)`);
      found.push(...hs);
    } catch (e) {
      missing.push(`${name} (${String(e).split('\n')[0]!.slice(0, 120)})`);
    }
  };
  const exported = (m: Record<string, unknown>) => Object.values(m).filter(isHandler);
  await tryImport('docx', join(ROOT, 'packages/core/src/formats/docx.ts'), exported);
  await tryImport('xlsx', join(ROOT, 'packages/core/src/formats/xlsx.ts'), exported);
  await tryImport('pptx', join(ROOT, 'packages/core/src/formats/pptx.ts'), exported);
  await tryImport('eml', join(ROOT, 'packages/core/src/formats/eml.ts'), exported);
  await tryImport('msg', join(ROOT, 'packages/core/src/formats/msg/msg.ts'), exported);
  await tryImport('pdf', join(ROOT, 'packages/pdf/src/index.ts'), exported);
  const seen = new Set<string>();
  const handlers = [...found, ...textFamilyHandlers].filter((h) => (seen.has(h.id) ? false : (seen.add(h.id), true)));
  return { handlers: [...handlers, textFallbackHandler], missing };
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split('\\').join('/'));
    }
  };
  walk(dir);
  return out.filter((f) => f !== 'ground-truth.json');
}

// ---- run ------------------------------------------------------------------------------------------------

if (!existsSync(join(corpus, 'ground-truth.json'))) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [join(ROOT, 'tools/fixtures/src/generate.ts'), '--seed', seed, '--scale', scale, '--out', corpus], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
  t('generate', t0);
}
const truth = JSON.parse(readFileSync(join(corpus, 'ground-truth.json'), 'utf8')) as GroundTruth;
const files = listFiles(corpus);

const lexFiles = Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles;
const lex = new Lexicon(parseLexiconFiles(lexFiles));
const { handlers, missing } = await collectHandlers();
console.log(`handlers: ${handlers.map((h) => h.id).join(', ')}`);
if (missing.length) console.log(`not yet available: ${missing.join('; ')}`);

let model: NerModel | undefined;
if (useModel) {
  const t0 = performance.now();
  const { PiiModel } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/', dtype: arg('dtype', 'q8') });
  t('model', t0);
}

if (useOracle) model = oracle(truth);

// The user types the project codenames into "Also mask these words".
// a fixed masking seed, so two runs on the same corpus write the same output
const job = new MaskJob(lex, new HandlerRegistry(handlers), { seed: `bench-${seed}`, threshold, customWords: truth.codenames ?? [] });
const jobFile = (path: string) => {
  const full = join(corpus, path);
  return { path, size: statSync(full).size, read: async () => new Uint8Array(readFileSync(full)) };
};

// the model reads the running text while the files are scanned, as in the app
if (model) job.readWhileScanning(model);
let t0 = performance.now();
for (const f of files) await job.scanFile(jobFile(f));
t('scan', t0);
t0 = performance.now();
await job.classify(model);
t('classify', t0);
const questions = job.questions();
console.log(`questions: ${questions.length}${questions.length ? ` (${questions.slice(0, 8).map((q) => q.text).join(', ')})` : ''}`);
job.skipQuestions();

t0 = performance.now();
rmSync(out, { recursive: true, force: true });
const pathMap: Record<string, string> = {};
for (const f of files) {
  const r = await job.writeFile(jobFile(f));
  if (!r) continue;
  pathMap[f] = r.path;
  const dest = join(out, r.path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, r.bytes);
}
t('write', t0);
// the restore file never goes into the output folder
writeFileSync(join(ROOT, `fixtures-out/restore-s${seed}-x${scale}.json`), await writeRestoreFile(job.restoreData()));

const s = job.summary();
console.log(`\nfiles ${s.files}: ${s.written} written, ${s.skipped} skipped ${JSON.stringify(s.reasons)}`);
for (const f of job.files.values()) if (f.status === 'skipped' && f.reason !== 'image' && f.reason !== 'video' && f.reason !== 'system') console.log(`  skipped ${f.path}: ${f.reason} ${f.detail ?? ''}`.slice(0, 200));
console.log(`found: ${s.people} people (${s.firstNames} first names, ${s.surnames} surnames), ${s.companies} companies, ${JSON.stringify(s.literals)}`);

const report = await leakCheck({ truth: join(corpus, 'ground-truth.json'), out, map: pathMap });
writeFileSync(join(ROOT, `fixtures-out/bench-s${seed}-x${scale}.json`), JSON.stringify(report, null, 1));
console.log('\n' + formatReport(report));

// pass/fail thresholds: --min-person, --max-leaks, --min-keep
const minPerson = Number(arg('min-person', '0'));
const person = report.byType.person?.recall ?? 1;
const fails: string[] = [];
if (minPerson && person < minPerson) fails.push(`person recall ${(person * 100).toFixed(1)}% < ${minPerson * 100}%`);
const maxLeaks = Number(arg('max-leaks', '-1'));
if (maxLeaks >= 0 && report.summary.leaked > maxLeaks) fails.push(`${report.summary.leaked} planted values left (allowed ${maxLeaks})`);
const minKeep = Number(arg('min-keep', '0'));
if (minKeep && report.keep.rate < minKeep) fails.push(`keep survival ${(report.keep.rate * 100).toFixed(1)}% < ${minKeep * 100}%`);
const hidden = report.byWhere['hidden-part'];
if (hidden && hidden.leaked > 0) fails.push(`${hidden.leaked} values left in hidden parts`);
if (fails.length) {
  console.log(`\nMISSED: ${fails.join('; ')}`);
  process.exit(1);
}
