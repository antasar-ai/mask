// After the scan: the model scores candidates in their contexts, then every open word gets a decision.

import { inList, isParticle, parsePersonName } from './names.ts';
import type { Candidate, Scanner } from './scan.ts';
import { anyOf, STREET_WORDS } from './words.ts';
import type { Context, NameToken, Register, Source } from '../register.ts';
import { nameKey } from '../text/normalize.ts';

/** email is read by the model evaluation only: addresses have a fixed shape, the patterns find them. */
export type NerLabel = 'person' | 'org' | 'address' | 'email' | 'phone' | 'date' | 'account' | 'secret';

export interface NerSpan {
  start: number;
  end: number;
  label: NerLabel;
  score: number;
  /** Off the decoded path: the model saw some chance of an entity here, below its own cut. */
  soft?: boolean;
}

/** A token classifier that runs on this machine. The app wraps a multilingual PII model; tests use fakes. */
export interface NerModel {
  readonly id: string;
  /** onProgress: how far this call is, done of total in any unit (the app's model counts tokens). */
  detect(texts: string[], onProgress?: (done: number, total: number) => void): Promise<NerSpan[][]>;
}

export interface DecideOptions {
  detection: 'thorough' | 'basic';
  /** Mask when the model is at least this sure (0..1). */
  threshold: number;
  /** Below this the model says "not a name". Between low and threshold: ask (if frequent) or mask. */
  low: number;
  minMentions: number;
  maxQuestions: number;
}


const CONTEXTS_PER_CANDIDATE = 6;

/** Texts per model call: the model tokenizes and allocates scores for all texts of a call at once. */
const DETECT_CHUNK = 2000;
const DETECT_CHARS = 200_000;

/** Progress of the model step in characters read: done and total over all calls of one job. */
export type Progress = (done: number, total: number) => void;

/** Reports a part of the work as characters: `before` are done, `size` are in this part, `total` in all. */
const part = (onProgress: Progress | undefined, before: number, size: number, total: number) =>
  onProgress && ((d: number, t: number) => onProgress(Math.round(before + (t ? (size * d) / t : size)), total));

async function detectInChunks(model: NerModel, texts: string[], onProgress?: Progress): Promise<NerSpan[][]> {
  const out: NerSpan[][] = [];
  const total = texts.reduce((n, t) => n + t.length, 0);
  for (let at = 0, before = 0; at < texts.length; ) {
    // at most DETECT_CHUNK texts and DETECT_CHARS characters per call: the decoder keeps a few numbers per character
    let end = at + 1;
    let chars = texts[at]!.length;
    for (; end < texts.length && end - at < DETECT_CHUNK && chars + texts[end]!.length <= DETECT_CHARS; end++) chars += texts[end]!.length;
    const res = await model.detect(texts.slice(at, end), part(onProgress, before, chars, total));
    for (let i = at; i < end; i++) out.push(res[i - at] ?? []);
    before += chars;
    at = end;
  }
  return out;
}

/** At most this much text goes to the model as one document. */
const DOC_CHARS = 100_000;

/**
 * The model's full read, fed one piece of running text at a time in input order, so it can read while the scan
 * goes on. The model reads each file as one text and the spans go back to the pieces they fall in: a name is easier
 * to see with the page around it ("- Okonkwo hat die Matrix abgestimmt" alone reads as nothing, in the report as a
 * person). A piece seen before (a status, a repeated cell, a quoted mail) is read once and gets the spans of its
 * first time. Documents go to the model in calls of at most DETECT_CHUNK texts and DETECT_CHARS characters, cut in
 * order, and a call starts once every document in it is complete: the calls, and so the spans, are the same as
 * reading everything at the end.
 */
export class FullTextRead {
  readonly model: NerModel;
  private n = 0;
  private readonly len: number[] = [];
  private readonly first = new Map<string, number>();
  private readonly same: [number, number][] = [];
  /** text is dropped once the document has gone to the model; size stays. */
  private readonly docs: { text: string; size: number; at: number[]; piece: number[]; path: string }[] = [];
  private readonly found: NerSpan[][] = [];
  /** The first document not yet sent. */
  private sent = 0;
  private calls: Promise<void> = Promise.resolve();
  private done = 0;
  private total = 0;
  private report?: Progress;

  constructor(model: NerModel) {
    this.model = model;
  }

