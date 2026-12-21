// One masking job: scan every file, decide, ask, then write each file and check it.

import { classifyFullText, FullTextRead, type NerModel } from './detect/classify.ts';
import { FULL_TEXT_BUDGET, recordingScanner, Scanner, type Marks, type ScanRecord } from './detect/scan.ts';
import { HandlerRegistry } from './formats/registry.ts';
import { OutputPaths, safePart } from './formats/paths.ts';
import { extOf } from './formats/encoding.ts';
import { IMAGE_EXT, isSystemFile, MAX_FILE_SIZE, VIDEO_EXT } from './formats/media.ts';
import type { Lexicon } from './lexicon.ts';
import { Masker, type MaskOptions, type RestoreEntry } from './mask.ts';
import { pairKeys, Register, type Decision, type NameToken, type RegisterSnapshot } from './register.ts';
import type { RestoreData } from './restore.ts';
import { parsePersonName } from './detect/names.ts';
import { nameKey } from './text/normalize.ts';
import { COPIED, SAVED_FLAGGED, toCopy, toWrite } from './outcome.ts';
import { nameLeaks, rawSweep } from './sweep.ts';
import { SkipFileError, UnsupportedPartError, type Edit, type FileIssue, type MaskGroup, type Rewrite, type Segment } from './types.ts';

export interface JobFile {
  /** Path relative to the chosen folder, with "/" separators. */
  path: string;
  size: number;
  read(): Promise<Uint8Array>;
}

export interface JobOptions {
  blankImages?: boolean;
  groups: Record<MaskGroup, boolean>;
  style: 'realistic' | 'placeholder';
  /** Stand-ins in running text and table cells come out as [[Jonas Becker]]: an AI knows what was replaced, and putting names back is exact. */
  markStandIns: boolean;
  customWords: string[];
  neverMask: string[];
  /** Mask when the model is at least this sure, 0..1. */
  threshold: number;
  /** Seed for picking substitutes. Default: a new random seed per job, so the same real name does not
   * get the same substitute in everyone's output (which would let anyone confirm an identity). */
  seed?: string;
  /** The seed of the restore file given in previous: a follow-up job gives everyone the same substitutes. */
  previousSeed?: string;
  /** Files above this size are skipped and reported. */
  maxFileSize: number;
  /** Optional limit for diagnostic runs only. Defaults to all text. */
  fullTextBudget: number;
  /** Substitutes from an earlier run's restore file. */
  previous?: RestoreEntry[];
}

export const DEFAULT_OPTIONS: JobOptions = {
  groups: { person: true, org: true, address: true, ids: true, amount: false },
  style: 'realistic',
  customWords: [],
  neverMask: [],
  markStandIns: true,
  threshold: 0.3,
  maxFileSize: MAX_FILE_SIZE,
  fullTextBudget: FULL_TEXT_BUDGET,
};

export type SkipReason = 'image' | 'video' | 'system' | 'unsupported' | 'too-large' | 'encrypted' | 'macros' | 'scanned' | 'zip-password' | 'unsafe' | 'error' | string;

export interface FileResult {
  path: string;
  outPath?: string;
  status: 'pending' | 'scanned' | 'written' | 'skipped';
  handler?: string;
  reason?: SkipReason;
  detail?: string;
  issues: FileIssue[];
  replacements?: number;
  /** Failed a check after masking; its masked bytes are kept, so the user can save it anyway (MaskJob.held). */
  held?: boolean;
}

/** What rewriteFile() made of one file: the result (no output path yet) and, when written or held, the bytes. */
export interface FileOutcome {
  result: FileResult;
  bytes?: Uint8Array;
}

/** A file that failed a check is kept for Save anyway up to this size; a larger one is only left out. */
const HOLD_LIMIT = 64 * 1024 * 1024;

/** MaskJob.writeSnapshot(): structured-cloneable. */
export interface WriteSnapshot {
  options: JobOptions;
  register: RegisterSnapshot;
  /** Where the model marked people and companies (Scanner.marks): a word that is also an ordinary word is replaced only there. */
  marks: Marks;
}

