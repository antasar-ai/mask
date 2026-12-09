// Over-masking: which words does a job replace or ask about that are not planted names?
// The benchmark measures missed names; this measures the other error, ordinary words turned into fake names.
//
//   node probes/precision.ts [--seed 1] [--scale 1] [--no-model]

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, type FormatHandler, type LexiconFiles, type NerModel } from '@antasar/mask-core';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const corpus = join(ROOT, `fixtures-out/s${arg('seed', '1')}-x${arg('scale', '1')}`);
const truth = JSON.parse(readFileSync(join(corpus, 'ground-truth.json'), 'utf8'));

// every word a planted value is made of counts as a true hit
const fold = (s: string) => s.toLowerCase().normalize('NFC');
const planted = new Set<string>();
const addWords = (s?: string) => s?.split(/[\s,.;:()/@_-]+/).forEach((w) => w.length > 1 && planted.add(fold(w)));
for (const p of truth.people ?? []) [p.first, p.last, p.username, p.email].forEach(addWords);
for (const o of truth.orgs ?? []) [o.name, ...(o.distinctive ?? [])].forEach(addWords);
for (const a of truth.addresses ?? []) [a.street].forEach(addWords);
for (const c of truth.codenames ?? []) addWords(c);
const isPlanted = (w: string) => {
  const parts = w.split(/[\s,.;:()/@_-]+/).filter((p) => p.length > 1 && !lex.isLegalForm(p));
  if (/^[A-ZÄÖÜ]{2,3}$/.test(w)) return initials.has(w);
  return parts.length > 0 && parts.every((p) => planted.has(fold(p)) || planted.has(fold(p).replace(/s$/, '')));
};
const initials = new Set<string>((truth.people ?? []).flatMap((p: { first: string; last: string }) => [p.first[0]! + p.last[0]!, p.first[0]! + p.last.slice(0, 2).toUpperCase()].map((s) => s.toUpperCase())));

const files: string[] = [];
const walk = (d: string) => {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (n !== 'ground-truth.json') files.push(relative(corpus, p));
  }
};
walk(corpus);

const handlers: FormatHandler[] = [];
for (const m of ['docx', 'xlsx', 'pptx', 'eml', 'msg/msg']) handlers.push(...(Object.values(await import(join(ROOT, `packages/core/src/formats/${m}.ts`))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
handlers.push(...(Object.values(await import(join(ROOT, 'packages/pdf/src/index.ts'))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles));

let model: NerModel | undefined;
if (!process.argv.includes('--no-model')) {
  const { PrivacyFilter } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = await PrivacyFilter.load({ localModelPath: join(ROOT, 'models') + '/', device: 'cpu', dtype: 'q4' });
}
const job = new MaskJob(lex, new HandlerRegistry([...handlers, ...textFamilyHandlers, textFallbackHandler]), { customWords: truth.codenames ?? [], detection: model ? 'thorough' : 'basic' });
for (const f of files) {
  const full = join(corpus, f);
  await job.scanFile({ path: f, size: statSync(full).size, read: async () => new Uint8Array(readFileSync(full)) });
}
await job.classify(model);

const questions = job.questions();
const badQ = questions.filter((q) => !isPlanted(q.text));
const entries = job.entries(100000);
const wrong = entries.filter((e) => e.decision !== 'keep' && !isPlanted(e.text));
const words = wrong.reduce((n, e) => n + e.mentions, 0);
console.log(`questions ${questions.length}, not names ${badQ.length}: ${badQ.map((q) => q.text).join(', ')}`);
console.log(`entries ${entries.length}, replaced but not planted ${wrong.length} (${words} mentions)`);
for (const e of wrong.sort((a, b) => b.mentions - a.mentions).slice(0, 60)) console.log(`  ${String(e.mentions).padStart(4)}  ${e.kind.padEnd(5)} ${e.text}`);