  add(text: string, path: string) {
    const i = this.n++;
    this.len.push(text.length);
    const seen = this.first.get(text);
    if (seen !== undefined) return void this.same.push([i, seen]);
    this.first.set(text, i);
    let doc = this.docs[this.docs.length - 1];
    if (!doc || doc.path !== path || doc.size + text.length > DOC_CHARS) {
      this.docs.push((doc = { text: '', size: 0, at: [], piece: [], path }));
      // every document before this one is complete
      this.send(this.docs.length - 1);
    }
    if (doc.text) doc.text += '\n\n';
    doc.at.push(doc.text.length);
    doc.piece.push(i);
    doc.text += text;
    doc.size = doc.text.length;
  }

  /** Sends the calls that are complete among the first `ready` documents (all of them at the end). */
  private send(ready: number, end = false) {
    while (this.sent < ready) {
      const at = this.sent;
      let to = at + 1;
      let chars = this.docs[at]!.size;
      for (; to < ready && to - at < DETECT_CHUNK && chars + this.docs[to]!.size <= DETECT_CHARS; to++) chars += this.docs[to]!.size;
      // the next document may still fit once it is complete
      if (!end && to === ready && to - at < DETECT_CHUNK) return;
      const texts = this.docs.slice(at, to).map((d) => d.text);
      for (let k = at; k < to; k++) this.docs[k]!.text = '';
      this.sent = to;
      // progress in characters: the calls before this one, then this one evenly as the model reports it
      const before = this.total;
      this.total += chars;
      // one call at a time, in order, as the model was always called
      this.calls = this.calls.then(async () => {
        const res = await this.model.detect(texts, (d, t) => this.report?.(Math.round(before + (t ? (chars * d) / t : chars)), this.total));
        for (let k = at; k < to; k++) this.found[k] = res[k - at] ?? [];
        this.done = before + chars;
      });
      // a failed call is reported by finish(), not as an unhandled rejection while the scan goes on
      this.calls.catch(() => {});
    }
  }

  /** The spans of every piece, in the order they were added, once the model has read them all. */
  async finish(onProgress?: Progress): Promise<NerSpan[][]> {
    // the old text of a document is gone, so no more pieces can join one already sent
    this.send(this.docs.length, true);
    this.report = onProgress;
    // read while the scan went on: that part is done already
    if (this.done) onProgress?.(this.done, this.total);
    await this.calls;
    const out: NerSpan[][] = this.len.map(() => []);
    this.docs.forEach((d, k) => {
      for (const s of this.found[k] ?? []) {
        // the last piece that starts at or before the span (binary search); a span across two pieces is dropped
        let lo = 0;
        let hi = d.at.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (d.at[mid]! <= s.start) lo = mid;
          else hi = mid - 1;
        }
        const i = d.piece[lo]!;
        if (s.end > d.at[lo]! + this.len[i]!) continue;
        out[i]!.push({ ...s, start: s.start - d.at[lo]!, end: s.end - d.at[lo]! });
      }
    });
    for (const [i, k] of this.same) out[i] = out[k]!;
    return out;
  }
}

async function detectInFiles(model: NerModel, pieces: { text: string; path: string }[], onProgress?: Progress): Promise<NerSpan[][]> {
  const read = new FullTextRead(model);
  for (const p of pieces) read.add(p.text, p.path);
  return read.finish(onProgress);
}

/**
 * Rules on running text: a known first name before a capitalised word, "Last, First", a greeting, a sign-off.
 * They only propose; the model, trained for this, decides. Mail headers, person columns, authors, addresses,
 * mentions and a title before the name (Herr, Frau, Dr.) prove one.
 */
const PROPOSING = new Set<Source>(['name-shape', 'salutation', 'signature']);
const proposedOnly = (t: NameToken) => [...t.sources].every((s) => PROPOSING.has(s));

/** Candidates that structure rules did not already prove. */
function open(scanner: Scanner): Candidate[] {
  const reg = scanner.reg;
  return [...scanner.candidates.values()].filter((c) => {
    const t = reg.first.get(c.key) ?? reg.last.get(c.key);
    if (t && t.confidence >= 0.8 && !proposedOnly(t)) return false;
    if (reg.orgs.has(c.key)) return false;
    return !reg.kept.has(c.key);
  });
}

