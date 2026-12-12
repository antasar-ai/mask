// Over-masking on purpose: fixtures/traps holds a status report, a mail and a ticket export full of words that are
// also names (Kunde, Rolle, Koch, Best, Young, Will, Grant) next to the people and companies that must go. This runs
// the real model on them and prints each file as written, so a change in who decides shows up word by word.
// packages/core/src/model-decides.test.ts holds the same files with a fake model that answers as this one did.
//
//   node probes/traps.ts [--no-model]

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { emlHandler, fromUtf8, HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, type LexiconFiles, type NerModel } from '@antasar/mask-core';

const ROOT = join(import.meta.dirname, '..');
const dir = join(ROOT, 'fixtures/traps');
const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles));

let model: NerModel | undefined;
if (!process.argv.includes('--no-model')) {
  const { PiiModel } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/' });
}
const files = readdirSync(dir)
  .sort()
  .map((path) => {
    const bytes = new Uint8Array(readFileSync(join(dir, path)));
    return { path, size: bytes.length, read: async () => bytes };
  });
const job = new MaskJob(lex, new HandlerRegistry([emlHandler, ...textFamilyHandlers, textFallbackHandler]), { seed: 'traps', markStandIns: false, detection: model ? 'thorough' : 'basic' });
for (const f of files) await job.scanFile(f);
await job.classify(model);
console.log(`questions (masked unless answered): ${job.questions().map((q) => q.text).join(', ') || '-'}`);
job.skipQuestions();

let words = 0;
let changed = 0;
for (const f of files) {
  const r = await job.writeFile(f);
  const before = fromUtf8(await f.read());
  const after = r ? fromUtf8(r.bytes) : '';
  console.log(`\n===== ${f.path}${r ? '' : ` skipped: ${job.files.get(f.path)?.detail}`}\n${after}`);
  // words changed, line by line: a stand-in may be longer or shorter than the name
  const a = before.split('\n');
  const b = after.split('\n');
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!.split(/\s+/).filter(Boolean);
    const y = new Set((b[i] ?? '').split(/\s+/).filter(Boolean));
    words += x.length;
    changed += x.filter((w) => !y.has(w)).length;
  }
}
console.log(`\nentries:`);
for (const e of job.entries(1000)) console.log(`  ${e.decision.padEnd(5)} ${e.kind.padEnd(5)} ${e.text} → ${e.substitute} (${e.mentions})`);
console.log(`\n${changed} of ${words} words changed`);
