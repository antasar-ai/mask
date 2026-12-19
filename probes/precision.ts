// Over-masking: what does a job replace that is not a planted name or value?
// The benchmark measures missed names; this measures the other error, ordinary words, numbers and streets turned into
// stand-ins. Three views:
//   entries   rows of the review that are no planted name
//   text      every replacement in the copy as written (the preview runs the same rewrite), by group: a person, a
//             company word, a street, a phone, an ID or a secret that is no planted value of that file
//   noise     fixtures/traps/noise.txt and accounts.csv, full of enterprise words, numbers and mailboxes that must stay
//
//   node probes/precision.ts [--seed 1] [--scale 1] [--oracle | --no-model]

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, type FormatHandler, type JobFile, type LexiconFiles, type NerModel } from '@antasar/mask-core';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const corpus = join(ROOT, `fixtures-out/s${arg('seed', '1')}-x${arg('scale', '1')}`);
const truth = JSON.parse(readFileSync(join(corpus, 'ground-truth.json'), 'utf8'));
const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles));

// every word a planted value is made of counts as a true hit
const fold = (s: string) => s.toLowerCase().normalize('NFC');
const planted = new Set<string>();
const addWords = (s?: string) => s?.split(/[\s,.;:()/@_-]+/).forEach((w) => w.length > 1 && planted.add(fold(w)));
for (const p of truth.people ?? []) [p.first, p.last, p.username, p.email].forEach(addWords);
for (const o of truth.orgs ?? []) [o.name, ...(o.distinctive ?? [])].forEach(addWords);
for (const a of truth.addresses ?? []) [a.street].forEach(addWords);
for (const c of truth.codenames ?? []) addWords(c);
const initials = new Set<string>((truth.people ?? []).flatMap((p: { first: string; last: string }) => [p.first[0]! + p.last[0]!, p.first[0]! + p.last.slice(0, 2).toUpperCase()].map((s) => s.toUpperCase())));
const isPlanted = (w: string) => {
  const parts = w.split(/[\s,.;:()/@_-]+/).filter((p) => p.length > 1 && !lex.isLegalForm(p));
  if (/^[A-ZÄÖÜ]{2,3}$/.test(w)) return initials.has(w);
  return parts.length > 0 && parts.every((p) => planted.has(fold(p)) || planted.has(fold(p).replace(/s$/, '')));
};
// the values planted in each file, as written, and the strings that must survive there
const byFile = new Map<string, { values: string[]; keep: string[] }>((truth.files ?? []).map((f: { path: string; planted: { value: string }[]; keep: string[] }) => [f.path, { values: f.planted.map((p) => p.value), keep: f.keep ?? [] }]));

const files: string[] = [];
const walk = (d: string) => {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (n !== 'ground-truth.json') files.push(relative(corpus, p).split('\\').join('/'));
  }
};
walk(corpus);

