// Compares ONNX files of the model on the same input, read the way the app reads (pii-model.ts: windows of 512
// tokens, batches of 4,096): how fast each one is, and how far its answers are from the original fp32 model's.
// - labels: the top label of every token, against the reference's
// - spans: the words the app would act on (not soft, score >= 0.3), against the reference's
// - recall: the labelled names, companies, phones … of fixtures/eval found, as probes/model-eval.ts counts them
//
//   node probes/model-variants.ts --ep webgpu|cpu --ref <fp32.onnx> [--ref-ep cpu] [--chars 300000] <variant.onnx> …

import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { NerSpan } from '@antasar/mask-core';
import { PiiModel } from '@antasar/mask-model';

const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2);
const opt = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1]! : def;
};
const ep = opt('ep', 'cpu');
const refEp = opt('ref-ep', 'cpu');
const ref = opt('ref', join(ROOT, 'models/bardsai/eu-pii-anonimization-multilang-v3/onnx/model.onnx'));
const chars = Number(opt('chars', '300000'));
// the app's reading, changed for the variants only: tokens per batch
const maxTokens = Number(opt('max-tokens', '4096'));
const variants = args;

const req = createRequire(realpathSync(join(ROOT, 'packages/model/node_modules/@huggingface/transformers/package.json')));
const ort = req('onnxruntime-node') as typeof import('onnxruntime-node');

// long documents, as the full read sees them: the text files of a generated corpus, one document per file
const corpus = join(ROOT, 'fixtures-out/s2-x8');
const list = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(join(d, e.name)) : [join(d, e.name)]));
const docs: string[] = [];
let total = 0;
for (const f of list(corpus).filter((f) => /\.(txt|md|csv|eml|json|html)$/i.test(f)).sort()) {
  if (total >= chars) break;
  const t = readFileSync(f, 'utf8').slice(0, 100_000);
  docs.push(t);
  total += t.length;
}
type Example = { text: string; spans: { start: number; end: number; label: string }[] };
const examples: Example[] = ['de', 'en'].flatMap((l) => readFileSync(join(ROOT, `fixtures/eval/ner-${l}.jsonl`), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)));
const LABELS: Record<string, string[]> = { person: ['person'], org: ['org'], email: ['email'], phone: ['phone'], iban: ['account'], id: ['account'], address: ['address'] };
const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;

// the app's own window, batch and decoding code; only the ONNX session behind it changes
const pm = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/', dtype: 'q8' });

type Run = { ms: number; labels: Int16Array[]; spans: NerSpan[][]; eval: NerSpan[][] };
async function run(file: string, provider: string, reading = { maxTokens: 4096 }): Promise<Run> {
  Object.assign((pm as unknown as { opts: object }).opts, reading);
  const session = await ort.InferenceSession.create(file, { executionProviders: [provider], graphOptimizationLevel: 'all' });
  let labels: Int16Array[] = [];
  let inRun = 0;
  (pm as unknown as { model: unknown }).model = async (x: { input_ids: { data: BigInt64Array; dims: number[] }; attention_mask: { data: BigInt64Array; dims: number[] } }) => {
    const t = performance.now();
    const r = await session.run({ input_ids: new ort.Tensor('int64', x.input_ids.data, x.input_ids.dims), attention_mask: new ort.Tensor('int64', x.attention_mask.data, x.attention_mask.dims) });
    inRun += performance.now() - t;
    const data = r.logits!.data as Float32Array;
    const C = r.logits!.dims[2]!;
    const top = new Int16Array(data.length / C);
    for (let t = 0; t < top.length; t++) {
      let best = 0;
      for (let c = 1; c < C; c++) if (data[t * C + c]! > data[t * C + best]!) best = c;
      top[t] = x.attention_mask.data[t] ? best : -1;
    }
    labels.push(top);
    return { logits: { type: 'float32', data } };
  };
  await pm.detect([docs[0]!.slice(0, 3000)]); // warm-up: shaders, kernels
  labels = [];
  inRun = 0;
  const t0 = performance.now();
  const spans = await pm.detect(docs);
  const ms = performance.now() - t0;
  const docLabels = labels;
  console.log(`  (${file.split('/').pop()}: ${Math.round(ms)} ms in all, ${Math.round(inRun)} ms waiting for the model, ${Math.round(ms - inRun)} ms in JavaScript)`);
  const ev = await pm.detect(examples.map((e) => e.text));
  await session.release();
  return { ms, labels: docLabels, spans, eval: ev };
}

const acted = (s: NerSpan[]) => s.filter((x) => !x.soft && x.score >= 0.3);
const key = (s: NerSpan) => `${s.start}:${s.end}:${s.label}`;
function recall(r: Run): string {
  const out: string[] = [];
  for (const [label, want] of Object.entries(LABELS)) {
    let gold = 0;
    let hit = 0;
    examples.forEach((e, i) => {
      for (const g of e.spans.filter((s) => s.label === label)) {
        gold++;
        if (r.eval[i]!.some((p) => !p.soft && want.includes(p.label) && overlaps(p, g))) hit++;
      }
    });
    if (gold) out.push(`${label} ${((100 * hit) / gold).toFixed(1)}`);
  }
  return out.join(', ');
}

console.log(`${docs.length} documents, ${total.toLocaleString('en')} characters; ${examples.length} labelled examples`);
const base = await run(ref, refEp);
console.log(`reference ${ref.split('/').pop()} on ${refEp}: ${Math.round(total / (base.ms / 1000)).toLocaleString('en')} characters a second; recall ${recall(base)}`);
for (const v of variants) {
  const r = await run(v, ep, { maxTokens });
  let same = 0;
  let n = 0;
  r.labels.forEach((b, i) => b.forEach((l, t) => l >= 0 && (n++, l === base.labels[i]![t] && same++)));
  const want = new Set(base.spans.flatMap((s, i) => acted(s).map((x) => `${i}:${key(x)}`)));
  const got = new Set(r.spans.flatMap((s, i) => acted(s).map((x) => `${i}:${key(x)}`)));
  const missing = [...want].filter((k) => !got.has(k)).length;
  const extra = [...got].filter((k) => !want.has(k)).length;
  console.log(`${v.split('/').pop()} on ${ep}, ${maxTokens} tokens a batch: ${Math.round(total / (r.ms / 1000)).toLocaleString('en')} characters a second`);
  console.log(`  token labels as the reference: ${((100 * same) / n).toFixed(3)}% of ${n.toLocaleString('en')}`);
  console.log(`  spans: ${want.size} in the reference, ${missing} missing, ${extra} extra`);
  console.log(`  recall ${recall(r)}`);
}
