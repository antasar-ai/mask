// After the scan: the model reads all text, each value with its label, and decides what is a person or a company.
// What it marks goes into the register (for stand-ins, and for names that mean nothing else, replaced wherever they
// stand) and into the marks (for words that are also ordinary words, replaced only where the model marked them).

import { cueValue, nameFieldRole, readField } from './fields.ts';
import { inList, isParticle, parsePersonName } from './names.ts';
import type { Lexicon } from '../lexicon.ts';
import { ABBREVIATIONS } from '../mask-shapes.ts';
import { FILE_NAMES, fileNameText, spanKey, windowContext, type ModelMark, type Scanner } from './scan.ts';
import type { Context, NameToken } from '../register.ts';
import { nameKey } from '../text/normalize.ts';

/** Right before a business reference: Rechnungsnr. 4711, order #123, Tracking: 1Z…, Az. 3 O 12/24. */
const REF_CUE = new RegExp(
  String.raw`(?:order|bestell(?:ung)?|auftrags?|rechnungs?|invoice|ref(?:erenz|erence)?|tracking|sendungs?|parcel|pakets?|ticket|aktenzeichen|belegs?|vorgangs?|artikel|serien|lieferscheins?|angebots?|berichts?|buchungs?|booking|shipment|quote|(?<!\p{L})(?:az|po|awb|case))` +
    String.raw`[-\s]*(?:nr|no|nummer|number|id)?\.?\s*[:#]?\s*$`,
  'iu',
);
const HOLDER_CUE = /account|konto|kunden|customer|client|member|mitglied|policy|police|versicherungs|contract|vertrag/i;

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

/** Texts per model call: the model tokenizes and allocates scores for all texts of a call at once. */
const DETECT_CHUNK = 2000;
const DETECT_CHARS = 200_000;

/** Progress of the model step in characters read: done and total over all calls of one job. */
export type Progress = (done: number, total: number) => void;

/** At most this much text goes to the model as one document. */
const DOC_CHARS = 100_000;

/**
 * The model's full read, fed one piece of running text at a time in input order, so it can read while the scan
 * goes on. The model reads each file as one text and the spans go back to the pieces they fall in: a name is easier
 * to see with the page around it ("- Okonkwo hat die Matrix abgestimmt" alone reads as nothing, in the report as a
 * person). A piece repeated in one file (a status, a repeated cell) is read once and gets the spans of its first
 * time there; every file reads its own text, so what the model makes of a file never depends on the files before it.
 * Documents go to the model in calls of at most DETECT_CHUNK texts and DETECT_CHARS characters, cut in
 * order, and a call starts once every document in it is complete: the calls, and so the spans, are the same as
 * reading everything at the end.
 */
export class FullTextRead {
  readonly model: NerModel;
  private readonly len: number[] = [];
  /** The pieces of the file being added, by text: a file's pieces come one after the other. */
  private readonly first = new Map<string, number>();
  private readonly same: [number, number][] = [];
  private current?: { text: string; at: number[]; piece: number[]; path: string };
  private readonly docs: { at: number[]; piece: number[] }[] = [];
  private readonly found: NerSpan[][] = [];
  private batch: string[] = [];
  private batchChars = 0;
  private calls: Promise<void> = Promise.resolve();
  private done = 0;
  private total = 0;
  private report?: Progress;

  constructor(model: NerModel) {
    this.model = model;
  }

  add(text: string, path: string) {
    const i = this.len.push(text.length) - 1;
    if (path !== this.current?.path) this.first.clear();
    const seen = this.first.get(text);
    if (seen !== undefined) return void this.same.push([i, seen]);
    this.first.set(text, i);
    // A single value (e.g. a log line or JSON body) may itself exceed the model's allocation
    // limit. Overlap the cuts so names straddling them have context on both sides.
    if (text.length > DOC_CHARS) {
      for (let start = 0; ; start += DOC_CHARS - 512) {
        const part = text.slice(start, start + DOC_CHARS);
        this.closeDocument();
        this.current = { text: part, at: [-start], piece: [i], path };
        if (start + part.length >= text.length) break;
      }
      return;
    }
    if (!this.current || this.current.path !== path || this.current.text.length + 2 + text.length > DOC_CHARS) {
      this.closeDocument();
      this.current = { text: '', at: [], piece: [], path };
    }
    const doc = this.current;
    if (doc.text) doc.text += '\n\n';
    doc.at.push(doc.text.length);
    doc.piece.push(i);
    doc.text += text;
  }

