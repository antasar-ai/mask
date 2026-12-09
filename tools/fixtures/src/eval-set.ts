// Labelled NER evaluation set: fixtures/eval/ner-de.jsonl and ner-en.jsonl.
// Usage: node tools/fixtures/src/eval-set.ts [--n 400] [--seed 7] [--out fixtures/eval]
// Each line: {"id","text","spans":[{"start","end","label"}],"tags":[...]}; offsets are UTF-16 code units into text.
// Person spans cover the name only: titles and honorifics (Dr., Frau, Mr) and the "@" of mentions are outside.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildCast, loadPools, type Person } from './cast.ts';
import { Rng } from './rng.ts';
import { actionItem, issueSummary, jiraComment, plainSentence, salutation, signature, statusSentence } from './templates.ts';
import { Ctx, type EvalLabel } from './text.ts';

export interface EvalSpan {
  start: number;
  end: number;
  label: EvalLabel;
}

export interface EvalExample {
  id: string;
  text: string;
  spans: EvalSpan[];
  tags: string[];
}

/** Surnames and first names that are also ordinary German or English words. */
const WORDLIKE = new Set(
  'koch weiss weiß bauer wolf fuchs klein lang braun schwarz winter sommer kaiser könig vogel hahn engel frank mark rose hase berg busch stein baum hecht strauß strauss mai may april rich young white black brown king bishop baker cook'
    .split(' '),
);

const NEGATIVE_DE = [
  'Die Kantine sucht einen neuen Koch.',
  'Der Bauer liefert die Milch für das Sommerfest.',
  'Das Logo bleibt schwarz auf weiß.',
  'Im Winter ist die Hotline länger besetzt.',
  'Der Fuchs ist das Maskottchen des Teams.',
  'Frank und frei: das Budget reicht nicht.',
  'Die Rose im Logo wird blau.',
  'Der König der Schnittstellen ist und bleibt der Batch-Export.',
  'Wir treffen uns im Mai wieder.',
  'Der Hase liegt im Pfeffer: die Testdaten fehlen.',
  'Bitte alle offenen Punkte bis Freitag in Jira pflegen.',
  'Die Migration läuft über das Wochenende.',
  'Das Ticket wurde ohne Kommentar geschlossen.',
  'Der Server in Frankfurt ist wieder erreichbar.',
];

const NEGATIVE_EN = [
  'The canteen is looking for a new cook.',
  'The logo stays black on white.',
  'In winter the hotline is open longer.',
  'To be frank, the budget is not enough.',
  'We meet again in May.',
  'The Bishop release train starts next week.',
  'Please update all open items in Jira by Friday.',
  'The migration runs over the weekend.',
  'The ticket was closed without a comment.',
  'The young team handled the cutover well.',
  'Mark the risk as accepted in the register.',
  'The server in Frankfurt is reachable again.',
];

type Gen = (c: Ctx) => { s: string; tag: string };

function flattenTable(c: Ctx, people: Person[]): string {
  const head = c.de ? 'Name | Rolle | Firma | Kürzel' : 'Name | Role | Company | Initials';
  const rows = people.map((p) => `${c.p(c.rng.chance(0.2) ? 'last-first' : 'full', p)} | ${c.rng.pick(['PL', 'TPL', 'PMO', 'Architekt'])} | ${c.orgOf(p, 'short')} | ${c.p('initials', p)}`);
  return [head, ...rows].join(c.rng.chance(0.5) ? '\n' : ' ');
}

