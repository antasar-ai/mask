// Timing harness: generates a larger corpus, runs a job the way bench.ts does (no model), and prints the
// time per phase and per format, peak memory, and a digest of every written file so two runs can be
// compared for identical results.
//
//   node --expose-gc probes/speed.ts [--scale 13] [--seed 1] [--keep] [--repeat 1]
//   node --cpu-prof --cpu-prof-dir=.out/prof probes/speed.ts --keep
//
// The corpus goes to fixtures-out/speed-s<seed>-x<scale> and is deleted afterwards unless --keep.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, type FormatHandler, type LexiconFiles } from '@antasar/mask-core';
import { generate } from '../tools/fixtures/src/generate.ts';
import type { GroundTruth } from '../tools/fixtures/src/truth.ts';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const seed = Number(arg('seed', '1'));
const scale = Number(arg('scale', '13'));
const repeat = Number(arg('repeat', '1'));
const keep = process.argv.includes('--keep');
const corpus = join(ROOT, `fixtures-out/speed-s${seed}-x${scale}`);

let peakHeap = 0;
const sample = () => (peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed));
const sampler = setInterval(sample, 20);

if (!existsSync(join(corpus, 'ground-truth.json'))) {
  const t0 = performance.now();
  await generate({ seed, out: corpus, scale, quiet: true });
  console.log(`generate   ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}
const truth = JSON.parse(readFileSync(join(corpus, 'ground-truth.json'), 'utf8')) as GroundTruth;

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
const files = listFiles(corpus);
const bytesOnDisk = files.reduce((n, f) => n + statSync(join(corpus, f)).size, 0);
console.log(`corpus     ${files.length} files, ${(bytesOnDisk / 1e6).toFixed(1)} MB (scale ${scale}, seed ${seed})`);

const isHandler = (x: unknown): x is FormatHandler => !!x && typeof x === 'object' && typeof (x as FormatHandler).process === 'function' && typeof (x as FormatHandler).id === 'string';
const handlers: FormatHandler[] = [];
for (const p of ['docx', 'xlsx', 'pptx', 'eml', 'msg/msg']) handlers.push(...Object.values(await import(join(ROOT, `packages/core/src/formats/${p}.ts`))).filter(isHandler));
handlers.push(...Object.values(await import(join(ROOT, 'packages/pdf/src/index.ts'))).filter(isHandler));
const seen = new Set<string>();
const all = [...handlers, ...textFamilyHandlers].filter((h) => (seen.has(h.id) ? false : (seen.add(h.id), true)));
const lexFiles = Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles;
const lex = new Lexicon(parseLexiconFiles(lexFiles));

const ext = (f: string) => (f.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
const jobFile = (path: string) => {
  const full = join(corpus, path);
  return { path, size: statSync(full).size, read: async () => new Uint8Array(readFileSync(full)) };
};

for (let r = 0; r < repeat; r++) {
  peakHeap = 0;
  const job = new MaskJob(lex, new HandlerRegistry([...all, textFallbackHandler]), { customWords: truth.codenames ?? [], detection: 'basic' });
  const perFormat = new Map<string, { scan: number; write: number; n: number }>();
  const fmt = (f: string) => {
    let e = perFormat.get(ext(f));
    if (!e) perFormat.set(ext(f), (e = { scan: 0, write: 0, n: 0 }));
    return e;
  };
  const phases: [string, number][] = [];
  let t0 = performance.now();
  for (const f of files) {
    const t = performance.now();
    await job.scanFile(jobFile(f));
    const e = fmt(f);
    e.scan += performance.now() - t;
    e.n++;
  }
  phases.push(['scan', performance.now() - t0]);
  sample();
  // what the scan keeps until the write (only with --expose-gc)
  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  const retained = process.memoryUsage().heapUsed;
  t0 = performance.now();
  await job.classify(undefined);
  job.skipQuestions();
  phases.push(['classify', performance.now() - t0]);
  t0 = performance.now();
  job.getMasker();
  phases.push(['masker', performance.now() - t0]);
  t0 = performance.now();
  const digest = createHash('sha256');
  for (const f of files) {
    const t = performance.now();
    const out = await job.writeFile(jobFile(f));
    fmt(f).write += performance.now() - t;
    digest.update(`${f}\0${out?.path ?? '-'}\0`);
    if (out) digest.update(out.bytes);
  }
  phases.push(['write', performance.now() - t0]);
  sample();
  const s = job.summary();
  digest.update(JSON.stringify(s));

  console.log(`\nrun ${r + 1}`);
  for (const [name, ms] of phases) console.log(`${name.padEnd(10)} ${(ms / 1000).toFixed(2)} s`);
  console.log('per format  files   scan s  write s');
  for (const [f, e] of [...perFormat].sort((a, b) => b[1].scan + b[1].write - a[1].scan - a[1].write)) {
    console.log(`  ${f.padEnd(8)} ${String(e.n).padStart(6)} ${(e.scan / 1000).toFixed(2).padStart(8)} ${(e.write / 1000).toFixed(2).padStart(8)}`);
  }
  console.log(`files ${s.files}: ${s.written} written, ${s.skipped} skipped ${JSON.stringify(s.reasons)}; ${s.replacements} replacements, ${s.people} people, ${s.companies} companies`);
  console.log(`candidates ${job.scanner.candidates.size}`);
  console.log(`peak heap  ${(peakHeap / 1e6).toFixed(0)} MB, max RSS ${(process.resourceUsage().maxRSS / 1e3).toFixed(0)} MB${gc ? `, heap after scan ${(retained / 1e6).toFixed(0)} MB` : ''}`);
  console.log(`digest     ${digest.digest('hex').slice(0, 16)}`);
}
clearInterval(sampler);
if (!keep) rmSync(corpus, { recursive: true, force: true });
