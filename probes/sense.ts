// Names in running text: short German and English documents where {{marked}} values must go and nothing else may change.
// The folder benchmark plants every person in a column, header or email too; here a lone surname has only its sentence.
//
//   node probes/sense.ts [--no-model] [--folder] [--show] [--dir other/texts]
//
// leak: a marked value the masker leaves; over-masked: a replacement outside every marked value (Monatsabo → Adams).

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, utf8, type NerModel } from '@antasar/mask-core';

const ROOT = join(import.meta.dirname, '..');
const at = process.argv.indexOf('--dir');
const DIR = at > 0 ? process.argv[at + 1]! : join(import.meta.dirname, 'sense');
const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')]))));
let model: NerModel | undefined;
if (!process.argv.includes('--no-model')) {
  const { PiiModel, PrivacyFilter } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = process.argv.includes('--pf')
    ? await PrivacyFilter.load({ localModelPath: join(ROOT, 'models') + '/', device: 'cpu', dtype: 'q4' })
    : await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/' });
}

// what kind of value a marked span is, for the per-kind count
const ORGS = new Set(['Ferrolux', 'Kartovia', 'Brennecke', 'Söhne', 'Lüdenhausen']);
const FIRSTS = new Set('Thorsten Aylin Henrike Marlene Jörn Bogdan Yusuf Wiebke Priya Callum Zdravka Ruprecht Linh Mai Rosa'.split(' '));
const WORDLIKE = new Set('Koch Winter Kaiser Vogel Lang Sommer Jung Fuchs Stein Mai Engel Rosa'.split(' '));
const kind = (t: string) =>
  t.includes('@') ? 'email'
  : /^[+0-9]|^DE\d| \d{3} /.test(t) && !/[a-zäöüß]{3}/.test(t) ? 'number'
  : /\d/.test(t) ? 'street'
  : ORGS.has(t) ? 'org'
  : WORDLIKE.has(t) ? 'wordlike name'
  : FIRSTS.has(t) ? 'first name'
  : lex.isSurname(t) ? 'listed surname' : 'unlisted surname';

interface Span { start: number; end: number; text: string; kind: string }
const docs = readdirSync(DIR).filter((f) => f.endsWith('.txt')).sort().map((f) => {
  const raw = readFileSync(join(DIR, f), 'utf8');
  const spans: Span[] = [];
  let text = '';
  let last = 0;
  // {{Quaschning}}, or with its kind: {{person:Goethe}}, {{org:Ferrolux}}
  for (const m of raw.matchAll(/\{\{(?:(person|org|other):)?([^}]*)\}\}/g)) {
    text += raw.slice(last, m.index);
    const t = m[2]!;
    spans.push({ start: text.length, end: text.length + t.length, text: t, kind: m[1] === 'person' ? 'person (tagged)' : m[1] === 'org' ? 'org' : m[1] ? 'other' : kind(t) });
    text += t;
    last = m.index + m[0].length;
  }
  return { path: f, text: text + raw.slice(last), spans };
});

const leaks = new Map<string, { n: number; of: number; vals: Set<string> }>();
const over = new Map<string, number>();
// one document per job is the hard case (one pasted text); --folder gives the job every document at once
for (const group of process.argv.includes('--folder') ? [docs] : docs.map((d) => [d])) {
  const job = new MaskJob(lex, new HandlerRegistry([...textFamilyHandlers, textFallbackHandler]), { detection: model ? 'thorough' : 'basic', markStandIns: false });
  for (const d of group) {
    const b = utf8(d.text);
    await job.scanFile({ path: d.path, size: b.length, read: async () => b });
  }
  await job.classify(model);
  job.skipQuestions();
  const m = job.getMasker();
  for (const d of group) {
    const edits = m.edits(d.text);
    for (const s of d.spans) {
      const l = leaks.get(s.kind) ?? { n: 0, of: 0, vals: new Set<string>() };
      leaks.set(s.kind, l);
      l.of++;
      const whole = /name|surname|org|person/.test(s.kind);
      if (!edits.some((e) => (whole ? e.start <= s.start && e.end >= s.end : e.start < s.end && s.start < e.end))) {
        l.n++;
        l.vals.add(s.text);
      }
    }
    for (const e of edits) {
      if (d.spans.some((s) => e.start < s.end && s.start < e.end)) continue;
      const w = `${d.text.slice(e.start, e.end)} → ${e.text}`;
      over.set(w, (over.get(w) ?? 0) + 1);
    }
  }
}

const sum = (f: (x: { n: number; of: number }) => number) => [...leaks.values()].reduce((a, x) => a + f(x), 0);
console.log(`${model ? 'model' : 'no model'}${process.argv.includes('--folder') ? ', one folder' : ', one job per text'}: leaks ${sum((x) => x.n)}/${sum((x) => x.of)}, over-masked ${over.size} words`);
for (const [k, l] of [...leaks].sort()) console.log(`  ${k.padEnd(18)} ${l.n}/${l.of}${l.n && process.argv.includes('--show') ? `  ${[...l.vals].join(', ')}` : ''}`);
if (over.size && process.argv.includes('--show')) console.log(`  over-masked: ${[...over].map(([w, n]) => (n > 1 ? `${w} ×${n}` : w)).join('; ')}`);