  /** Queue each completed document once, keeping only its offsets for finish(). */
  private closeDocument() {
    if (!this.current) return;
    const { text, at, piece } = this.current;
    this.current = undefined;
    this.docs.push({ at, piece });
    if (this.batchChars + text.length > DETECT_CHARS) this.send();
    this.batch.push(text);
    this.batchChars += text.length;
    if (this.batch.length === DETECT_CHUNK) this.send();
  }

  private send() {
    const texts = this.batch;
    if (!texts.length) return;
    const chars = this.batchChars;
    this.batch = [];
    this.batchChars = 0;
    const before = this.total;
    this.total += chars;
    // Calls run in order, so results follow the same order as the documents.
    this.calls = this.calls.then(async () => {
      const res = await this.model.detect(texts, (d, t) => this.report?.(Math.round(before + (t ? (chars * d) / t : chars)), this.total));
      if (res.length !== texts.length || texts.some((_, i) => !Array.isArray(res[i]))) {
        throw new Error('The model did not return a result for every document.');
      }
      for (const spans of res) {
        if (spans.some((s) => !Number.isFinite(s.score) || !Number.isInteger(s.start) || !Number.isInteger(s.end) || s.start < 0 || s.end <= s.start)) {
          throw new Error('The model returned an invalid prediction.');
        }
        this.found.push(spans);
      }
      this.done = before + chars;
    });
    // Report a failed call through finish(), even if scanning is still in progress.
    this.calls.catch(() => {});
  }