/**
 * The model reads each open candidate in a few of its contexts. Also after a full read: a short context is a
 * second look that finds names the long text hid (GermEval: 20 of 895 more); three contexts are then enough.
 */
export async function classifyCandidates(scanner: Scanner, model: NerModel, onProgress?: Progress, contexts = CONTEXTS_PER_CANDIDATE, threshold = 0.3): Promise<void> {
  // a context shared by two candidates, or repeated in many cells, is read once
  const index = new Map<string, number>();
  const where: Context[] = [];
  const owners: { cand: Candidate; at: number; len: number; i: number }[] = [];
  for (const c of open(scanner)) {
    for (const ctx of c.contexts.slice(0, contexts)) {
      if (!index.has(ctx.text)) (index.set(ctx.text, index.size), where.push(ctx));
      owners.push({ cand: c, at: ctx.at, len: c.text.length, i: index.get(ctx.text)! });
    }
  }
  if (!owners.length) return;
  const texts = [...index.keys()];
  const results = await detectInChunks(model, texts, onProgress);
  // a company the model is sure of, anywhere in a text it read for a candidate ("owned by Northwind", which the
  // long text hid)
  texts.forEach((text, i) => {
    for (const s of results[i] ?? []) {
      if (s.label !== 'org' || s.soft || s.score < threshold) continue;
      const [a, b] = wholeWords(text, s.start, s.end);
      const surface = text.slice(a, b).trim();
      if (surface && !scanner.lex.isNeverMask(surface)) addModelOrg(scanner, surface, { ...where[i]!, at: a }, s.score);
    }
  });
  for (const { cand, at, len, i } of owners) {
    let best = 0;
    let label: string | undefined;
    for (const s of results[i] ?? []) {
      if (s.end <= at || s.start >= at + len) continue;
      if (s.label === 'org') scanner.modelOrg.set(cand.key, Math.max(scanner.modelOrg.get(cand.key) ?? 0, s.score));
      if (s.label !== 'person' && s.label !== 'address') continue;
      if (s.score > best) {
        best = s.score;
        label = s.label;
      }
      // the span may cover the whole name: "Rolf Zimmermann", "von der Heide"
      if (s.label === 'person' && !s.soft && s.score >= 0.5) {
        const [a, b] = wholeWords(texts[i]!, s.start, s.end);
        if (inList(texts[i]!, a, b)) continue;
        const trimmed = trimPersonSpan(texts[i]!.slice(a, b), scanner.lex);
        const p = trimmed ? modelName(trimmed, scanner) : undefined;
        if (p && p.first && p.last) scanner.reg.addName(p.first, p.last, 'model', s.score);
      }
    }
    if (cand.modelScore === undefined || best > cand.modelScore) {
      cand.modelScore = best;
      cand.modelLabel = label;
    }
  }
}

/** A name the model found. "Anna Müllers Bericht": a genitive s on a known surname is no other person (Peters stays). */
function modelName(surface: string, scanner: Scanner) {
  const p = parsePersonName(surface, scanner.lex);
  const known = (w: string) => scanner.lex.isSurname(w) || scanner.reg.last.has(nameKey(w));
  if (p?.last && /[^s]s$/.test(p.last) && !known(p.last) && known(p.last.slice(0, -1))) p.last = p.last.slice(0, -1);
  return p;
}

// a degree the model reads as part of a name: Dipl.-Ing. Weber
const DEGREE = /^(?:dipl|ing)\.?$/i;
/** A ticket key: PLM-748, ABC2-17, AB#1234, #4711. */
const TICKET_KEY = /^(?:[A-Z][A-Z0-9]{1,9}-\d{1,7}|(?:AB)?#\d{1,7})$/;
// signature labels the model reads as part of a name: "Max Müller Tel. +49 …"
const LABEL = /^(tel|telefon|fon|fax|mobil|mob|handy|phone|mobile|cell|web|www|e-?mail|mail|str|nr|abt|raum|zi|geb)\.?$/i;
const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{M}]/u.test(c);

/**
 * The model's person spans can run into the next words ("Herrn Quaschning ist verschoben").
 * Keeps the run of name-like words: capitalised, a known name or not an ordinary word, plus particles.
 */
