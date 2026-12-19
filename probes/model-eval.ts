// Step 3 probe: how well do the model alone, and rules + model + masker together, find the planted
// values in fixtures/eval? Prints recall per label, false alarms and speed.
//
//   node probes/model-eval.ts [--lang de|en|both] [--limit N] [--threshold 0.3] [--no-model]

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HandlerRegistry,
  MaskJob,
  textFallbackHandler,
  textFamilyHandlers,
  utf8,
  type Edit,
  type NerModel,
  type NerSpan,
} from '@antasar/mask-core';
import { PiiModel } from '@antasar/mask-model';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const langs = (arg('lang', 'both') === 'both' ? ['de', 'en'] : [arg('lang')!]) as ('de' | 'en')[];
const limit = Number(arg('limit', '100000'));
const threshold = Number(arg('threshold', '0.3'));
const useModel = !process.argv.includes('--no-model');

interface Example {
  id: string;
  text: string;
  spans: { start: number; end: number; label: string }[];
}


import { loadLexicon } from './model-eval-lex.ts';

const MODEL_LABEL: Record<string, string[]> = { person: ['person'], email: ['email'], phone: ['phone'], address: ['address'], iban: ['account'] };
const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');

/** Name-like tokens of a gold span: what must not survive masking. */
function nameTokens(text: string, s: { start: number; end: number }) {
  const out: { start: number; end: number }[] = [];
  for (const m of text.slice(s.start, s.end).matchAll(/[\p{L}][\p{L}\p{M}'’]*/gu)) {
    const w = m[0];
    if (w.length < 3 || /^(von|van|der|den|dem|zu|zum|zur|vom|del|della|ten|ter|dos|Dr|Prof|Herr|Herrn|Frau|Mr|Mrs|Ms)$/i.test(w)) continue;
    out.push({ start: s.start + m.index, end: s.start + m.index + w.length });
  }
  return out;
}

const lex = loadLexicon();
let model: (NerModel & { stats?: { tokens: number; ms: number } }) | undefined;
if (useModel) {
  const t0 = performance.now();
  model = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/' });
  console.log(`model loaded in ${Math.round(performance.now() - t0)} ms`);
}

for (const lang of langs) {
  const examples: Example[] = readFileSync(join(ROOT, `fixtures/eval/ner-${lang}.jsonl`), 'utf8')
    .split('\n')
    .filter(Boolean)
    .slice(0, limit)
    .map((l) => JSON.parse(l));
  console.log(`\n== ${lang}: ${examples.length} examples`);

  // 1. the model alone
  if (model) {
    const t0 = performance.now();
    const pred: NerSpan[][] = await model.detect(examples.map((e) => e.text));
    const ms = performance.now() - t0;
    const rows: string[] = [];
    for (const label of Object.keys(MODEL_LABEL)) {
      let gold = 0;
      let hard = 0;
      let soft = 0;
      examples.forEach((e, i) => {
        for (const g of e.spans.filter((s) => s.label === label)) {
          gold++;
          const hits = pred[i]!.filter((p) => MODEL_LABEL[label]!.includes(p.label) && overlaps(p, g));
          if (hits.some((p) => !p.soft)) hard++;
          if (hits.some((p) => !p.soft || p.score >= 0.1)) soft++;
        }
      });
      if (gold) rows.push(`${label.padEnd(8)} gold ${String(gold).padStart(4)}  decoded ${pct(hard, gold).padStart(6)}  incl. soft ≥0.1 ${pct(soft, gold).padStart(6)}`);
    }
    let fp = 0;
    let all = 0;
    examples.forEach((e, i) => {
      for (const p of pred[i]!.filter((p) => !p.soft && p.label === 'person')) {
        all++;
        if (!e.spans.some((g) => overlaps(g, p))) fp++;
      }
    });
    console.log('model alone');
    for (const r of rows) console.log('  ' + r);
    console.log(`  person spans outside any gold span: ${fp} of ${all} (${pct(fp, all)})`);
    const tokens = model.stats?.tokens ?? 0;
    console.log(`  ${Math.round(ms)} ms, ${Math.round(tokens / (ms / 1000))} tokens/s incl. tokenizing`);
  }

  // 2. the whole chain: one job over all examples, each example one file
  const job = new MaskJob(lex, new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]), { threshold });
  const fileOf = (e: Example) => {
    const b = utf8(e.text);
    return { path: `${e.id}.txt`, size: b.length, read: async () => b };
  };
  for (const e of examples) await job.scanFile(fileOf(e));
  const t1 = performance.now();
  await job.classify(model);
  const classifyMs = performance.now() - t1;
  const byLabel: Record<string, { gold: number; masked: number }> = {};
  let initials = 0;
  let initialsMasked = 0;
  let edits = 0;
  let falseEdits = 0;
  const misses: string[] = [];
  const falses: string[] = [];
  for (const e of examples) {
    // as the file is written: segment by segment, with the model's marks of that file
    const ed: Edit[] = [];
    let at = 0;
    for (const seg of (await job.preview(fileOf(e), Infinity)).segments) {
      const start = e.text.indexOf(seg.text, at);
      if (start < 0) continue;
      for (const x of seg.edits) ed.push({ ...x, start: x.start + start, end: x.end + start });
      at = start + seg.text.length;
    }
    edits += ed.length;
    for (const x of ed) {
      if (!e.spans.some((g) => overlaps(g, x))) {
        falseEdits++;
        if (falses.length < 25) falses.push(`${e.text.slice(x.start, x.end)} → ${x.text}`);
      }
    }
    for (const g of e.spans) {
      const b = (byLabel[g.label] ??= { gold: 0, masked: 0 });
      b.gold++;
      const toks = g.label === 'person' ? nameTokens(e.text, g) : [g];
      if (g.label === 'person' && !toks.length) {
        // initials only (KM, TG): reported apart, the masker leaves two-letter tokens alone
        b.gold--;
        initials++;
        if (ed.some((x) => overlaps(x, g))) initialsMasked++;
        continue;
      }
      const ok = toks.length > 0 && toks.every((t) => ed.some((x) => x.start <= t.start && x.end >= t.end) || ed.some((x) => overlaps(x, t) && g.label !== 'person'));
      if (ok) b.masked++;
      else if (g.label === 'person' && misses.length < 25) misses.push(`${e.text.slice(g.start, g.end)}  «${e.text.slice(Math.max(0, g.start - 30), g.end + 20).replace(/\n/g, ' ')}»`);
    }
  }
  console.log(`rules + ${model ? 'model' : 'no model'} + masker (threshold ${threshold}, classify ${Math.round(classifyMs)} ms)`);
  for (const [label, b] of Object.entries(byLabel)) console.log(`  ${label.padEnd(8)} gold ${String(b.gold).padStart(4)}  masked ${pct(b.masked, b.gold).padStart(6)}`);
  console.log(`  initials only    gold ${String(initials).padStart(4)}  masked ${pct(initialsMasked, initials).padStart(6)} (not counted above)`);
  console.log(`  replacements outside gold spans: ${falseEdits} of ${edits} (${pct(falseEdits, edits)})`);
  if (process.argv.includes('--show')) {
    console.log('  missed people:');
    for (const m of misses) console.log('    ' + m);
    console.log('  replaced outside gold:');
    for (const f of falses) console.log('    ' + f);
  }
}