  /** The spans of every piece, in the order they were added, once the model has read them all. */
  async finish(onProgress?: Progress): Promise<NerSpan[][]> {
    this.closeDocument();
    this.send();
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
        const start = s.start - d.at[lo]!;
        // Assign the overlap to the window with more leading/trailing context.
        if (d.at[lo]! < 0 && s.start < 256) continue;
        if (this.docs[k + 1]?.piece[0] === i && s.start >= DOC_CHARS - 256) continue;
        out[i]!.push({ ...s, start, end: s.end - d.at[lo]! });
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

/** A name the model found, as first name and surname. */
function modelName(surface: string, scanner: Scanner) {
  const p = parsePersonName(surface, scanner.lex);
  if (p?.last) p.last = surname(p.last, scanner);
  return p;
}

/** "Anna Müllers Bericht", "Stocks Team": a genitive s on a known surname is no other person (Peters stays). */
function surname(w: string, scanner: Scanner): string {
  const known = (x: string) => scanner.lex.isSurname(x) || scanner.reg.last.has(nameKey(x));
  return /[^s]s$/i.test(w) && !known(w) && known(w.slice(0, -1)) ? w.slice(0, -1) : w;
}

// a degree the model reads as part of a name: Dipl.-Ing. Weber
const DEGREE = /^(?:dipl|ing)\.?$/i;
/** A ticket key: PLM-748, ABC2-17, AB#1234, #4711. */
const TICKET_KEY = /^(?:[A-Z][A-Z0-9]{1,9}-\d{1,7}|(?:AB)?#\d{1,7})$/;
// signature labels the model reads as part of a name: "Max Müller Tel. +49 …"
const LABEL = /^(tel|telefon|fon|fax|mobil|mob|handy|phone|mobile|cell|web|www|e-?mail|mail|str|nr|abt|raum|zi|geb)\.?$/i;
const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{M}]/u.test(c);

/**
 * The name in a person span as the model marked it, and where it starts and ends in the span: without a title or degree
 * before it (Herrn, Dr., Dipl.-Ing.), a label or a role after it (Tel., PMO), a possessive (Müller's team), and the
 * lowercase words the span ran into at its end ("Herrn Quaschning ist verschoben"). Whether the words are a name, the
 * model decided: an ordinary word (Herbst, Stock), a town (von Plettenberg), capitals (ANNA SCHMIDT, Emma LEE) and any
 * number of words (Maria de la Cruz García) stay part of it. A chat in lowercase ("mit lisandro rahimi klären") keeps
 * its words when the model is sure.
 */
export function trimPersonSpan(surface: string, lex: Lexicon): { name: string; start: number; end: number } | undefined {
  // "Zimmermann, Rolf": Last, First as one name, each side trimmed; parsePersonName turns it round
  const comma = /^([^,]+),(\s*)([^,]+)$/.exec(surface);
  if (comma) {
    const at = comma[1]!.length + 1 + comma[2]!.length;
    const last = trimPersonSpan(comma[1]!, lex);
    const first = last && trimPersonSpan(comma[3]!, lex);
    if (last && first) return { name: `${last.name}, ${first.name}`, start: last.start, end: at + first.end };
  }
  const out: { w: string; start: number; end: number }[] = [];
  for (const m of surface.matchAll(/\S+/g)) {
    const raw = m[0];
    // "@Behnaz:": the at of a mention is no part of the name
    const word = raw.replace(/^[@("„“'‚]+|[)"“”',;:!?]+$/g, '');
    // Papadakis's team: the possessive ends the name
    const w = word.replace(/['’]s$/, '');
    if (!w) break;
    if (!out.length && (lex.isHonorific(w) || DEGREE.test(w) || lex.isNeverMask(w) || ABBREVIATIONS.has(w))) continue;
    if (LABEL.test(w) || lex.isNeverMask(w) || ABBREVIATIONS.has(w)) break;
    const start = m.index + raw.indexOf(word);
    out.push({ w: w.replace(/\.$/, ''), start, end: start + word.length });
    if (w !== word || (raw !== w && /[,;:!?)]$/.test(raw))) break;
  }
  // Trim lowercase prose, but keep a capitalized surname even if it can be a particle (Priya Das).
  const lastCapital = out.findLastIndex(({ w }) => /^\p{Lu}/u.test(w));
  // The model can recognize a lowercase surname after a given name (Ewa krajewska).
  // The mixed-case fallback registers it locally, without propagating a guess to other files.
  const mixedPair = lastCapital === 0 && out.length === 2 && lex.firstGender(out[0]!.w) && !lex.isOrdinary(out[1]!.w) && !isParticle(out[1]!.w);
  if (lastCapital >= 0 && !mixedPair) out.length = lastCapital + 1;
  return out.length ? { name: out.map((x) => x.w).join(' '), start: out[0]!.start, end: out.at(-1)!.end } : undefined;
}

/**
 * A person the model marked. A name that reads as first name and surname gives tokens replaced wherever they stand,
 * and the pair, initials and logins. What no rule splits so (a name of six words, "Blumenröder, Rajesh" across two
 * people of a list) is still masked where the model marked it: each word on its own, as a local token.
 */
function addModelPerson(scanner: Scanner, name: string, listed: boolean, score: number, ctx: Context, surnames: Set<string>) {
  const lex = scanner.lex;
  for (const one of listed ? name.split(/\s*,\s*/) : [name]) {
    const p = modelName(one, scanner);
    if (p) {
      scanner.reg.addName(p.first, p.last, 'model', score, ctx);
      if (p.first && p.last && ctx.kind !== 'file-name') {
        const token = scanner.reg.last.get(nameKey(p.last));
        if (token?.ambiguous && token.confirmed && !lex.isMonth(p.last) && !lex.isCity(p.last)) surnames.add(token.key);
      }
      continue;
    }
    // particles and ordinary lowercase words ("von und zu") stay as they are
    const words = one.split(/[\s,]+/).filter((w) => !isParticle(w) && (!/^\p{Ll}/u.test(w) || !lex.isWord(w)));
    words.forEach((w, i) => {
      const first = lex.firstGender(w) && (i < words.length - 1 || (words.length === 1 && !lex.isSurname(w)));
      scanner.reg.addToken(first ? w : surname(w, scanner), first ? 'first' : 'last', 'model', score, ctx, true);
    });
  }
}

/**
 * The model reads the text the scan kept (up to its budget) once. Each person and company it is sure of goes into
 * the register and into the marks of the segment it stands in. A soft span right before or after a sure person span
 * is part of that name: the model split "Anna Okonkwo" into a soft "Anna" and a sure "Okonkwo".
 */
export async function classifyFullText(scanner: Scanner, model: NerModel, threshold: number, onProgress?: Progress, started?: FullTextRead): Promise<void> {
  const texts = scanner.texts;
  if (!texts.length) return;
  // started: the read that has had every kept text since the scan began (MaskJob.readWhileScanning)
  const results = started ? await started.finish(onProgress) : await detectInFiles(model, texts, onProgress);
  // the first-name and surname cells of one row, by file and row: one person
  const surnames = new Set<string>();
  const rows = new Map<string, Partial<Record<'first' | 'last', NameToken>>>();
  for (let i = 0; i < texts.length; i++) {
    const { text, path, kind, key, at = 0, repeats, record } = texts[i]!;
    const ctx = (a: number): Context => ({ ...windowContext(text, a, path, kind), repeats });
    const spans = joinSoft(text, results[i] ?? [], threshold, at);
    const marks: ModelMark[] = [];
    // Staff exports often split names over two columns. A single name in an
    // explicit first/surname field is more informative than an isolated token.
    // Never infer a person from a generic "Name" or from a company prediction.
    const role = at && (kind === 'cell' || kind === 'json-value') && nameFieldRole(text.slice(0, at - 2));
    if (role && !spans.some((s) => s.label !== 'person' && !s.soft && s.score >= threshold && s.end > at)) {
      const value = text.slice(at).trim();
      if (/^\p{L}[\p{L}\p{M}'’-]{1,59}$/u.test(value) && !/^(?:none|null|unknown|unbekannt|missing|redacted|test|n\/a)$/i.test(value)) {
        const start = text.indexOf(value, at);
        const tok = scanner.reg.addToken(value, role, 'field', 1, ctx(start));
        if (tok) {
          marks.push({ start: start - at, end: start - at + value.length, label: 'person' });
          if (record) {
            const row = rows.get(`${path}\u0001${record}`) ?? {};
            row[role] = tok;
            rows.set(`${path}\u0001${record}`, row);
            if (row.first && row.last) scanner.reg.pair(row.first, row.last, row.last.text, ctx(start));
          }
        }
      }
    }
    // The model recognizes a person. The column resolves first versus last
    // even if the same spelling can serve both roles.
    const assigned = marks.length > 0;
    for (const s of spans) {
      if (assigned || s.score < threshold) continue;
      if (s.soft) {
        // Don't teach the register a name from a losing prediction. Preserve
        // the local evidence for matching a confirmed name, even in a later batch.
        if (s.label === 'person' && s.start >= at) {
          marks.push({ start: s.start - at, end: s.end - at, label: 'person', tentative: true });
        }
        continue;
      }
      // the model's tokens can end inside a word (Hü|bner, Käsbo|hrer): widen to whole words, hyphens included
      let [a, b] = wholeWords(text, Math.max(at, s.start), s.end);
      // widening can swallow a key: user=jdoe, kundennummer=4711 mask the value, the key stays
      const kv = /^[\p{L}\p{N}_.-]*=["']?/u.exec(text.slice(a, b))?.[0].length ?? 0;
      if (kv && kv < b - a) a += kv;
      const surface = text.slice(a, b).trim();
      if (!surface || scanner.lex.isNeverMask(surface) || TICKET_KEY.test(surface)) continue;
      // the label in front ("Verantwortlich: ") is no part of the segment
      const mark = (start: number, end: number, label: ModelMark['label']) => marks.push({ start: start - at, end: end - at, label });
      if (s.label === 'person') {
        const name = trimPersonSpan(text.slice(a, b), scanner.lex);
        if (!name) continue;
        // the mark covers the name: every word of it is masked there, which writing checks (Masker.edits)
        mark(a + name.start, a + name.end, 'person');
        addModelPerson(scanner, name.name, inList(text, a, b), s.score, ctx(a), surnames);
      } else if (s.label === 'org') {
        mark(a, b, 'org');
        addModelOrg(scanner, surface, ctx(a), s.score);
      } else if (s.label === 'address') {
        addModelAddress(scanner, surface, path);
      } else if (s.label === 'date') {
        // The model distinguishes birth dates from generic dates, but a deadline it mistakes for one would be
        // replaced across the folder. Veto a recent year without a DOB label: 16.01.26 reads as 2026, 26.03.85 as 1985.
        if (recentYear(surface)) {
          const label = text.slice(Math.max(0, a - 40), a).split('\n').at(-1);
          if (readField(label).cue !== 'date') continue;
        }
        if (cueValue('date', surface)) scanner.reg.addLiteral('date', surface, path);
      } else if (s.label !== 'email') {
        // an order, invoice or tracking number names a transaction, not a person: it stays for context.
        // An account, customer or policy reference names its holder and is still masked.
        const before = text.slice(Math.max(0, a - 40), a).split('\n').at(-1)!;
        if (s.label === 'account' && REF_CUE.test(before) && !HOLDER_CUE.test(before)) continue;
        scanner.reg.addLiteral(s.label === 'account' ? 'id' : s.label, surface, path);
      }
    }
    if (marks.length) addMarks(scanner, kind === 'file-name' ? FILE_NAMES : path, key, marks);
    // The model may recognize Niall Wild in the notes but miss Wild in NotesWild_16.
    // Use that evidence on this file's basename only, never on prose or parent folders.
    if (surnames.size && texts[i + 1]?.path !== path) {
      const base = fileNameText(path.slice(path.lastIndexOf('/') + 1), scanner.lex);
      for (const m of base.matchAll(/\p{Lu}[\p{L}\p{M}]+/gu)) {
        if (surnames.has(nameKey(m[0]))) addMarks(scanner, FILE_NAMES, spanKey(base, 'file-name'), [
          { start: m.index, end: m.index + m[0].length, label: 'person', tentative: true },
        ]);
      }
      surnames.clear();
    }
  }
  await recheckNames(scanner, model, threshold);
}

function addMarks(scanner: Scanner, scope: string, key: string, marks: ModelMark[]) {
  let file = scanner.marks.get(scope);
  if (!file) scanner.marks.set(scope, (file = new Map()));
  const had = file.get(key);
  if (!had) file.set(key, marks);
  else for (const m of marks) if (!had.some((h) => h.start === m.start && h.end === m.end && h.tentative === m.tentative)) had.push(m);
}

/** At most this many mentions of one name are read again, and this many in all: a surname that is also a common
 * word (Post, Grund, Rolle) in a large folder would otherwise keep the model busy for minutes. */
const RECHECK_PER_NAME = 200;
const RECHECK_MAX = 5000;

/**
 * A long document can drown out the context of an isolated mention. Give the
 * same model the sentence around it on its own (the line where there is no sentence), retaining the field label
 * for cells. Only revisit a word that is also a confirmed name, and only the model's decided person counts.
 * Never add new people, promote an unrelated prediction or supply a suggested answer to the model.
 */
async function recheckNames(scanner: Scanner, model: NerModel, threshold: number) {
  const { first, last } = scanner.reg;
  if (!first.size && !last.size) return;
  const known = (key: string) => {
    for (const token of [first.get(key), last.get(key)]) {
      if (token?.confirmed && token.ambiguous && token.decision !== 'keep') return token.text;
    }
    return undefined;
  };
  const sentences = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'sentence' }) : undefined;

  type Candidate = { scope: string; key: string; start: number; end: number; local: number; month: boolean };
  const pending = new Map<string, Candidate[]>();
  let count = 0;
  const flush = async () => {
    if (!count) return;
    const read = new FullTextRead(model);
    let i = 0;
    for (const line of pending.keys()) read.add(line, String(i++));
    const results = await read.finish();
    i = 0;
    for (const hits of pending.values()) {
      const predictions = results[i++]!;
      for (const { scope, key, start, end, local, month } of hits) {
        const person = predictions.some((s) => !s.soft && s.label === 'person' && s.score >= threshold && s.start <= local && s.end >= local + end - start);
        if (!person) {
          if (month) {
            // A nearby full name can bias a deadline in a different sentence.
            // Only reconsider the exact standalone hit, never a whole name.
            const file = scanner.marks.get(scope);
            const marks = file?.get(key);
            if (marks) file!.set(key, marks.filter((m) => m.start !== start || m.end !== end || m.label !== 'person'));
          }
          continue;
        }
        addMarks(scanner, scope, key, [{ start, end, label: 'person', tentative: true }]);
      }
    }
    count = 0;
    pending.clear();
  };

  const perName = new Map<string, number>();
  let total = 0;
  for (const { text, path, kind, key, at } of scanner.texts) {
    if (total >= RECHECK_MAX) break;
    const scope = kind === 'file-name' ? FILE_NAMES : path;
    const marks = scanner.marks.get(scope)?.get(key);
    for (const word of text.matchAll(/[\p{L}\p{M}]+/gu)) {
      if (word.index < at || word[0].length < 3 || !/^\p{Lu}/u.test(word[0])) continue;
      const k = nameKey(word[0]);
      const stem = k.endsWith('s') && known(k.slice(0, -1));
      const canonical = known(k) ?? (stem ? stem + 's' : undefined);
      if (!canonical) continue;
      const start = word.index - at;
      const end = start + word[0].length;
      const month = scanner.lex.isMonth(word[0]) && !at && kind === 'paragraph';
      if (marks?.some((s) => s.start < end && s.end > start && !(month && s.label === 'person' && s.start === start && s.end === end))) continue;
      const left = text.slice(Math.max(0, word.index - 120), word.index).split('\n').at(-1)!;
      const right = text.slice(word.index + word[0].length, word.index + word[0].length + 120).split('\n')[0]!;
      // An isolated word has less information than the original model call.
      if (!/\p{L}/u.test(left + right) || (at && text.slice(at).trim() === word[0])) continue;
      const seen = perName.get(canonical) ?? 0;
      if (seen >= RECHECK_PER_NAME || total >= RECHECK_MAX) continue;
      perName.set(canonical, seen + 1);
      total++;
      const spelling = canonical.length === word[0].length ? canonical : word[0];
      const line = left + spelling + right;
      const sentence = sentences?.segment(line).containing(left.length);
      const { segment, index } = sentence && sentence.segment.trim().length > spelling.length + 1 ? sentence : { segment: line, index: 0 };
      let hits = pending.get(segment);
      if (!hits) pending.set(segment, (hits = []));
      hits.push({ scope, key, start, end, local: left.length - index, month });
      if (++count === 512) await flush();
    }
  }
  await flush();
}

/**
 * A soft person span right before or after a sure one becomes part of it, with the sure one's score: only whitespace
 * or a hyphen between them. Two sure spans stay two people, as the model read them ("Anna Schmidt Peter Müller").
 */
function joinSoft(text: string, spans: NerSpan[], threshold: number, at: number): NerSpan[] {
  const sure = (x: NerSpan) => !x.soft && x.score >= threshold;
  const out: (NerSpan & { joined?: boolean })[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    // A prediction on the field label alone cannot confirm a soft prediction on its value.
    if (s.end <= at) continue;
    const prev = out[out.length - 1];
    const touching = prev && !prev.joined && prev.label === 'person' && s.label === 'person' && /^[\s-]*$/.test(text.slice(prev.end, s.start));
    if (touching && sure(prev) !== sure(s)) {
      const strong = sure(prev) ? prev : s;
      out[out.length - 1] = { start: prev.start, end: Math.max(prev.end, s.end), label: 'person', score: strong.score, joined: true };
    } else out.push(s);
  }
  return out;
}

const STREET_END = /(?:stra(?:ß|ss)e|str\.?|weg|gasse|allee|platz|ring|damm|ufer|chaussee|steig|pfad|street|st\.?|road|rd\.?|avenue|ave\.?|lane|ln\.?|drive|dr\.?|way|blvd\.?|court|ct\.?|close|place|pl\.?|terrace|circle|cir\.?|parkway|pkwy|square|ulica|utca|strada)$/iu;

// The model identified a postal address. Extract the street in either order
// without requiring a particular language's street suffix. Keep the house number.
function addModelAddress(scanner: Scanner, surface: string, path: string) {
  const line = surface.split(/[,\r\n]/, 1)[0]!.trim();
  const match = /^\d{1,6}[a-z]?\s+(.+)$/iu.exec(line) ?? /^(.+?)\s+\d{1,4}[a-z]?\b/iu.exec(line);
  if (!match) return;
  // "03553 Oberviechtach" is a postcode and a town, "1200 Main St Denver" a house number and a street
  if (/^\d{4,6}\s/.test(line) && !match[1]!.split(/\s+/).some((w) => STREET_END.test(w))) return;
  const street = match[1]!.trim();
  if (!/\p{L}/u.test(street) || ABBREVIATIONS.has(street) || scanner.lex.isCity(street)) return;
  scanner.reg.addLiteral('address', match[0], path, street);
}

/**
 * A company the model names. Whether it is one, the model decided: every word of it gets a stand-in, but the legal
 * form (GmbH stays GmbH) and products on the never-mask list (SAP).
 */
function addModelOrg(scanner: Scanner, surface: string, ctx: Context, score: number): void {
  const lex = scanner.lex;
  // "Anthropic's team": the company is Anthropic
  surface = surface.replace(/['’]s(?=[^\p{L}\p{N}]*$)/u, '');
  const legal = lex.legalFormAtEnd(surface);
  const words = lex.withoutLegalForm(surface).split(/\s+/).map((w) => w.replace(/^[("„“'‚]+|[)"“”',;:!?]+$/g, '')).filter(Boolean);
  const distinctive = words.filter((w) => !lex.isNeverMask(w) && !lex.isLegalForm(w));
  if (distinctive.length) scanner.reg.addOrg(surface, distinctive, legal, 'model', score, ctx);
}

/** A year after 14 years ago: written out (2019, 2030) or two-digit at the end of a date (16.01.26, not 26.03.85). */
function recentYear(date: string): boolean {
  const now = new Date().getFullYear();
  const full = /(?<!\d)(19\d\d|20\d\d)(?!\d)/.exec(date)?.[1];
  const short = /^\d{1,2}[./-]\d{1,2}[./-](\d\d)$/.exec(date.trim())?.[1];
  const year = full ? Number(full) : short && 2000 + Number(short) <= now + 1 ? 2000 + Number(short) : 0;
  return year > now - 14;
}

/** A model span grown to whole words: Kneževi → Knežević, -Dimova → Pavlova-Dimova. */
function wholeWords(text: string, start: number, end: number): [number, number] {
  let a = start;
  let b = end;
  while (a > 0 && (isWordChar(text[a - 1]) || (text[a - 1] === '-' && isWordChar(text[a - 2])))) a--;
  while (b < text.length && (isWordChar(text[b]) || (text[b] === '-' && isWordChar(text[b + 1])))) b++;
  return [a, b];
}
