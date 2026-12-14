// After the scan: the model reads all text, each value with its label, and decides what is a person or a company.
// What it marks goes into the register (for stand-ins, and for names that mean nothing else, replaced wherever they
// stand) and into the marks (for words that are also ordinary words, replaced only where the model marked them).

import { inList, isParticle, parsePersonName } from './names.ts';
import type { ModelMark, Scanner } from './scan.ts';
import { anyOf, STREET_WORDS } from './words.ts';
import type { Context } from '../register.ts';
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
 * A person span as the model marked it, without what is no part of the name: a title or degree before it (Herrn,
 * Dr., Dipl.-Ing.), a label after it (Tel.), a possessive (Müller's team), and a lowercase word the span ran into
 * ("Herrn Quaschning ist verschoben"). Whether the words are a name, the model decided: an ordinary word (Herbst,
 * Stock) or a town (von Plettenberg) stays part of it. A chat in lowercase ("mit lisandro rahimi klären") keeps its
 * words when the model is sure.
 */
export function trimPersonSpan(surface: string, lex: Scanner['lex'], sure = false): string | undefined {
  // "Zimmermann, Rolf": Last, First as one name, each side trimmed; parsePersonName turns it round
  const comma = /^([^,]+),\s*([^,]+)$/.exec(surface);
  if (comma) {
    const last = trimPersonSpan(comma[1]!, lex, sure);
    const first = last && trimPersonSpan(comma[2]!, lex, sure);
    if (last && first && `${last} ${first}`.split(' ').length <= 4) return `${last}, ${first}`;
  }
  const words = surface.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const raw of words) {
    const word = raw.replace(/^[("„“'‚]+|[)"“”',;:!?]+$/g, '');
    // Papadakis's team: the possessive ends the name
    const w = word.replace(/['’]s$/, '');
    if (!w) break;
    if (!out.length && (lex.isHonorific(w) || DEGREE.test(w) || lex.isNeverMask(w))) continue;
    if (LABEL.test(w) || lex.isNeverMask(w)) break;
    const particle = out.length > 0 && isParticle(w);
    // TPL, PMO: a short word in capitals is an abbreviation
    const shortCaps = w.length <= 4 && w === w.toUpperCase();
    const nameLike = /^\p{Lu}/u.test(w) ? !shortCaps : sure;
    if (!particle && !nameLike) break;
    out.push(w.replace(/\.$/, ''));
    if (w !== word || (raw !== w && /[,;:!?)]$/.test(raw))) break;
  }
  while (out.length && isParticle(out[out.length - 1]!)) out.pop();
  return out.length && out.length <= 4 ? out.join(' ') : undefined;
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
  for (let i = 0; i < texts.length; i++) {
    const { text, path, kind, key, at } = texts[i]!;
    const ctx = (a: number): Context => ({ text, at: a, path, kind });
    const spans = joinSoft(text, results[i] ?? [], threshold);
    const marks: ModelMark[] = [];
    for (const s of spans) {
      if (s.soft || s.score < threshold) continue;
      // the model's tokens can end inside a word (Hü|bner, Käsbo|hrer): widen to whole words, hyphens included
      const [a, b] = wholeWords(text, s.start, s.end);
      let surface = text.slice(a, b).trim();
      if (!surface || scanner.lex.isNeverMask(surface)) continue;
      if (s.label === 'person' || s.label === 'org') {
        // the label in front ("Verantwortlich: ") is no part of the segment
        if (b > at) marks.push({ start: Math.max(0, a - at), end: b - at, label: s.label });
      }
      if (s.label === 'person') {
        surface = trimPersonSpan(surface, scanner.lex, s.score >= 0.9) ?? '';
        const p = surface && !inList(text, a, b) ? modelName(surface, scanner) : undefined;
        if (p) scanner.reg.addName(p.first, p.last, 'model', s.score, ctx(a));
      } else if (s.label === 'org') {
        addModelOrg(scanner, surface, ctx(a), s.score);
      } else if (s.label === 'address') {
        // "Prinz-Albert-Ring 37, 99631 Weißensee": the street name gets a stand-in, the number stays
        const m = /^(\p{Lu}[\p{L}\p{M}.\- ]*?)\s+(\d{1,4}\s?[a-zA-Z]?)(?![\p{L}\p{N}])/u.exec(surface);
        // a street needs its shape: a street word at the end or a postcode after the number ("KW 47" is a week)
        const street = m && (STREET_END.test(m[1]!) || /^,?\s*(?:[A-Z]-)?\d{4,5}\s+\p{Lu}/u.test(surface.slice(m[0].length)));
        if (m && street && !scanner.lex.isCity(m[1]!)) scanner.reg.addLiteral('address', `${m[1]} ${m[2]}`, path, m[1]!);
      } else if (s.label === 'phone' || s.label === 'account' || s.label === 'secret') {
        // a Jira or DevOps key (PLM-748, AB#1234) names a ticket, not an account: the project needs it to stay
        if (TICKET_KEY.test(surface)) continue;
        scanner.reg.addLiteral(s.label === 'phone' ? 'phone' : s.label === 'secret' ? 'secret' : 'id', surface, path);
      } else if (s.label === 'date') {
        // a birth date ("geb. 12.03.1985") names its year at least 14 years back; a project date stays
        const year = /(?<!\d)(19\d\d|20\d\d)(?!\d)/.exec(surface);
        if (year && Number(year[1]) <= new Date().getFullYear() - 14) scanner.reg.addLiteral('date', surface, path);
      }
    }
    if (!marks.length) continue;
    const had = scanner.marks.get(key);
    if (!had) scanner.marks.set(key, marks);
    else for (const m of marks) if (!had.some((h) => h.start === m.start && h.end === m.end)) had.push(m);
  }
  byMajority(scanner);
}

/** Share of its capitalised places the model must mark a name that is also a word in, for it to be replaced in all of them. */
const MAJORITY = 0.5;

/**
 * A name that is also a word (Herbst, Klinke) is replaced wherever it stands when the model marked it as a person in
 * most of the places it stands (capitalised, as a word of its own): "Status from Herbst's view" goes with the five
 * places the model marked. "Rolle", marked once in nineteen, stays a word.
 */
function byMajority(scanner: Scanner): void {
  const toks = [...scanner.reg.first.values(), ...scanner.reg.last.values()].filter((t) => t.ambiguous);
  if (!toks.length) return;
  const byText = new Map(toks.map((t) => [t.text, t]));
  const re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(${[...byText.keys()].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=['’]?s?(?![\\p{L}\\p{M}\\p{N}]))`, 'gu');
  const seen = new Map<string, number>();
  const named = new Map<string, number>();
  for (const { text, key, at } of scanner.texts) {
    const marks = scanner.marks.get(key);
    for (const m of text.matchAll(re)) {
      const w = m[1]!;
      seen.set(w, (seen.get(w) ?? 0) + 1);
      const a = m.index - at;
      if (marks?.some((k) => k.label === 'person' && k.start <= a && a + w.length <= k.end)) named.set(w, (named.get(w) ?? 0) + 1);
    }
  }
  for (const [w, t] of byText) if ((named.get(w) ?? 0) >= MAJORITY * (seen.get(w) ?? 0) && (named.get(w) ?? 0) > 0) t.everywhere = true;
}

/** Soft person spans next to a sure one become part of it: only whitespace or a hyphen between them. */
function joinSoft(text: string, spans: NerSpan[], threshold: number): NerSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: NerSpan[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    const touching = prev && prev.label === 'person' && s.label === 'person' && /^[\s-]*$/.test(text.slice(prev.end, s.start));
    const sure = (x: NerSpan) => !x.soft && x.score >= threshold;
    if (touching && (sure(prev) || sure(s))) {
      out[out.length - 1] = { start: prev.start, end: Math.max(prev.end, s.end), label: 'person', score: Math.max(prev.score, s.score) };
    } else out.push(s);
  }
  return out;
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
  // the legal form at the end, also of several words: UG (haftungsbeschränkt), GmbH & Co. KG
  let legal: string | undefined;
  for (const m of surface.matchAll(lex.legalFormRe)) if (m.index > 0 && !/[\p{L}\p{N}]/u.test(surface.slice(m.index + m[0].length))) legal = m[0];
  const words = (legal ? surface.slice(0, surface.lastIndexOf(legal)) : surface).split(/\s+/).map((w) => w.replace(/^[("„“'‚]+|[)"“”',;:!?]+$/g, '')).filter(Boolean);
  if (!words.length) return;
  // a company the model is sure of keeps a word that only reads as two ordinary ones (Northwind)
  const ordinary = (w: string) => (score >= 0.9 ? lex.isCommonWord(w) : lex.isOrdinary(w));
  const named = (w: string) => /^\p{Lu}\p{L}/u.test(w) && !w.endsWith('.') && !lex.isNeverMask(w) && !lex.isLegalForm(w) && !(w.length <= 4 && w === w.toUpperCase()) && !/\p{N}/u.test(w);
  let distinctive = words.filter((w) => named(w) && !ordinary(w) && !lex.isCity(w));
  // Plateau Handel OHG, Pfalz Solutions UG: a company of ordinary words or places is named by them; alone, the masker
  // replaces them only where the model marked them ("das Plateau", "in der Pfalz" stay)
  if (!distinctive.length && legal) distinctive = words.filter((w) => named(w) && !lex.isIndustryWord(w));
  // "Middendorf-Hüls's team": a person the text names, not a company
  const known = (w: string) => w.split('-').every((p) => scanner.reg.last.has(nameKey(p)) || scanner.reg.first.has(nameKey(p)));
  if (!legal && distinctive.every((w) => known(w) || known(w.replace(/(?:['’]s?|s)$/u, '')))) return;
  if (distinctive.length) scanner.reg.addOrg(surface, distinctive, legal, 'model', score, ctx);
}

/** A model span grown to whole words: Kneževi → Knežević, -Dimova → Pavlova-Dimova. */
function wholeWords(text: string, start: number, end: number): [number, number] {
  let a = start;
  let b = end;
  while (a > 0 && (isWordChar(text[a - 1]) || (text[a - 1] === '-' && isWordChar(text[a - 2])))) a--;
  while (b < text.length && (isWordChar(text[b]) || (text[b] === '-' && isWordChar(text[b + 1])))) b++;
  return [a, b];
}
