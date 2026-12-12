// What grows with the folder: time and memory of scan, decide and write, and the size of what the job keeps,
// on a generated corpus. Run it at two scales and compare: what doubles with the folder is what breaks first.
//
//   node --expose-gc probes/scale.ts [--seed 2] [--scale 8] [--model] [--budget 0]

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, writeRestoreFile, type FormatHandler, type LexiconFiles, type NerModel } from '@antasar/mask-core';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const seed = arg('seed', '2');
const scale = arg('scale', '8');
const corpus = join(ROOT, `fixtures-out/s${seed}-x${scale}`);
if (!existsSync(join(corpus, 'ground-truth.json'))) {
  const r = spawnSync(process.execPath, [join(ROOT, 'tools/fixtures/src/generate.ts'), '--seed', seed, '--scale', scale, '--out', corpus], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(1);
}
const truth = JSON.parse(readFileSync(join(corpus, 'ground-truth.json'), 'utf8'));
const list = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(join(dir, e.name)) : [join(dir, e.name)]));
const files = list(corpus).map((p) => relative(corpus, p)).filter((p) => p !== 'ground-truth.json').sort();
const bytes = files.reduce((n, f) => n + statSync(join(corpus, f)).size, 0);

const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles));
const handlers: FormatHandler[] = [];
for (const m of ['docx', 'xlsx', 'pptx', 'eml', 'msg/msg']) handlers.push(...(Object.values(await import(join(ROOT, `packages/core/src/formats/${m}.ts`))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
handlers.push(...(Object.values(await import(join(ROOT, 'packages/pdf/src/index.ts'))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
let model: NerModel | undefined;
if (process.argv.includes('--model')) {
  const { PiiModel } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/', dtype: 'q8' });
}
const job = new MaskJob(lex, new HandlerRegistry([...handlers, ...textFamilyHandlers, textFallbackHandler]), { seed: 'scale', customWords: truth.codenames ?? [], detection: model ? 'thorough' : 'basic', ...(process.argv.includes('--budget') ? { fullTextBudget: Number(arg('budget', '0')) } : {}) });
const read = (path: string) => ({ path, size: statSync(join(corpus, path)).size, read: async () => new Uint8Array(readFileSync(join(corpus, path))) });

// the most memory the process held during a step
let peak = 0;
const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
const mb = (n: number) => `${(n / 1e6).toFixed(0)} MB`;
const kept = () => {
  (globalThis as { gc?: () => void }).gc?.();
  return process.memoryUsage().heapUsed;
};
const rows: string[][] = [];
const step = async (name: string, f: () => Promise<unknown>) => {
  kept();
  peak = process.memoryUsage().rss;
  const t0 = performance.now();
  await f();
  rows.push([name, `${((performance.now() - t0) / 1000).toFixed(1)} s`, `peak ${mb(peak)}`, `kept ${mb(kept())}`]);
};

const base = kept();
await step('scan', async () => {
  for (const f of files) await job.scanFile(read(f));
});
await step('decide', async () => {
  await job.classify(model);
  job.skipQuestions();
});
let out = 0;
await step('write', async () => {
  for (const f of files) out += (await job.writeFile(read(f)))?.bytes.length ?? 0;
});
let key = 0;
await step('key data', async () => job.restoreData());
await step('key file', async () => (key = (await writeRestoreFile(job.restoreData())).length));
clearInterval(sample);

const s = job.scanner;
const r = job.reg;
const ctx = [...s.candidates.values()].reduce((n, c) => n + c.contexts.length, 0);
console.log(`corpus s${seed}-x${scale}: ${files.length} files, ${mb(bytes)}, output ${mb(out)}; heap before ${mb(base)}`);
for (const row of rows) console.log(row.map((c, i) => c.padEnd(i ? 14 : 9)).join(''));
console.log(`candidates ${s.candidates.size} (${ctx} contexts), texts ${s.texts.length}${s.partial ? ' (partial)' : ''}, model words ${s.modelPerson.size + s.modelOrg.size}`);
console.log(`register: ${r.first.size} first, ${r.last.size} last, ${r.orgs.size} orgs, ${r.literals.size} literals, ${r.pairs.size} pairs, ${r.phrases.size} phrases`);
console.log(`restore entries ${job.restoreData().entries.length}, key file ${mb(key)}, files tracked ${job.files.size}, held ${job.held.size}`);