function hardGens(wordlike: Person[], titled: Person[]): Gen[] {
  const pickWordlike = (c: Ctx): Person => (wordlike.length ? c.rng.pick(wordlike) : c.who());
  return [
    (c) => ({ s: c.l(`Rückmeldung von ${c.p('last')} steht noch aus.`, `Still no reply from ${c.p('last')}.`), tag: 'surname-alone' }),
    (c) => ({ s: c.l(`${c.p('last')} meldet sich morgen mit den Zahlen.`, `${c.p('last')} will send the figures tomorrow.`), tag: 'sentence-start' }),
    (c) => ({ s: c.l(`${c.p('full')} hat den Termin abgesagt.`, `${c.p('full')} cancelled the meeting.`), tag: 'sentence-start' }),
    (c) => ({ s: c.l(`kannst du das bitte mit ${c.p('lower')} klären?`, `can you sort this out with ${c.p('lower')}?`), tag: 'lowercase' }),
    (c) => {
      const p = c.who();
      return { s: c.l(`ok, ${c.pv(p, p.first.toLowerCase(), 'lower')} übernimmt das.`, `ok, ${c.pv(p, p.first.toLowerCase(), 'lower')} takes this one.`), tag: 'lowercase' };
    },
    (c) => ({ s: c.l(`ACHTUNG: ${c.p('upper')} IST AB MONTAG IM URLAUB.`, `NOTE: ${c.p('upper')} IS ON LEAVE FROM MONDAY.`), tag: 'uppercase' }),
    (c) => {
      const p = pickWordlike(c);
      return { s: c.l(`Laut ${c.p('last', p)} ist die Abnahme verschoben.`, `According to ${c.p('last', p)} acceptance is delayed.`), tag: 'name-is-word' };
    },
    (c) => {
      const p = pickWordlike(c);
      return { s: c.l(`${c.p('salutation', p)} hat zugestimmt, ${c.p('first', p)} schickt das Protokoll.`, `${c.p('salutation', p)} agreed, ${c.p('first', p)} will send the minutes.`), tag: 'name-is-word' };
    },
    (c) => {
      const p = titled.length ? c.rng.pick(titled) : c.who();
      const title = p.title ?? c.rng.pick(['Dr.', 'Prof.']);
      return { s: c.l(`Freigabe durch ${c.pv(p, `${title} ${p.first} ${p.last}`, 'title')} liegt vor.`, `Sign-off by ${c.pv(p, `${title} ${p.first} ${p.last}`, 'title')} received.`), tag: 'title' };
    },
    (c) => {
      const p = c.who();
      const t = c.rng.pick(['Dr.', 'Prof. Dr.']);
      return { s: c.l(`Sehr geehrte${p.gender === 'f' ? '' : 'r'} ${p.gender === 'f' ? 'Frau' : 'Herr'} ${c.pv(p, `${t} ${p.last}`, 'title')},`, `Dear ${c.pv(p, `${t} ${p.last}`, 'title')},`), tag: 'title' };
    },
    (c) => ({ s: `${c.l('Teilnehmer', 'Attendees')}: ${c.rng.sample(c.team, c.rng.int(3, 6)).map((p) => c.p(c.rng.pick(['full', 'full', 'last', 'initials'] as const), p)).join(', ')}`, tag: 'list' }),
    (c) => ({ s: flattenTable(c, c.rng.sample(c.team, c.rng.int(2, 4))), tag: 'table' }),
    (c) => ({ s: `${c.p('genitive')} ${c.l('Vorschlag wurde angenommen.', 'proposal was accepted.')}`, tag: 'genitive' }),
    (c) => ({ s: c.l(`${c.p('translit')} (${c.orgOf(c.who(), 'short')}) übernimmt den Cutover.`, `${c.p('translit')} (${c.orgOf(c.who(), 'short')}) owns the cutover.`), tag: 'transliteration' }),
    (c) => {
      const p = c.who();
      return { s: `${c.p('initials', p)}: ${plainSentence(c)}`, tag: 'initials' };
    },
    (c) => ({ s: c.l(`Überweisung an ${c.org('full')}, IBAN ${c.iban()}, Verwendungszweck ${c.ticket()}.`, `Transfer to ${c.org('full')}, IBAN ${c.iban()}, reference ${c.ticket()}.`), tag: 'iban' }),
    (c) => ({ s: c.l(`Lieferadresse:\n${c.org('full')}\n${c.address('lines')}`, `Delivery address:\n${c.org('full')}\n${c.address('lines')}`), tag: 'address' }),
  ];
}

const HONORIFIC = /^(?:(?:Herr|Frau|Mr|Ms|Mrs|Dr\.|Prof\.)\s+)+/;

function toExample(c: Ctx, s: string, id: string, tags: string[]): EvalExample | null {
  const { text, spans } = c.spans(s);
  const out: EvalSpan[] = [];
  for (const sp of spans) {
    if (sp.mark.type === 'person' && sp.mark.form === 'username') return null; // not a label in this set
    const label = sp.mark.label;
    if (!label) continue;
    let start = sp.start;
    const end = sp.end;
    if (label === 'person') {
      const m = HONORIFIC.exec(sp.mark.value);
      if (m) start += m[0].length;
      if (sp.mark.value.startsWith('@')) start += 1;
    }
    out.push({ start, end, label });
  }
  out.sort((a, b) => a.start - b.start);
  return { id, text, spans: out, tags };
}

