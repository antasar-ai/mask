// node probes/model-eval.ts [--lang de|en|both | --input file.jsonl] [--limit N] [--threshold 0.3] [--no-model] [--show]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FullTextRead, HandlerRegistry, MaskJob, textFallbackHandler, textFamilyHandlers, utf8, type Edit } from '@antasar/mask-core';
import { PiiModel } from '@antasar/mask-model';
import { coverage, readExample, type Example } from '../tools/fixtures/src/eval-score.ts';
import { loadLexicon } from './model-eval-lex.ts';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1]!;
};
const input = arg('input', '');
const lang = arg('lang', 'both');
const files = input ? [input] : (lang === 'both' ? ['de', 'en'] : [lang]).map((l) => join(ROOT, `fixtures/eval/ner-${l}.jsonl`));
const limit = Number(arg('limit', '100000'));
const threshold = Number(arg('threshold', '0.3'));
const lex = loadLexicon();
const model = process.argv.includes('--no-model') ? undefined : await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/' });

function report(examples: Example[], edits: { start: number; end: number }[][]) {
  const counts = new Map<string, { full: number; partial: number; missed: number }>();
  let clean = 0;
  let changed = 0;
  let outside = 0;
  const misses: string[] = [];
  const extras: string[] = [];
  examples.forEach((e, i) => {
    const result = coverage(e, edits[i]!);
    outside += result.outside;
    if (!e.spans.length) {
      clean++;
      if (result.outside) changed++;
    }
    for (const { label, start, end, status } of result.results) {
      let row = counts.get(label);
      if (!row) counts.set(label, (row = { full: 0, partial: 0, missed: 0 }));
      row[status]++;
      if (status !== 'full' && misses.length < 20) misses.push(`  line ${i + 1} ${label} ${status} ${JSON.stringify(e.text.slice(start, end))}`);
    }
    if (result.outside && extras.length < 10) extras.push(`  line ${i + 1} changed ${result.outside} non-space units outside labels`);
  });
  console.log('  label                      full    partial   missed   full %');
  for (const [label, { full, partial, missed }] of counts) {
    const pct = (100 * full / (full + partial + missed)).toFixed(1);
    console.log(`  ${label.padEnd(24)}${String(full).padStart(7)}${String(partial).padStart(10)}${String(missed).padStart(9)}${pct.padStart(9)}`);
  }
  console.log(`  changed ${changed}/${clean} documents with no labels, ${outside} non-space UTF-16 units outside labels across all documents`);
  if (process.argv.includes('--show')) console.log([...misses, ...extras].join('\n'));
}

for (const file of files) {
  const examples = readFileSync(file, 'utf8').trimEnd().split('\n').slice(0, limit).map(readExample);
  console.log(`\n${file} · ${examples.length} documents · threshold ${threshold} · label-agnostic coverage`);
  if (model && !process.argv.includes('--mask-only')) {
    const before = model.stats.tokens;
    const started = performance.now();
    const read = new FullTextRead(model);
    examples.forEach((e, i) => read.add(e.text, String(i)));
    const predictions = await read.finish();
    const ms = performance.now() - started;
    console.log(`Model only (${Math.round(ms)} ms, ${Math.round((model.stats.tokens - before) * 1000 / ms)} tokens/s)`);
    report(examples, predictions.map((spans) => spans.filter((s) => !s.soft && s.score >= threshold)));
  }

  // Numeric filenames keep dataset IDs out of the model context. A shared
  // register allows the same cross-file evidence as a real folder.
  const job = new MaskJob(lex, new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]), { threshold, seed: 'eval' });
  const inputs = examples.map((e, i) => {
    const bytes = utf8(e.text);
    return { path: `${i + 1}.txt`, size: bytes.length, read: async () => bytes };
  });
  for (const f of inputs) await job.scanFile(f);
  const start = performance.now();
  await job.classify(model);
  console.log(`Masker ${model ? 'with' : 'without'} model (classify ${Math.round(performance.now() - start)} ms)`);
  const edits: Edit[][] = [];
  for (const [i, f] of inputs.entries()) {
    let at = 0;
    const row: Edit[] = [];
    for (const seg of (await job.preview(f, Infinity)).segments) {
      const offset = examples[i]!.text.indexOf(seg.text, at);
      if (offset < 0) throw new Error(`Cannot align preview with line ${i + 1}`);
      for (const x of seg.edits) row.push({ ...x, start: x.start + offset, end: x.end + offset });
      at = offset + seg.text.length;
    }
    edits.push(row);
  }
  report(examples, edits);
}
await model?.dispose();