export function trimPersonSpan(surface: string, lex: Scanner['lex'], sure = false): string | undefined {
  const words = surface.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const raw of words) {
    const word = raw.replace(/^[("„“'‚]+|[)"“”',;:!?]+$/g, '');
    // Papadakis's team: the possessive ends the name
    const w = word.replace(/['’]s$/, '');
    if (!w) break;
    // "Herrn Quaschning", "mit Mai Linh": a title or a protected word (a month) before the name is no part of it
    if (!out.length && (lex.isHonorific(w) || DEGREE.test(w) || lex.isNeverMask(w))) continue;
    if (LABEL.test(w) || lex.isNeverMask(w) || (lex.isCity(w) && !lex.isLexiconName(w))) break;
    const particle = out.length > 0 && isParticle(w);
    const shortCaps = w.length <= 4 && w === w.toUpperCase() && !lex.isLexiconName(w); // TPL, PMO, KM
    // "Will Turner": a sure span keeps a capitalised word after a name, ordinary or not (Turner, Young, Koch)
    const after = sure && out.length > 0 && /^\p{Lu}\p{Ll}/u.test(w) && !lex.isHonorific(w);
    // "mit lisandro rahimi klären": a chat in lowercase; the model must be sure and the word no ordinary word
    const nameLike = after || (/^\p{Lu}/u.test(w) ? !shortCaps && lex.isLexiconName(w.replace(/s$/, '')) : sure && lex.isLexiconName(w)) || ((/^\p{Lu}/u.test(w) || sure) && !shortCaps && !lex.isOrdinary(w));
    if (!particle && !nameLike) break;
    out.push(w.replace(/\.$/, ''));
    if (w !== word || (raw !== w && /[,;:!?)]$/.test(raw))) break;
  }
  while (out.length && isParticle(out[out.length - 1]!)) out.pop();
  return out.length && out.length <= 4 ? out.join(' ') : undefined;
}

/** The model reads the running text the scan kept (up to its budget) once, for names in places no rule covers. */
export async function classifyFullText(scanner: Scanner, model: NerModel, threshold: number, onProgress?: Progress, started?: FullTextRead): Promise<void> {
  const texts = scanner.texts.map((t) => t.text);
  if (!texts.length) return;
  // started: the read that has had every kept text since the scan began (MaskJob.readWhileScanning)
  const results = started ? await started.finish(onProgress) : await detectInFiles(model, scanner.texts, onProgress);
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!;
    for (const s of results[i] ?? []) {
      // the model's tokens can end inside a word (Hü|bner, Käsbo|hrer): widen to whole words, hyphens included
      const [a, b] = wholeWords(text, s.start, s.end);
      if (s.label === 'person' || s.label === 'org') {
        // how sure the model is of each word as a person or company, for the names rules proposed
        const support = s.label === 'person' ? scanner.modelPerson : scanner.modelOrg;
        for (const w of text.slice(a, b).split(/[\s,;:()"„“]+/)) if (w) support.set(nameKey(w), Math.max(support.get(nameKey(w)) ?? 0, s.score));
      }
      let surface = text.slice(a, b).trim();
      if (!surface || scanner.lex.isNeverMask(surface)) continue;
      if (s.label === 'person') surface = trimPersonSpan(surface, scanner.lex, !s.soft && s.score >= 0.9) ?? '';
      if (!surface) continue;
      if (s.label === 'person') {
        if (s.soft && s.score < threshold) continue;
        const p = modelName(surface, scanner);
        if (!p) continue;
        for (const part of [p.first, p.last]) {
          if (!part) continue;
          const c = scanner.candidates.get(nameKey(part));
          if (c && (c.modelScore === undefined || s.score > c.modelScore)) {
            c.modelScore = s.score;
            c.modelLabel = 'person';
          }
        }
        if (!s.soft && s.score >= threshold && !inList(text, a, b)) scanner.reg.addName(p.first, p.last, 'model', s.score, { text, at: a, path: scanner.texts[i]!.path, kind: scanner.texts[i]!.kind });
      } else if (!s.soft && s.score >= threshold && s.label === 'org') {
        addModelOrg(scanner, surface, { text, at: a, path: scanner.texts[i]!.path, kind: scanner.texts[i]!.kind }, s.score);
      } else if (!s.soft && s.score >= threshold && s.label === 'address') {
        // "Prinz-Albert-Ring 37, 99631 Weißensee": the street name gets a stand-in, the number stays
        const m = /^(\p{Lu}[\p{L}\p{M}.\- ]*?)\s+(\d{1,4}\s?[a-zA-Z]?)(?![\p{L}\p{N}])/u.exec(surface);
        // a street needs its shape: a street word at the end or a postcode after the number ("KW 47" is a week)
        const street = m && (STREET_END.test(m[1]!) || /^,?\s*(?:[A-Z]-)?\d{4,5}\s+\p{Lu}/u.test(surface.slice(m[0].length)));
        if (m && street && !scanner.lex.isCity(m[1]!)) scanner.reg.addLiteral('address', `${m[1]} ${m[2]}`, scanner.texts[i]!.path, m[1]!);
      } else if (!s.soft && s.score >= threshold && (s.label === 'phone' || s.label === 'account' || s.label === 'secret')) {
        // a Jira or DevOps key (PLM-748, AB#1234) names a ticket, not an account: the project needs it to stay
        if (TICKET_KEY.test(surface)) continue;
        scanner.reg.addLiteral(s.label === 'phone' ? 'phone' : s.label === 'secret' ? 'secret' : 'id', surface, scanner.texts[i]!.path);
      } else if (!s.soft && s.score >= threshold && s.label === 'date') {
        // a birth date ("geb. 12.03.1985") names its year at least 14 years back; a project date stays
        const year = /(?<!\d)(19\d\d|20\d\d)(?!\d)/.exec(surface);
        if (year && Number(year[1]) <= new Date().getFullYear() - 14) scanner.reg.addLiteral('date', surface, scanner.texts[i]!.path);
      }
    }
  }
}

const STREET_END = new RegExp(`${anyOf([...STREET_WORDS, 'street', 'road', 'avenue', 'lane', 'drive', 'way'])}$`, 'i');

/**
 * A company the model names. Its distinctive words get a stand-in; ordinary words (Logistik, Rechenzentrum),
 * cities, products on the never-mask list, short acronyms (SAP, EU, IBM) and words with a digit (GPT-4o, S4HANA:
 * versions and products) stay: they carry the project's meaning.
 */
function addModelOrg(scanner: Scanner, surface: string, ctx: Context, score: number): void {
  const lex = scanner.lex;
  // Quasar\Finance, Europe/Berlin: an area path or a time zone, not a company (a company the text names
  // elsewhere is still replaced inside it)
  if (/\S[\\/]\S/.test(surface)) return;
  const words = surface.split(/\s+/).map((w) => w.replace(/^[("„“'‚]+|[)"“”',;:!?]+$/g, '')).filter(Boolean);
  const legal = words.length > 1 && lex.isLegalForm(words[words.length - 1]!) ? words.pop() : undefined;
  // a company the model is sure of keeps a word that only reads as two ordinary ones (Northwind)
  const ordinary = (w: string) => (score >= 0.9 ? lex.isCommonWord(w) : lex.isOrdinary(w));
  const distinctive = words.filter((w) => /^\p{Lu}\p{L}/u.test(w) && !w.endsWith('.') && !ordinary(w) && !lex.isNeverMask(w) && !lex.isCity(w) && !lex.isLegalForm(w) && !(w.length <= 4 && w === w.toUpperCase()) && !/\p{N}/u.test(w));
  // "Middendorf-Hüls's team": a person the text names, not a company
  const known = (w: string) => w.split('-').every((p) => scanner.reg.last.has(nameKey(p)) || scanner.reg.first.has(nameKey(p)));
  if (!legal && distinctive.every((w) => known(w) || known(w.replace(/(?:['’]s?|s)$/u, '')))) return;
  if (distinctive.length) scanner.reg.addOrg(surface, distinctive, legal, 'model', score, ctx);
}

/** Turns candidates into register entries and picks the few questions worth asking. */
export function decide(scanner: Scanner, opts: DecideOptions): void {
  const reg = scanner.reg;
  const lex = scanner.lex;
  if (opts.detection === 'thorough') confirmProposals(scanner, opts.low);
  for (const c of open(scanner)) {
    const role = lex.firstGender(c.text) && !lex.isSurname(c.text) ? 'first' : 'last';
    const frequent = c.mentions >= opts.minMentions;
    if (opts.detection === 'basic') {
      // without the model only known names count, and only when they are not also ordinary words
      if (c.lexicon && !lex.isWord(c.text)) add(reg, c, role, 0.6, 'mask');
      continue;
    }
    const score = c.modelScore ?? 0;
    if (c.modelLabel === 'address' && score >= opts.threshold) continue; // streets are handled as addresses
    // a common word used as a column header (Rolle, Attendees) or only ever standing alone is a word, not a name
    const header = c.contexts.some((x) => x.kind === 'header-cell') || c.contexts.every((x) => x.text.trim() === c.text);
    if (c.contexts.length > 0 && header && lex.isCommonWord(c.text) && score < opts.threshold) continue;
    // the model decides; a word no name list knows and that reads as a noun everywhere is no name ("das Monatsabo")
    if (!c.lexicon && readsAsNoun(c)) continue;
    if (score >= opts.threshold) add(reg, c, role, score, 'mask');
    // below the threshold, some sign from the model makes a question; without one, no name, on a list or not
    else if (score >= opts.low) add(reg, c, role, score, frequent ? 'ask' : 'mask');
  }
  // the most frequent uncertain words become questions; the rest follow the default (mask)
  const asks = [...reg.first.values(), ...reg.last.values(), ...reg.orgs.values()]
    .filter((e) => e.decision === 'ask' && !e.answered)
    .sort((a, b) => b.mentions - a.mentions);
  asks.slice(opts.maxQuestions).forEach((e) => (e.decision = 'mask'));
}

/**
 * After the model read: a name only rules on running text proposed stays if the model saw a person in that word
 * somewhere ("Best,\nMark" is a sign-off, not Mark Best). A company found by its legal form keeps the words the
 * model saw as the company, once it saw any ("Kunde Brandt Logistik GmbH" is Brandt Logistik GmbH).
 */
function confirmProposals(scanner: Scanner, low: number): void {
  const reg = scanner.reg;
  for (const role of ['first', 'last'] as const) {
    for (const t of [...(role === 'first' ? reg.first : reg.last).values()]) {
      if (!proposedOnly(t) || t.answered) continue;
      const support = Math.max(scanner.candidates.get(t.key)?.modelScore ?? 0, scanner.modelPerson.get(t.key) ?? 0);
      if (support < low) reg.dropToken(role, t.key);
    }
  }
  for (const o of [...reg.orgs.values()]) {
    if (o.answered || ![...o.sources].every((s) => s === 'legal-form')) continue;
    const seen = o.distinctive.filter((d) => (scanner.modelOrg.get(nameKey(d)) ?? 0) >= low);
    if (seen.length && seen.length < o.distinctive.length) reg.narrowOrg(o, seen);
  }
}

// An article or determiner right before a word makes it a noun: "das Monatsabo", "ein Kundenportal",
// "im Lenkungskreis", "per Webhook". "der" and "die" are left out: "der Huber" is how people speak.
const NOUN_CUE = /(?:^|[\s(])(?:das|ein|eine|einen|einem|eines|einer|kein|keine|keinen|keinem|im|ins|beim|pro|je|jedes|jede|jeden|dieses|diesen|diesem|unser|unsere|unseren|unserem|the|each|every|our|your|this|that)\s+$/i;

/** Every context of the word reads it as a noun. */
function readsAsNoun(c: Candidate): boolean {
  return c.contexts.length > 0 && c.contexts.every((x) => NOUN_CUE.test(x.text.slice(Math.max(0, x.at - 16), x.at)));
}

function add(reg: Register, c: Candidate, role: 'first' | 'last', score: number, decision: 'mask' | 'ask') {
  const tok = reg.addToken(c.text, role, c.modelScore !== undefined ? 'model' : 'candidate', score);
  if (!tok) return;
  tok.mentions += c.mentions - 1;
  for (const f of c.files) tok.files.add(f);
  tok.files.size = Math.max(tok.files.size, c.fileCount);
  for (const ctx of c.contexts) if (tok.contexts.length < 8) tok.contexts.push(ctx);
  tok.modelScore = c.modelScore;
  if (tok.confidence < 0.8 && !tok.answered) tok.decision = decision;
}

/** A model span grown to whole words: Kneževi → Knežević, -Dimova → Pavlova-Dimova. */
function wholeWords(text: string, start: number, end: number): [number, number] {
  let a = start;
  let b = end;
  while (a > 0 && (isWordChar(text[a - 1]) || (text[a - 1] === '-' && isWordChar(text[a - 2])))) a--;
  while (b < text.length && (isWordChar(text[b]) || (text[b] === '-' && isWordChar(text[b + 1])))) b++;
  return [a, b];
}