const handlers: FormatHandler[] = [];
for (const m of ['docx', 'xlsx', 'pptx', 'eml', 'msg/msg']) handlers.push(...(Object.values(await import(join(ROOT, `packages/core/src/formats/${m}.ts`))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
handlers.push(...(Object.values(await import(join(ROOT, 'packages/pdf/src/index.ts'))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
const registry = new HandlerRegistry([...handlers, ...textFamilyHandlers, textFallbackHandler]);

let model: NerModel | undefined;
if (process.argv.includes('--oracle')) model = (await import(join(ROOT, 'tools/fixtures/src/oracle.ts'))).oracle(truth);
else if (!process.argv.includes('--no-model')) {
  const { PiiModel } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/' });
}
const jobFile = (dir: string, path: string): JobFile => ({ path, size: statSync(join(dir, path)).size, read: async () => new Uint8Array(readFileSync(join(dir, path))) });

const job = new MaskJob(lex, registry, { seed: 'precision', customWords: truth.codenames ?? [] });
for (const f of files) await job.scanFile(jobFile(corpus, f));
await job.classify(model);

// ---- entries -----------------------------------------------------------------------------------------------------
const entries = job.entries(100000);
const wrong = entries.filter((e) => e.decision !== 'keep' && !isPlanted(e.text));
console.log(`entries ${entries.length}, replaced but not planted ${wrong.length} (${wrong.reduce((n, e) => n + e.mentions, 0)} mentions)`);
for (const e of wrong.sort((a, b) => b.mentions - a.mentions).slice(0, 30)) console.log(`  ${String(e.mentions).padStart(4)}  ${e.kind.padEnd(5)} ${e.text}`);

// ---- text ----------------------------------------------------------------------------------------------------------
/** Ranges of the text where one of the strings stands. */
const where = (text: string, strings: string[]) => strings.flatMap((s) => {
  const out: [number, number][] = [];
  for (let i = s ? text.indexOf(s) : -1; i >= 0; i = text.indexOf(s, i + 1)) out.push([i, i + s.length]);
  return out;
});
const hit = (ranges: [number, number][], a: number, b: number) => ranges.some(([s, e]) => s < b && a < e);
let edits = 0;
let lost = 0;
const fps = new Map<string, Map<string, number>>();
for (const f of files) {
  if (job.files.get(f)?.status === 'skipped') continue;
  const { segments } = await job.preview(jobFile(corpus, f), Infinity);
  const { values = [], keep = [] } = byFile.get(f) ?? {};
  for (const seg of segments) {
    // a mail program's message ids are replaced by design, whatever they hold
    if (!seg.edits.length || /^(?:message-id|in-reply-to|references)$/i.test(seg.field ?? '')) continue;
    const real = where(seg.text, values);
    const kept = where(seg.text, keep);
    for (const e of seg.edits) {
      edits++;
      const orig = seg.text.slice(e.start, e.end);
      if (hit(kept, e.start, e.end)) lost++;
      else if (hit(real, e.start, e.end) || isPlanted(orig)) continue;
      const g = fps.get(e.group ?? '?') ?? new Map<string, number>();
      g.set(orig, (g.get(orig) ?? 0) + 1);
      fps.set(e.group ?? '?', g);
    }
  }
}
const fpCount = [...fps.values()].reduce((n, g) => n + [...g.values()].reduce((a, b) => a + b, 0), 0);
console.log(`\ntext: ${edits} replacements, ${fpCount} of no planted value (${((100 * fpCount) / Math.max(1, edits)).toFixed(2)}%), ${lost} in a string that must stay`);
for (const [group, g] of [...fps].sort((a, b) => b[1].size - a[1].size)) {
  const top = [...g].sort((a, b) => b[1] - a[1]);
  console.log(`  ${group.padEnd(8)} ${String(top.reduce((n, [, c]) => n + c, 0)).padStart(5)}  ${top.slice(0, 12).map(([w, c]) => `${JSON.stringify(w)}${c > 1 ? ` ×${c}` : ''}`).join(', ')}`);
}

// ---- noise ---------------------------------------------------------------------------------------------------------
// what must stay in the trap files, whatever the model says about the companies and the person around it
// (a cell under a password header goes whatever it says)
const NOISE = /\b(?:Die Post|post it|Systemhaus prüft|Medizintechnik|Firewall 2|Kopfzeile 1|Arbeitsplatz 4|Passwort: KeePass|OAuth2|Spin: 2026|offen|unbekannt|1734608400000|0000012345|Nordic Solutions(?: GmbH)?)\b/g;
const traps = join(ROOT, 'fixtures/traps');
const noise = new MaskJob(lex, registry, { seed: 'precision', neverMask: ['Nordic Solutions GmbH'] });
const trapFiles = ['noise.txt', 'accounts.csv'].map((p) => jobFile(traps, p));
for (const f of trapFiles) await noise.scanFile(f);
await noise.classify(model);
let noisy = 0;
console.log('\nnoise:');
for (const f of trapFiles) {
  const r = noise.files.get(f.path);
  if (r?.status === 'skipped') console.log(`  ${f.path}: ${r.reason} ${r.detail ?? ''}`);
  for (const seg of (await noise.preview(f, Infinity)).segments) {
    const must = [...seg.text.matchAll(NOISE)].map((m) => [m.index, m.index + m[0].length] as [number, number]);
    for (const e of seg.edits) {
      const bad = hit(must, e.start, e.end);
      noisy += bad ? 1 : 0;
      console.log(`  ${bad ? '✗' : ' '} ${f.path}: ${JSON.stringify(seg.text.slice(e.start, e.end))} → ${JSON.stringify(e.text)}`);
    }
  }
}
console.log(`  ${noisy} replacements of words that must stay`);