export function buildEvalSet(lang: 'de' | 'en', n: number, seed: number): EvalExample[] {
  const pools = loadPools();
  const rng = new Rng(seed + (lang === 'de' ? 0 : 1000));
  const cast = buildCast(pools, rng.fork('cast'), Math.min(120, pools.surnames.length));
  const wordlike = cast.people.filter((p) => WORDLIKE.has(p.last.toLowerCase()) || WORDLIKE.has(p.first.toLowerCase()));
  const titled = cast.people.filter((p) => p.title);
  const hard = hardGens(wordlike, titled);
  const negatives = lang === 'de' ? NEGATIVE_DE : NEGATIVE_EN;
  const gens: { w: number; g: Gen }[] = [
    { w: 0.2, g: (c) => ({ s: c.rng.chance(0.5) ? plainSentence(c) : `${plainSentence(c)} ${plainSentence(c)}`, tag: 'no-pii' }) },
    { w: 0.1, g: (c) => ({ s: c.rng.chance(0.3) ? c.rng.pick(negatives) : `${c.rng.pick(negatives)} ${plainSentence(c)}`, tag: 'no-pii' }) },
    { w: 0.25, g: (c) => ({ s: statusSentence(c), tag: 'status' }) },
    { w: 0.05, g: (c) => ({ s: salutation(c, c.who()), tag: 'mail-salutation' }) },
    { w: 0.06, g: (c) => ({ s: signature(c, c.who(), c.rng.chance(0.6)), tag: 'mail-signature' }) },
    { w: 0.08, g: (c) => ({ s: c.rng.chance(0.8) ? jiraComment(c, c.who()) : issueSummary(c), tag: 'jira' }) },
    { w: 0.06, g: (c) => ({ s: actionItem(c, c.who()), tag: 'minutes' }) },
    { w: 0.2, g: (c) => c.rng.pick(hard)(c) },
  ];
  const out: EvalExample[] = [];
  const seen = new Set<string>();
  let tries = 0;
  while (out.length < n && tries < n * 50) {
    tries++;
    const c = new Ctx(cast, rng, lang);
    let r = rng.next();
    let gen = gens[gens.length - 1] as (typeof gens)[number];
    for (const g of gens) {
      if (r < g.w) {
        gen = g;
        break;
      }
      r -= g.w;
    }
    const { s, tag } = gen.g(c);
    const ex = toExample(c, s, `${lang}-${String(out.length + 1).padStart(4, '0')}`, [tag]);
    if (!ex || seen.has(ex.text)) continue;
    // Plain templates rarely contain planted values; label whatever they have, tag by content.
    if (tag === 'no-pii' && ex.spans.length > 0) ex.tags = ['status'];
    if (ex.spans.length === 0 && !ex.tags.includes('no-pii')) ex.tags.push('no-pii');
    seen.add(ex.text);
    out.push(ex);
  }
  return out;
}

function validate(ex: EvalExample): void {
  for (const sp of ex.spans) {
    if (sp.start < 0 || sp.end > ex.text.length || sp.start >= sp.end) throw new Error(`bad span in ${ex.id}`);
    const t = ex.text.slice(sp.start, sp.end);
    if (t !== t.trim()) throw new Error(`span with whitespace edge in ${ex.id}: "${t}"`);
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const n = Number(arg('n') ?? '400');
  const seed = Number(arg('seed') ?? '7');
  const outDir = resolve(arg('out') ?? 'fixtures/eval');
  mkdirSync(outDir, { recursive: true });
  for (const lang of ['de', 'en'] as const) {
    const set = buildEvalSet(lang, n, seed);
    set.forEach(validate);
    const file = join(outDir, `ner-${lang}.jsonl`);
    writeFileSync(file, set.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const none = set.filter((e) => e.spans.length === 0).length;
    const labels = new Map<string, number>();
    for (const e of set) for (const s of e.spans) labels.set(s.label, (labels.get(s.label) ?? 0) + 1);
    console.log(`${file}: ${set.length} examples, ${((none / set.length) * 100).toFixed(0)}% without personal data, spans ${[...labels].map(([l, k]) => `${l} ${k}`).join(', ')}`);
  }
}