export interface Entry {
  key: string;
  /** What the model said it is. */
  kind: 'person' | 'org';
  text: string;
  substitute: string;
  mentions: number;
  files: number;
  decision: Decision;
}

export interface PreviewSegment {
  text: string;
  edits: Edit[];
  kind: string;
  field?: string;
  record?: string;
  /** Where the segment sits in the file (Segment.loc), e.g. "ppt/slides/slide3.xml#p2": the preview groups slides and pages by it. */
  loc?: string;
}


// formats found by their first bytes: such a file that no handler takes is damaged, not of an unknown kind
const BY_CONTENT = new Set(['docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'xltm', 'pptx', 'pptm', 'potx', 'potm', 'pdf', 'msg']);

/** Why no handler takes a file: an Office file, PDF or Outlook mail whose bytes are not one is damaged. */
function noHandler(path: string): [SkipReason, string?] {
  const ext = extOf(path);
  return BY_CONTENT.has(ext) ? ['error', `The file is damaged: it does not open as a .${ext} file`] : ['unsupported'];
}

function reasonOf(e: unknown): [SkipReason, string] {
  if (e instanceof SkipFileError) return [e.reason, e.message];
  if (e instanceof UnsupportedPartError) return ['unsafe', `part ${e.part} has no rule`];
  return ['error', e instanceof Error ? e.message : String(e)];
}

/** One file read by the scan: what it found (applied in input order by MaskJob.applyScan) and how reading went. */
export interface FileScan {
  record: ScanRecord;
  outcome: Omit<FileResult, 'path'>;
}

/**
 * Reads one file and records what the scan finds in it. It needs no job, so a scan worker can run it while
 * the job applies the files before. keepText: hand over the running text for the model's full read.
 */
export async function scanContent(handlers: HandlerRegistry, lex: Lexicon, file: JobFile, keepText: boolean): Promise<FileScan> {
  const { scanner, record } = recordingScanner(lex, keepText);
  const done = (outcome: Omit<FileResult, 'path'>): FileScan => ({ record: record(), outcome });
  const skipped = ([reason, detail]: [SkipReason, string?], issues: FileIssue[] = []) => done({ status: 'skipped', reason, detail, issues });
  const bytes = await file.read();
  const h = handlers.find(file.path, bytes);
  if (!h) return skipped(noHandler(file.path));
  const issues: FileIssue[] = [];
  const rewrite: Rewrite = (seg: Segment) => {
    if (seg.ctx.kind === 'file-name') scanner.fileName(seg.text, file.path, seg.ctx.field === 'folder');
    else scanner.segment(seg, file.path);
    return undefined;
  };
  try {
    await h.process(bytes, handlers.context(file.path, 'scan', rewrite, (i) => issues.push(i)));
  } catch (e) {
    // what the file showed before it failed still counts, as it does for every file
    return skipped(reasonOf(e), issues);
  }
  const fail = issues.find((i) => i.level === 'fail');
  if (fail) return skipped(['unsafe', fail.message], issues);
  return done({ status: 'scanned', handler: h.id, issues });
}

export class MaskJob {
  readonly lex: Lexicon;
  readonly handlers: HandlerRegistry;
  readonly options: JobOptions;
  readonly reg: Register;
  readonly scanner: Scanner;
  readonly files = new Map<string, FileResult>();
  /** The seed in use: previousSeed, else options.seed, else random. Written into the restore file. */
  readonly seed: string;
  private masker?: Masker;
  /** Folders already scanned: a folder over 5,000 files is one mention, not 5,000. */
  private readonly scannedFolders = new Set<string>();

  constructor(lex: Lexicon, handlers: HandlerRegistry, options: Partial<JobOptions> = {}, reg?: Register) {
    this.lex = lex;
    this.handlers = options.blankImages ? new HandlerRegistry(handlers.handlers, true) : handlers;
    this.options = { ...DEFAULT_OPTIONS, ...options, groups: { ...DEFAULT_OPTIONS.groups, ...options.groups } };
    this.seed = this.options.previousSeed || this.options.seed || randomSeed();
    this.reg = reg ?? new Register(lex);
    if (!reg) for (const w of this.options.neverMask) this.reg.keepWord(w);
    this.scanner = new Scanner(this.reg, this.options.fullTextBudget);
  }

  /** Skip decision that needs no reading: images, video, size. */
  precheck(path: string, size: number): FileResult | undefined {
    const ext = extOf(path);
    if (ext === 'antasar') return this.skip(path, 'recovery-key');
    if (isSystemFile(path)) return this.skip(path, 'system');
    if (IMAGE_EXT.has(ext)) return this.skip(path, 'image');
    if (VIDEO_EXT.has(ext)) return this.skip(path, 'video');
    if (size > this.options.maxFileSize) return this.skip(path, 'too-large');
    return undefined;
  }

  private skip(path: string, reason: SkipReason, detail?: string, issues: FileIssue[] = []): FileResult {
    const r: FileResult = { path, status: 'skipped', reason, detail, issues };
    this.files.set(path, r);
    return r;
  }

  async scanFile(file: JobFile): Promise<FileResult> {
    const pre = this.precheck(file.path, file.size);
    if (pre) return pre;
    return this.applyScan(file.path, await scanContent(this.handlers, this.lex, file, this.wantsText()));
  }

  /** Whether a file scanned from now on should hand over its running text: no longer once the budget is full. */
  wantsText(): boolean {
    return !this.scanner.textFull;
  }

  /**
   * A file's scan, made here or on a scan worker (scanContent), applied after every file before it: first its
   * folder and file names, then what its content showed. Applied in input order, the job comes out the same
   * whichever thread read which file.
   */
  applyScan(path: string, scan: FileScan): FileResult {
    const parts = path.split('/');
    parts.forEach((part, i) => {
      if (i < parts.length - 1) {
        const folder = parts.slice(0, i + 1).join('/');
        if (this.scannedFolders.has(folder)) return;
        this.scannedFolders.add(folder);
      }
      this.scanner.fileName(part, path, i < parts.length - 1);
    });
    this.scanner.apply(scan.record, path);
    const r: FileResult = { path, ...scan.outcome };
    this.files.set(path, r);
    return r;
  }

  private reading?: FullTextRead;

  /**
   * Lets the model read the running text while files are still being scanned: what is kept so far now, the rest as
   * it is kept. classify() with the same model then waits only for what is left. The model reads the same calls
   * as it would at the end, so the result is the same; only the time it takes changes.
   */
  readWhileScanning(model: NerModel) {
    if (this.reading) return;
    const read = (this.reading = new FullTextRead(model));
    for (const t of this.scanner.texts) read.add(t.text, t.path);
    this.scanner.onKeep = (text, path) => read.add(text, path);
  }

  /** The model reads all text the scan kept (up to the budget) and decides what is a person or a company. */
  async classify(model: NerModel | undefined, onProgress?: (done: number, total: number) => void): Promise<void> {
    const started = this.reading?.model === model ? this.reading : undefined;
    this.reading = undefined;
    this.scanner.onKeep = undefined;
    if (model) await classifyFullText(this.scanner, model, this.options.threshold, onProgress, started);
  }

  /**
   * The user's call on a row of the review: keep it as it is, or mask it after all. A person's call is the person's:
   * keeping Anna Schmidt keeps her name, and Peter Schmidt's surname is still masked.
   */
  answer(key: string, decision: Decision) {
    const [kind, k] = key.split(/:(.*)/s) as [string, string];
    const r = this.reg;
    const pair = kind === 'pair' ? r.pairs.get(k) : undefined;
    const e = kind === 'first' ? r.first.get(k) : kind === 'last' ? r.last.get(k) : r.orgs.get(k);
    if (pair) pair.decision = decision;
    else if (e) (e.decision = decision), (e.answered = true);
    this.masker = undefined;
  }

  /**
   * A name the scan missed, added in the review: a person when it reads as one ("Rinaldi", "Ana Rinaldi"),
   * otherwise a word to mask everywhere. Returns what it became. A single name the user typed is masked wherever it
   * stands, also where it is a word too (Koch): the user asked for it, as the count in the review shows.
   */
  addName(text: string): 'person' | 'word' | undefined {
    const t = text.trim();
    if (!t) return undefined;
    this.masker = undefined;
    const p = /^\p{Lu}/u.test(t) && t.split(/\s+/).length <= 4 ? parsePersonName(t, this.lex) : undefined;
    if (p && (p.first || p.last)) {
      this.reg.addName(p.first, p.last, 'custom', 1);
      const pair = p.first && p.last && this.reg.pairs.get(`${nameKey(p.first)}|${nameKey(p.last.split(/[\s-]+/).pop()!)}`);
      if (pair) pair.decision = 'mask';
      let found = false;
      const single = !(p.first && p.last);
      for (const [map, part] of [[this.reg.first, p.first], [this.reg.last, p.last]] as const) {
        for (const w of part?.split(/[\s-]+/) ?? []) {
          const tok = map.get(nameKey(w));
          if (!tok) continue;
          tok.decision = 'mask';
          tok.answered = found = true;
          if (single) tok.ambiguous = tok.local = false;
        }
      }
      // a word the lists protect (Lenkungskreis, a city) gives no name token: what the person typed still wins
      if (found) return 'person';
    }
    if (!this.options.customWords.includes(t)) this.options.customWords = [...this.options.customWords, t];
    return 'word';
  }

  getMasker(): Masker {
    if (!this.masker) {
      const opts: MaskOptions = { groups: this.options.groups, style: this.options.style, customWords: this.options.customWords, neverMask: this.options.neverMask, mark: this.options.markStandIns };
      this.masker = new Masker(this.reg, opts, this.seed, this.options.previous, this.scanner.marks);
    }
    return this.masker;
  }

  /** Masked path: every folder and file name goes through the same masker. Two files can get the same one: savedPath() tells them apart. */
  outPath(path: string): string {
    const m = this.getMasker();
    return path
      .split('/')
      .map((part, i, all) => safePart(m.fileName(part, i < all.length - 1), i < all.length - 1))
      .join('/');
  }

  /** Masked files that failed a check, by input path: Save anyway takes one from here. */
  readonly held = new Map<string, Uint8Array>();
  /** The most bytes held in all: past it, a failed file is only left out. */
  holdTotal = 256 * 1024 * 1024;
  private heldBytes = 0;
  /** Save a file that failed a check into the copy, as it came out of the masker, with the finding as an issue. */
  saveFlagged = false;

  resetWrite(scanned: ReadonlyMap<string, FileResult>) {
    this.held.clear();
    this.heldBytes = 0;
    for (const [path, result] of scanned) this.files.set(path, result);
  }

  /** Where each file is saved, for the masker in use: built again when an answer changes the masker. */
  private saved?: { masker: Masker; byPath: Map<string, string>; taken: OutputPaths };

  /**
   * Where a file is saved: its masked path, with "(2)" when a file before it in input order masks to the
   * same place ("LK_03.pptx" and "LK_09.pptx" can both become "WG_x.pptx"). The preview, the written
   * file and Save anyway all take the name from here, so they show the same one.
   */
  savedPath(path: string): string {
    const masker = this.getMasker();
    if (this.saved?.masker !== masker) {
      this.saved = { masker, byPath: new Map(), taken: new OutputPaths() };
      for (const p of this.files.keys()) this.claim(p);
    }
    return this.saved.byPath.get(path) ?? this.claim(path);
  }

  private claim(path: string): string {
    const { byPath, taken } = this.saved!;
    const out = taken.claim(path, this.outPath(path));
    byPath.set(path, out);
    return out;
  }

  /** Copy files that can't be masked (toCopy) into the copy as they are, so the folder stays complete. */
  copyUnchanged = false;

  /**
   * A file that can't be masked, as it is, at its saved path: only when the user chose copyUnchanged. Its name and
   * folders are masked like every other; its contents are not, and an issue says so. Null when it stays out.
   */
  async copyFile(file: JobFile): Promise<{ path: string; bytes: Uint8Array } | null> {
    const r = this.files.get(file.path);
    if (!this.copyUnchanged || !toCopy(r)) return null;
    let bytes: Uint8Array;
    try {
      bytes = await file.read();
    } catch (e) {
      this.files.set(file.path, { ...r!, reason: 'error', detail: `could not be read again: ${e instanceof Error ? e.message : String(e)}` });
      return null;
    }
    const { reason, detail: _, held: __, ...rest } = r!;
    const outPath = this.savedPath(file.path);
    this.files.set(file.path, { ...rest, status: 'written', handler: 'copy', outPath, replacements: 0, issues: [...r!.issues, { level: 'warn', code: COPIED, message: `Copied unchanged (${reason}): not masked.` }] });
    return { path: outPath, bytes };
  }

  /** Writes one file. Returns null when the file is skipped; the reason is in files.get(path). */
  async writeFile(file: JobFile): Promise<{ path: string; bytes: Uint8Array } | null> {
    if (!toWrite(this.files.get(file.path))) return null;
    return this.record(await this.rewriteFile(file));
  }

  /**
   * Takes the outcome of rewriteFile(), from this job or from a job rebuilt from writeSnapshot() in
   * another worker, and gives the file its output path (savedPath).
   */
  record(outcome: FileOutcome): { path: string; bytes: Uint8Array } | null {
    let r = outcome.result;
    // the user chose to save flagged files: written, and the issue says what the check found
    if (this.saveFlagged && r.status === 'skipped' && r.held && outcome.bytes) {
      const { reason: _, detail, held: __, ...rest } = r;
      r = { ...rest, status: 'written', issues: [...r.issues, { level: 'warn', code: SAVED_FLAGGED, message: detail ?? 'A check after masking flagged this file.' }] };
    }
    if (r.status !== 'written' || !outcome.bytes) {
      if (r.status === 'skipped' && outcome.bytes) {
        const before = this.held.get(r.path)?.length ?? 0;
        if (this.heldBytes - before + outcome.bytes.length <= this.holdTotal) {
          this.held.set(r.path, outcome.bytes);
          this.heldBytes += outcome.bytes.length - before;
        } else {
          if (before) (this.held.delete(r.path), (this.heldBytes -= before));
          r = { ...r, held: false, detail: `${r.detail ?? ''}; not kept for Save anyway: the files kept already take ${Math.round(this.heldBytes / 1048576)} MB` };
        }
      }
      this.files.set(r.path, r);
      return null;
    }
    const { path, ...rest } = r;
    const outPath = this.savedPath(path);
    this.files.set(path, { path, outPath, ...rest });
    return { path: outPath, bytes: outcome.bytes };
  }

  /**
   * Masks one file and checks the result (the handler's verify, masking again changes nothing, the raw
   * sweep of bytes and path), without touching the job's state: safe to run in several workers at once.
   */
  async rewriteFile(file: JobFile): Promise<FileOutcome> {
    const skipped = (reason: SkipReason, detail?: string, issues: FileIssue[] = []): FileOutcome => ({ result: { path: file.path, status: 'skipped', reason, detail, issues } });
    let bytes: Uint8Array;
    try {
      bytes = await file.read();
    } catch (e) {
      // changed on disk since it was chosen (autosave, a sync client): this file is left out, the rest is saved
      return skipped('error', `could not be read again: ${e instanceof Error ? e.message : String(e)}`);
    }
    const h = this.handlers.find(file.path, bytes);
    if (!h) return skipped(...noHandler(file.path));
    const m = this.getMasker();
    const issues: FileIssue[] = [];
    let replacements = 0;
    // pieces the masker left as they were, by everything it reads (Masker.rewrite): masked again in the check
    // below they would change nothing, so the check skips them and looks only at what is new
    const unchanged = new Set<string>();
    // words of names the model marked that stayed as they were, though nothing keeps them
    const unmasked: string[] = [];
    const memo = (seg: Segment) => (seg.text.length <= 4096 ? `${seg.ctx.kind}\u0001${seg.ctx.field ?? ''}\u0001${seg.ctx.valueType ?? ''}\u0001${seg.ctx.limits?.maxLength ? 1 : 0}\u0001${seg.text}` : undefined);
    const rewrite: Rewrite = (seg) => {
      const e = m.rewrite(seg, file.path, unmasked);
      if (e) replacements += e.length;
      else {
        const k = memo(seg);
        if (k !== undefined && unchanged.size < 20_000) unchanged.add(k);
      }
      return e;
    };
    let out: Uint8Array | undefined;
    try {
      out = await h.process(bytes, this.handlers.context(file.path, 'write', rewrite, (i) => issues.push(i)));
      if (issues.some((i) => i.level === 'fail')) throw new SkipFileError('unsafe', issues.find((i) => i.level === 'fail')!.message);
      // every name the model marked is masked, or kept by a list or the user: otherwise the file is held, for the user to see
      if (unmasked.length) throw new SkipFileError('unsafe', `${unmasked.length} ${unmasked.length === 1 ? 'word' : 'words'} flagged by the model could not be replaced (${[...new Set(unmasked)].slice(0, 3).join(', ')}).`);
      const v = await h.verify(out, this.handlers.context(file.path, 'scan', () => undefined, (i) => issues.push(i)));
      if (!v.ok) throw new SkipFileError('unsafe', `check failed: ${v.problems.slice(0, 3).join('; ')}`);
      // idempotence: masking the output again must change nothing
      let left = 0;
      const where: string[] = [];
      await h.process(out, this.handlers.context(file.path, 'scan', (seg) => {
        const k = memo(seg);
        if (k !== undefined && unchanged.has(k)) return undefined;
        const e = m.rewrite(seg, file.path);
        if (e) {
          left += e.length;
          if (where.length < 3) where.push(`${seg.loc}: ${e.map((x) => `${seg.text.slice(x.start, x.end)}→${x.text}`).join(', ')}`);
        }
        return undefined;
      }, () => {}));
      if (left) throw new SkipFileError('unsafe', `${left} replacements did not reach the file (${where.join(', ')})`);
      const found = rawSweep(out, m.sweep);
      const blind = found.find((l) => l.unchecked);
      if (blind) throw new SkipFileError('unsafe', `the final check could not search ${blind.part}: ${blind.unchecked}`);
      if (found.length) throw new SkipFileError('unsafe', `found again in the written file: ${found.length} names (${found.slice(0, 3).map((l) => `${l.text} in ${l.part}`).join(', ')})`);
      // the output path is searched the same way, as words too: a name glued into a folder or file name
      const inPath = nameLeaks(this.outPath(file.path), m.sweep);
      if (inPath.length) throw new SkipFileError('unsafe', `found again in the output path: ${inPath.map((l) => l.text).join(', ')}`);
    } catch (e) {
      const [reason, detail] = reasonOf(e);
      // masked, but a check found something: kept, so the user can save it anyway once they have read what
      if (reason === 'unsafe' && out && out.length <= HOLD_LIMIT) return { result: { ...skipped(reason, detail, issues).result, handler: h.id, replacements, held: true }, bytes: out };
      return skipped(reason, detail, issues);
    }
    return { result: { path: file.path, status: 'written', handler: h.id, issues, replacements }, bytes: out };
  }

  /**
   * What a write worker needs to mask files exactly as this job does: options with the seed in use, and
   * the register with every decision. Plain data for postMessage. Take it after the last answer.
   */
  writeSnapshot(): WriteSnapshot {
    return { options: { ...this.options, seed: this.seed, previousSeed: undefined, customWords: [...this.options.customWords] }, register: this.reg.snapshot(), marks: this.scanner.marks };
  }

  /** A job that only writes, in another worker: rewriteFile() gives the same bytes as the original job's. */
  static fromSnapshot(lex: Lexicon, handlers: HandlerRegistry, s: WriteSnapshot): MaskJob {
    const job = new MaskJob(lex, handlers, s.options, Register.fromSnapshot(lex, s.register));
    for (const [k, m] of s.marks) job.scanner.marks.set(k, m);
    return job;
  }

  restoreData(): RestoreData {
    const entries = this.getMasker().restoreEntries();
    // A follow-up job's key covers the earlier batches too: names this folder does not mention stay in it. What this
    // job decided wins: an earlier entry for the same original, or one whose stand-in means someone else now, is dropped.
    const now = new Set(entries.flatMap((e) => [`${e.type}:${nameKey(e.original)}`, `=${nameKey(e.substitute)}`]));
    const earlier = (this.options.previous ?? []).filter((e) => !now.has(`${e.type}:${nameKey(e.original)}`) && !now.has(`=${nameKey(e.substitute)}`));
    return { format: 'antasar-restore', version: 2, created: new Date().toISOString(), seed: this.seed, style: this.options.style, entries: [...entries, ...earlier] };
  }

  /** Everything found, with what it becomes, most mentioned first: the table behind "See all entries". */
  entries(limit = 3000): Entry[] {
    const m = this.getMasker();
    const out: Entry[] = [];
    const hidden = (t: NameToken) => t.decision === 'keep' && !t.answered;
    // a person as the model marked them: "Steve Canny" is one row, not a first name and a surname
    const paired = new Set<NameToken>();
    const people = new Map<string, number>();
    for (const p of this.reg.pairs.values()) people.set(nameKey(p.last), (people.get(nameKey(p.last)) ?? 0) + 1);
    for (const [key, p] of this.reg.pairs) {
      // "Wolf Sabine" in a file name is Sabine Wolf: one row, as the masker gives it one stand-in
      const rev = this.reg.pairs.get(`${nameKey(p.last)}|${nameKey(p.first)}`);
      if (rev && rev !== p && (rev.mentions > p.mentions || (rev.mentions === p.mentions && nameKey(rev.first) < nameKey(p.first)))) continue;
      const first = this.reg.first.get(nameKey(p.first));
      const ts = [first, ...pairKeys(p, 'last').map((k) => this.reg.last.get(k))].filter((t): t is NameToken => !!t);
      // a name on the never-mask list, or one the user kept before (neverMask)
      if (!first || ts.every(hidden)) continue;
      ts.forEach((t) => paired.add(t));
      const text = `${first.text} ${p.lastFull}`;
      // a surname only this person has counts for them where it stands alone too ("Okonkwo meldet sich"); a shared one does not
      const last = people.get(nameKey(p.last)) === 1 ? this.reg.last.get(nameKey(p.last)) : undefined;
      out.push({ key: `pair:${key}`, kind: 'person', text, substitute: p.decision === 'keep' ? text : m.maskText(text), mentions: last?.mentions ?? p.mentions, files: last?.files.size ?? p.files.size, decision: p.decision });
    }
    // a name the model marked on its own: "Ritterwald", "Steve"
    for (const [kind, map] of [['last', this.reg.last], ['first', this.reg.first]] as const) {
      for (const t of map.values()) {
        if (hidden(t) || paired.has(t)) continue;
        out.push({ key: `${kind}:${t.key}`, kind: 'person', text: t.text, substitute: t.decision === 'keep' ? t.text : m.maskText(t.text), mentions: t.mentions, files: t.files.size, decision: t.decision });
      }
    }
    for (const o of this.reg.orgs.values()) {
      if (o.decision === 'keep' && !o.answered) continue;
      out.push({ key: `org:${o.key}`, kind: 'org', text: o.name, substitute: o.decision === 'keep' ? o.name : m.maskText(o.name), mentions: o.mentions, files: o.files.size, decision: o.decision });
    }
    return out.sort((a, b) => b.mentions - a.mentions).slice(0, limit);
  }

  /** What happens to each kind of data, with one real example: the review screen's overview. */
  overview(): { kind: string; count: number; before?: string; after?: string }[] {
    const m = this.getMasker();
    const g = this.options.groups;
    const lits = [...this.reg.literals.values()].filter((l) => l.decision !== 'keep');
    const ofType = (...t: string[]) => lits.filter((l) => t.includes(l.type));
    // an example that shows the change; none when nothing of that kind changes
    const ex = (list: string[]) => {
      for (const s of list.slice(0, 50)) {
        const after = s && m.maskText(s);
        if (s && after !== s) return { before: s, after };
      }
      return {};
    };
    const out: { kind: string; count: number; before?: string; after?: string }[] = [];
    if (g.person) {
      // the most mentioned pair that changes
      let pair = {};
      for (const p of [...this.reg.pairs.values()].sort((a, b) => b.mentions - a.mentions)) {
        const before = `${p.first} ${p.last}`;
        const after = m.maskText(before);
        if (after === before) continue;
        pair = { before, after };
        break;
      }
      out.push({ kind: 'people', count: this.reg.peopleCount(), ...pair });
      out.push({ kind: 'emails', count: ofType('email').length, ...ex(ofType('email').map((l) => l.text)) });
      out.push({ kind: 'dates', count: ofType('date').length });
      out.push({ kind: 'phones', count: ofType('phone').length, ...ex(ofType('phone').map((l) => l.text)) });
    }
    if (g.org) {
      const orgs = this.reg.activeOrgs();
      out.push({ kind: 'companies', count: orgs.length, ...ex(orgs.map((o) => o.name)) });
    }
    if (g.ids || g.person) out.push({ kind: 'links', count: ofType('link').length });
    if (g.address) out.push({ kind: 'addresses', count: ofType('address').length, ...ex(ofType('address').map((l) => l.text)) });
    if (g.ids) out.push({ kind: 'ids', count: ofType('iban', 'id', 'secret').length, ...ex(ofType('iban', 'id', 'secret').map((l) => l.text)) });
    const custom = this.options.customWords.filter(Boolean);
    if (custom.length) out.push({ kind: 'words', count: custom.length, ...ex(custom) });
    return out.filter((r) => r.count > 0);
  }

  /** One file's text before and after, segment by segment, without writing anything. */
  async preview(file: JobFile, maxChars = 30_000): Promise<{ outPath: string; segments: PreviewSegment[]; more: boolean }> {
    const bytes = await file.read();
    const h = this.handlers.find(file.path, bytes);
    const m = this.getMasker();
    const segments: PreviewSegment[] = [];
    let chars = 0;
    let more = false;
    if (h) {
      await h.process(bytes, this.handlers.context(file.path, 'scan', (seg) => {
        if (seg.ctx.kind === 'file-name' || !seg.text.trim()) return undefined;
        if (chars > maxChars) return void (more = true);
        chars += seg.text.length;
        segments.push({ text: seg.text, edits: m.rewrite(seg, file.path) ?? [], kind: seg.ctx.kind, field: seg.ctx.field, record: seg.ctx.record, loc: seg.loc });
        return undefined;
      }, () => {}));
    }
    return { outPath: this.savedPath(file.path), segments, more };
  }

  summary() {
    const all = [...this.files.values()];
    const by = (s: FileResult['status']) => all.filter((f) => f.status === s).length;
    const reasons: Record<string, number> = {};
    for (const f of all) if (f.status === 'skipped') reasons[f.reason ?? 'error'] = (reasons[f.reason ?? 'error'] ?? 0) + 1;
    return {
      files: all.length,
      written: by('written'),
      skipped: by('skipped'),
      reasons,
      replacements: all.reduce((n, f) => n + (f.replacements ?? 0), 0),
      people: this.reg.peopleCount(),
      firstNames: this.reg.activeTokens('first').length,
      surnames: this.reg.activeTokens('last').length,
      companies: this.reg.activeOrgs().length,
      literals: [...this.reg.literals.values()].reduce<Record<string, number>>((acc, l) => ((acc[l.type] = (acc[l.type] ?? 0) + 1), acc), {}),
    };
  }
}

function randomSeed(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
}

