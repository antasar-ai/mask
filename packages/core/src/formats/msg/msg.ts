// Outlook messages (.msg, [MS-OXMSG]): a compound file with one storage per message, recipient and attachment.
// Every property is handled by policy:
//  - string properties (PT_UNICODE, PT_STRING8, multi-valued): rewritten. Names and addresses of sender,
//    representing, received-by and recipients as 'mail-header' (X500 addresses: the CN user part), subjects as
//    'subject', creator and last modifier as 'metadata', attachment names as 'file-name', message ids by id,
//    PR_TRANSPORT_MESSAGE_HEADERS with the .eml header policy, everything else as 'text' (field = property tag)
//  - bodies: plain (blank-line blocks), HTML (binary in the message code page, or string) and compressed RTF
//    (decompressed, rewritten, recompressed). When a body changes the RTF sync properties are removed and
//    PR_RTF_IN_SYNC stays as it was (all bodies carry the same edits); an unreadable RTF body is dropped.
//  - binary properties that embed addresses (entry ids, search keys, ...) are dropped, stream and entry;
//    other binaries are dropped when they contain an address, else copied
//  - attachments: data through ctx.recurse (images copied, text segmented here, anything else fails the file),
//    embedded messages recurse into this handler, OLE objects fail the file
//  - named property mapping: copied; named internet headers that the .eml policy drops are dropped
// Property streams get new sizes for every changed value; header layouts are kept. A file without changes is
// returned byte-identical; otherwise the compound file is written anew.

import * as CFB from 'cfb';
import type { Edit, FileIssue, FormatHandler, HandlerContext, SegmentContext, SegmentKind, VerifyResult } from '../../types.ts';
import { SkipFileError, UnsupportedPartError } from '../../types.ts';
import { concatBytes, decodeBytes, encodeString, extOf, sameBytes, startsWithBytes } from '../encoding.ts';
import { parseEntity } from '../eml.ts';
import { writeCfb, type CfbEntry } from './cfb-write.ts';
import {
  binaryToBytes,
  bytesToBinary,
  codePageToCharset,
  decodeCharset,
  encodeCharset,
  fromUtf16le,
  isKnownCharset,
  normCharset,
  utf16le,
} from './charset.ts';
import { htmlToText, rewriteHtml, sniffHtmlCharset } from './html-text.ts';
import { compressRtf, decompressRtf } from './lzfu.ts';
import { headerPolicy, joinHeaders, rewriteHeaderFields, splitHeaders, unicodeRaw, applyAll } from './mime-headers.ts';
import {
  MV_FLAG,
  PT_BINARY,
  PT_OBJECT,
  PT_STRING8,
  PT_UNICODE,
  type PropEntry,
  type PropStream,
  boolValue,
  findEntry,
  headerSizeFor,
  isVariable,
  longValue,
  parseProps,
  propId,
  propType,
  serializeProps,
  setU32,
  streamName,
  tagHex,
  u32,
} from './props.ts';
import { checkRtf, rewriteRtf, rtfText } from './rtf.ts';
import { applyNodeEdits, nodeEdits, plainTextBlocks } from './text-map.ts';

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const PROPS = '__properties_version1.0';
const NAMEID = '__nameid_version1.0';
const EMBEDDED = '__substg1.0_3701000D';
const MAX_DEPTH = 8;

// ---- policy tables ------------------------------------------------------------------------------------------

type Role =
  | { k: 'seg'; kind: SegmentKind; field?: string; record?: string }
  | { k: 'list'; field: string }
  | { k: 'addr'; field: string; record: string }
  | { k: 'msgid'; field: string }
  | { k: 'headers' }
  | { k: 'body' }
  | { k: 'html' }
  | { k: 'skip' };

const MESSAGE_ROLES: Record<number, Role> = {
  0x0c1a: { k: 'seg', kind: 'mail-header', field: 'From', record: 'sender' },
  0x0c1f: { k: 'addr', field: 'From', record: 'sender' },
  0x5d01: { k: 'addr', field: 'From', record: 'sender' },
  0x0042: { k: 'seg', kind: 'mail-header', field: 'From', record: 'sent-representing' },
  0x0065: { k: 'addr', field: 'From', record: 'sent-representing' },
  0x5d02: { k: 'addr', field: 'From', record: 'sent-representing' },
  0x0e04: { k: 'list', field: 'To' },
  0x0e03: { k: 'list', field: 'Cc' },
  0x0e02: { k: 'list', field: 'Bcc' },
  0x0050: { k: 'list', field: 'Reply-To' },
  0x0037: { k: 'seg', kind: 'subject', field: 'Subject' },
  0x0e1d: { k: 'seg', kind: 'subject', field: 'Subject' },
  0x0070: { k: 'seg', kind: 'subject', field: 'Thread-Topic' },
  0x0049: { k: 'seg', kind: 'subject', field: 'Subject' },
  0x0040: { k: 'seg', kind: 'mail-header', field: 'Received-By', record: 'received-by' },
  0x0076: { k: 'addr', field: 'Received-By', record: 'received-by' },
  0x5d07: { k: 'addr', field: 'Received-By', record: 'received-by' },
  0x0044: { k: 'seg', kind: 'mail-header', field: 'Received-By', record: 'rcvd-representing' },
  0x0078: { k: 'addr', field: 'Received-By', record: 'rcvd-representing' }, // an address or an Exchange DN (/O=.../CN=KJANA)
  0x5d08: { k: 'addr', field: 'Received-By', record: 'rcvd-representing' },
  0x005a: { k: 'seg', kind: 'mail-header', field: 'From', record: 'original-sender' },
  0x0067: { k: 'addr', field: 'From', record: 'original-sender' },
  0x005d: { k: 'seg', kind: 'mail-header', field: 'From', record: 'original-sent-representing' },
  0x0069: { k: 'addr', field: 'From', record: 'original-sent-representing' },
  0x004d: { k: 'seg', kind: 'mail-header', field: 'From', record: 'original-author' },
  0x0074: { k: 'list', field: 'To' },
  0x0073: { k: 'list', field: 'Cc' },
  0x0072: { k: 'list', field: 'Bcc' },
  0x3ff8: { k: 'seg', kind: 'metadata', field: 'creator' },
  0x3ffa: { k: 'seg', kind: 'metadata', field: 'last-modifier' },
  0x1035: { k: 'msgid', field: 'Message-ID' },
  0x1042: { k: 'msgid', field: 'In-Reply-To' },
  0x1039: { k: 'msgid', field: 'References' },
  0x007d: { k: 'headers' },
  0x1000: { k: 'body' },
  0x1013: { k: 'html' },
  0x001a: { k: 'skip' },
  0x0c1e: { k: 'skip' },
  0x0064: { k: 'skip' },
  0x0075: { k: 'skip' },
  0x0077: { k: 'skip' }, // address types: SMTP, EX
  0x0066: { k: 'skip' },
};
/** Reading order inside a message: envelope first, bodies last. */
const MESSAGE_ORDER = [
  0x0c1a, 0x0c1f, 0x5d01, 0x0042, 0x0065, 0x5d02, 0x0e04, 0x0e03, 0x0e02, 0x0050, 0x0037, 0x003d, 0x0e1d, 0x0070, 0x0049,
  0x1035, 0x1042, 0x1039, 0x0040, 0x0076, 0x5d07, 0x0044, 0x0077, 0x5d08,
];
const BODY_IDS = new Set([0x1000, 0x1013, 0x1009]);

const RECIP_NAME = new Set([0x3001, 0x5ff6, 0x3a20]);
const RECIP_ADDR = new Set([0x3003, 0x39fe, 0x3a00]);
const ATTACH_NAME = new Set([0x3707, 0x3704, 0x3001, 0x370d, 0x3708]);

/** Binary properties that hold entry ids, search keys or address lists. */
const DROP_BINARY = new Set([
  0x0047, // submission id: c=DE;a= ;p=<organisation>;l=<server>-...
  0x0fff, 0x300b, 0x0ff9, 0x0ff6, 0x0ff8, 0x0ffa, 0x0ffb, 0x0e09, 0x0e0a, 0x0c19, 0x0c1d, 0x003b, 0x0041, 0x003f, 0x0051,
  0x0043, 0x0052, 0x0046, 0x0053, 0x0045, 0x0054, 0x004f, 0x004c, 0x0056, 0x005b, 0x005c, 0x005e, 0x005f, 0x3a12, 0x3ff9,
  0x3ffb, 0x0031, 0x0025, 0x007f, 0x0e27, 0x5ff7, 0x3010, 0x65e0, 0x65e1, 0x0e34, 0x3416, 0x0e33, 0x5ff5,
]);
/** Binary properties known to be inert. */
const COPY_BINARY = new Set([0x0071, 0x65e2, 0x65e3, 0x3013, 0x3709, 0x3702, 0x370a, 0x0e58, 0x0e59, 0x0e5c, 0x7fff]);
/** RTF sync properties, stale once a body changes. */
const SYNC_IDS = new Set([0x1006, 0x1007, 0x1008, 0x1010, 0x1011]);

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'tif', 'tiff', 'emf', 'wmf', 'webp', 'heic', 'ico', 'svg']);
const TEXT_EXT = new Set(['txt', 'text', 'log', 'md', 'csv', 'tsv', 'ics', 'vcs', 'vcf', 'json', 'xml', 'htm', 'html']);

const PS_INTERNET_HEADERS = '8603020000000000c000000000000046';

// ---- compound file access -----------------------------------------------------------------------------------

interface Tree {
  cfb: CFB.CFB$Container;
  /** Relative path (storages end with '/') to entry. */
  entries: Map<string, CFB.CFB$Entry>;
  /** Storage path to its child names. */
  kids: Map<string, { streams: string[]; storages: string[] }>;
}

function openTree(input: Uint8Array): Tree {
  let cfb: CFB.CFB$Container;
  try {
    cfb = CFB.parse(input);
  } catch (e) {
    throw new SkipFileError('corrupt', `The compound file cannot be read: ${(e as Error).message}`);
  }
  const rootPath = cfb.FullPaths[0] ?? 'Root Entry/';
  const entries = new Map<string, CFB.CFB$Entry>();
  const kids = new Map<string, { streams: string[]; storages: string[] }>([['', { streams: [], storages: [] }]]);
  cfb.FullPaths.forEach((full, k) => {
    if (k === 0) return;
    const e = cfb.FileIndex[k]!;
    // unused directory slots (type 0, no name) are listed by the cfb library; they are not parts
    if ((e.type !== 1 && e.type !== 2) || !e.name) return;
    // names compare without case in a compound file; some writers use lower-case hex in property streams
    const rel = (full.startsWith(rootPath) ? full.slice(rootPath.length) : full).replace(/(__substg1\.0_|__attach_version1\.0_#|__recip_version1\.0_#)([0-9A-Fa-f]{8})/g, (_m, a: string, h: string) => a + h.toUpperCase());
    const isStorage = rel.endsWith('/');
    entries.set(rel, e);
    const trimmed = isStorage ? rel.slice(0, -1) : rel;
    const slash = trimmed.lastIndexOf('/');
    const parent = slash < 0 ? '' : trimmed.slice(0, slash + 1);
    const name = trimmed.slice(slash + 1);
    let p = kids.get(parent);
    if (!p) kids.set(parent, (p = { streams: [], storages: [] }));
    if (isStorage) {
      p.storages.push(name);
      if (!kids.has(rel)) kids.set(rel, { streams: [], storages: [] });
    } else if (e.type === 2) p.streams.push(name);
  });
  return { cfb, entries, kids };
}

function contentOf(e: CFB.CFB$Entry | undefined): Uint8Array {
  if (!e || !e.content) return new Uint8Array(0);
  const c = e.content as Uint8Array | number[];
  const u = c instanceof Uint8Array ? c : Uint8Array.from(c);
  return u.subarray(0, e.size ?? u.length);
}

// ---- the job ------------------------------------------------------------------------------------------------

interface MessageState {
  path: string;
  ps: PropStream;
  propsPath: string;
  psChanged: boolean;
  charset: string;
  unicodeCapable: boolean;
  bodyChanged: boolean;
  rtfDropped: boolean;
}

class Job {
  readonly ctx: HandlerContext;
  readonly tree: Tree;
  readonly write: boolean;
  readonly content = new Map<string, Uint8Array>();
  readonly deleted = new Set<string>();
  readonly props = new Map<string, PropStream>();
  /** Named property id -> name (string-named) and property set GUID. */
  readonly named = new Map<number, { name?: string; lid?: number; guid: string }>();
  changed = false;

  constructor(ctx: HandlerContext, tree: Tree) {
    this.ctx = ctx;
    this.tree = tree;
    this.write = ctx.mode === 'write';
  }

  read(path: string): Uint8Array {
    return this.content.get(path) ?? contentOf(this.tree.entries.get(path));
  }

  has(path: string): boolean {
    return !this.deleted.has(path) && (this.content.has(path) || this.tree.entries.has(path));
  }

  set(path: string, bytes: Uint8Array): void {
    this.content.set(path, bytes);
    this.deleted.delete(path);
    this.changed = true;
  }

  del(path: string): void {
    if (!this.has(path)) return;
    this.deleted.add(path);
    this.content.delete(path);
    this.changed = true;
  }

  issue(level: FileIssue['level'], code: string, message: string, part?: string): void {
    const i: FileIssue = { level, code, message };
    if (part) i.part = part;
    this.ctx.issue(i);
  }

  seg(text: string, loc: string, ctx: SegmentContext): Edit[] | undefined {
    if (!/\S/.test(text)) return undefined;
    const edits = this.ctx.rewrite({ text, loc, ctx });
    return edits && edits.length && this.write ? edits : undefined;
  }
}

// ---- strings ------------------------------------------------------------------------------------------------

interface StringValue {
  text: string;
  /** Trailing NUL bytes of the stream, kept on write. */
  tail: Uint8Array;
  unicode: boolean;
}

function readString(bytes: Uint8Array, unicode: boolean, charset: string): StringValue {
  let end = bytes.length;
  if (unicode) {
    end &= ~1;
    while (end >= 2 && bytes[end - 1] === 0 && bytes[end - 2] === 0) end -= 2;
    return { text: fromUtf16le(bytes.subarray(0, end)), tail: bytes.slice(end), unicode };
  }
  while (end >= 1 && bytes[end - 1] === 0) end--;
  return { text: decodeCharset(bytes.subarray(0, end), charset), tail: bytes.slice(end), unicode };
}

function limitsFor(sv: StringValue, charset: string): SegmentContext['limits'] | undefined {
  if (sv.unicode) return undefined;
  const cs = normCharset(charset);
  return cs === 'windows-1252' || cs === 'iso-8859-1' || cs === 'iso-8859-15' ? { charset: 'cp1252' } : cs === 'utf-8' ? undefined : { charset: 'ascii' };
}

/** Sets a variable-size property's size field after its stream changed. */
function setSize(e: PropEntry | undefined, oldLen: number, newLen: number, term: number): void {
  if (!e) return;
  const old = u32(e.value);
  const extra = old - oldLen;
  setU32(e.value, 0, newLen + (extra >= 0 && extra <= 2 ? extra : term));
}

// ---- segments of one string value ---------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
  kind: SegmentKind;
  field?: string;
  record?: string;
  suffix: string;
  sanitize?: (s: string) => string;
}

/** Calls rewrite for spans of a value; returns the new value or undefined. */
function rewriteSpans(job: Job, value: string, spans: readonly Span[], loc: string, limits?: SegmentContext['limits']): string | undefined {
  const reps: { start: number; end: number; text: string }[] = [];
  for (const s of spans) {
    const text = value.slice(s.start, s.end);
    const ctx: SegmentContext = { kind: s.kind };
    if (s.field) ctx.field = s.field;
    if (s.record) ctx.record = s.record;
    if (limits) ctx.limits = limits;
    const edits = job.seg(text, loc + s.suffix, ctx);
    if (edits) {
      let nt = applyAll(text, edits);
      if (s.sanitize) nt = s.sanitize(nt);
      reps.push({ start: s.start, end: s.end, text: nt });
    }
  }
  if (!reps.length) return undefined;
  let out = value;
  for (const r of reps.sort((a, b) => b.start - a.start)) out = out.slice(0, r.start) + r.text + out.slice(r.end);
  return out === value ? undefined : out;
}

function trimmedSpan(value: string, start: number, end: number): [number, number] {
  while (start < end && /\s/.test(value[start]!)) start++;
  while (end > start && /\s/.test(value[end - 1]!)) end--;
  return [start, end];
}

/** An address value: SMTP address as a whole, X500 DN by its O and CN parts. */
function addressSpans(value: string, field: string, record: string): Span[] {
  if (!/^\s*\/o=/i.test(value)) {
    const [s, e] = trimmedSpan(value, 0, value.length);
    return s < e ? [{ start: s, end: e, kind: 'mail-header', field, record, suffix: '' }] : [];
  }
  const spans: Span[] = [];
  const clean = (s: string) => s.replace(/\//g, '-');
  const o = /\/o=([^/]*)/i.exec(value);
  if (o && o[1]) spans.push({ start: o.index + 3, end: o.index + 3 + o[1].length, kind: 'text', field: 'X500-O', suffix: '#o', sanitize: clean });
  const lower = value.toLowerCase();
  const cn = lower.lastIndexOf('/cn=');
  if (cn >= 0) {
    let s = cn + 4;
    let e = value.indexOf('/', s);
    if (e < 0) e = value.length;
    const g = /^[0-9a-f]{32}-/i.exec(value.slice(s, e));
    if (g) s += g[0].length;
    [s, e] = trimmedSpan(value, s, e);
    if (s < e && !/^[0-9a-f]{32}$/i.test(value.slice(s, e))) spans.push({ start: s, end: e, kind: 'mail-header', field, record, suffix: '#cn', sanitize: clean });
  }
  return spans;
}

function listSpans(value: string, field: string): Span[] {
  const spans: Span[] = [];
  let at = 0;
  let k = 0;
  for (const piece of value.split(';')) {
    const [s, e] = trimmedSpan(value, at, at + piece.length);
    if (s < e) spans.push({ start: s, end: e, kind: 'mail-header', field, suffix: `#${k++}` });
    at += piece.length + 1;
  }
  return spans;
}

function msgidSpans(value: string, field: string): Span[] {
  const spans: Span[] = [];
  let k = 0;
  for (const m of value.matchAll(/<([^<>]*)>/g)) {
    spans.push({ start: m.index + 1, end: m.index + 1 + m[1]!.length, kind: 'text', field, suffix: `#${k++}`, sanitize: (s) => s.replace(/\s+/g, '-').replace(/[<>]/g, '') });
  }
  if (!spans.length) {
    const [s, e] = trimmedSpan(value, 0, value.length);
    if (s < e) spans.push({ start: s, end: e, kind: 'text', field, suffix: '' });
  }
  return spans;
}

// ---- message walk -------------------------------------------------------------------------------------------

/** Everything about one property of a storage: its entry and the streams that hold it. */
interface PropItem {
  tag: number;
  entry?: PropEntry;
  stream?: string; // relative path of the main stream
  values: string[]; // multi-valued value streams, in index order
}

function collectProps(job: Job, path: string, ps: PropStream | undefined, isMessage: boolean): { items: PropItem[]; storages: string[] } {
  const kids = job.tree.kids.get(path) ?? { streams: [], storages: [] };
  const items = new Map<number, PropItem>();
  const item = (tag: number) => {
    let it = items.get(tag);
    if (!it) items.set(tag, (it = { tag, values: [] }));
    return it;
  };
  for (const e of ps?.entries ?? []) item(e.tag).entry = e;
  for (const name of kids.streams) {
    if (name === PROPS) continue;
    let m = /^__substg1\.0_([0-9A-Fa-f]{8})$/.exec(name);
    if (m) {
      item(parseInt(m[1]!, 16) >>> 0).stream = path + name;
      continue;
    }
    m = /^__substg1\.0_([0-9A-Fa-f]{8})-([0-9A-Fa-f]{8})$/.exec(name);
    if (m) {
      const it = item(parseInt(m[1]!, 16) >>> 0);
      it.values[parseInt(m[2]!, 16)] = path + name;
      continue;
    }
    if (name === '\u0001Sh33tJ5' || name === '\u0005SummaryInformation' || name === '\u0005DocumentSummaryInformation' || /^Olk10SideProps_[0-9A-Fa-f]{4}$/.test(name)) {
      // marker and cache streams; Olk10SideProps caches store-provider data (paths, ids)
      job.del(path + name);
      continue;
    }
    if (name === '\u0001CompObj') continue;
    throw new UnsupportedPartError(path + name, 'unknown stream in an Outlook message');
  }
  const storages: string[] = [];
  for (const name of kids.storages) {
    if (/^__recip_version1\.0_#[0-9A-Fa-f]{8}$/.test(name) || /^__attach_version1\.0_#[0-9A-Fa-f]{8}$/.test(name)) {
      if (!isMessage) throw new UnsupportedPartError(path + name + '/');
      storages.push(name);
    } else if (name === NAMEID && path === '') {
      continue;
    } else if (name === EMBEDDED && !isMessage) {
      storages.push(name);
    } else throw new UnsupportedPartError(path + name + '/', 'unknown storage in an Outlook message');
  }
  return { items: [...items.values()].filter((it) => it.stream || it.values.length || it.entry), storages: storages.sort() };
}

function fieldFor(job: Job, tag: number): string {
  const id = propId(tag);
  if (id >= 0x8000) {
    const n = job.named.get(id);
    if (n?.name) return `named:${n.name}`;
    if (n?.lid !== undefined) return `named:0x${n.lid.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return `0x${tagHex(tag)}`;
}

async function processMessage(job: Job, path: string, depth: number, parentCharset?: string): Promise<void> {
  if (depth > MAX_DEPTH) throw new SkipFileError('nested too deeply', 'Embedded messages are nested too deeply');
  const propsPath = path + PROPS;
  if (!job.tree.entries.has(propsPath)) {
    if (path === '') throw new SkipFileError('not an Outlook message', 'The compound file has no Outlook property stream');
    throw new UnsupportedPartError(path, 'embedded storage without a property stream');
  }
  const raw = job.read(propsPath);
  const ps = parseProps(raw, headerSizeFor(raw.length, path === '' ? 32 : 24));
  const charset = messageCharset(ps, parentCharset);
  const st: MessageState = { path, ps, propsPath, psChanged: false, charset, unicodeCapable: true, bodyChanged: false, rtfDropped: false };
  const cls = (() => {
    const it = findEntry(ps, 0x001a001f) ?? findEntry(ps, 0x001a001e);
    if (!it) return '';
    const p = path + streamName(it.tag);
    return job.has(p) ? readString(job.read(p), propType(it.tag) === PT_UNICODE, charset).text : '';
  })();
  if (/^IPM\.Note\.SMIME(?!\.MultipartSigned)/i.test(cls)) throw new SkipFileError('encrypted', 'The message is S/MIME encrypted');
  if (/^IPM\.Note\.SMIME\.MultipartSigned/i.test(cls)) throw new SkipFileError('signed', 'S/MIME signed messages are not supported');

  const { items, storages } = collectProps(job, path, ps, true);
  const recips = storages.filter((s) => s.startsWith('__recip'));
  const attachs = storages.filter((s) => s.startsWith('__attach'));

  const byId = (id: number) => items.filter((it) => propId(it.tag) === id);
  const done = new Set<PropItem>();
  const run = async (it: PropItem, role?: Role) => {
    if (done.has(it)) return;
    done.add(it);
    await processProp(job, st, it, role ?? roleFor(job, it.tag, 'message'), 'message');
  };
  for (const id of MESSAGE_ORDER) for (const it of byId(id)) await run(it);
  for (const r of recips) await processRecipient(job, st, path + r + '/');
  for (const it of byId(0x007d)) await run(it);
  // other properties in tag order, bodies last
  const rest = items.filter((it) => !done.has(it) && !BODY_IDS.has(propId(it.tag))).sort((a, b) => a.tag - b.tag);
  for (const it of rest) await run(it);
  for (const id of [0x1000, 0x1013, 0x1009]) for (const it of byId(id)) await run(it);
  for (const a of attachs) await processAttachment(job, st, path + a + '/', depth);

  if (job.write && (st.bodyChanged || st.rtfDropped)) {
    for (const it of items) {
      if (!SYNC_IDS.has(propId(it.tag))) continue;
      dropItem(job, st.ps, it);
      st.psChanged = true;
    }
  }
  if (job.write && st.rtfDropped) {
    const sync = findEntry(st.ps, 0x0e1f000b);
    if (sync && (sync.value[0] || sync.value[1])) {
      sync.value.fill(0, 0, 8);
      st.psChanged = true;
    }
  }
  if (st.psChanged) {
    job.props.set(propsPath, st.ps);
    job.changed = true;
  }
}

function roleFor(job: Job, tag: number, level: 'message' | 'recipient' | 'attachment', field?: string, record?: string): Role {
  const id = propId(tag);
  if (level === 'message') {
    const r = MESSAGE_ROLES[id];
    if (r) return r;
  } else if (level === 'recipient') {
    if (RECIP_NAME.has(id)) return { k: 'seg', kind: 'mail-header', field: field!, record: record! };
    if (RECIP_ADDR.has(id)) return { k: 'addr', field: field!, record: record! };
    if (id === 0x3002) return { k: 'skip' };
  } else {
    if (ATTACH_NAME.has(id)) return { k: 'seg', kind: 'file-name', field: fieldFor(job, tag), record: record! };
    if (id === 0x370e) return { k: 'skip' };
  }
  return { k: 'seg', kind: 'text', field: fieldFor(job, tag) };
}

function dropItem(job: Job, ps: PropStream, it: PropItem): void {
  if (it.stream) job.del(it.stream);
  for (const v of it.values) if (v) job.del(v);
  const k = ps.entries.findIndex((e) => e.tag === it.tag);
  if (k >= 0) ps.entries.splice(k, 1);
}

const MV_FIXED = new Set([0x0002, 0x0003, 0x0004, 0x0005, 0x0006, 0x0007, 0x000a, 0x000b, 0x0014, 0x0040]);

/** True when bytes contain something that looks like a mail address or an Exchange DN, in ASCII or UTF-16. */
function looksAddressBearing(bytes: Uint8Array): boolean {
  const ascii = bytesToBinary(bytes);
  const re = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+|\/o=[^/\x00]{1,64}\/ou=|SMTP:[^\x00]{3}|EX:\/o=/i;
  if (re.test(ascii)) return true;
  let u = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) u += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
  if (re.test(u)) return true;
  // odd alignment
  u = '';
  for (let i = 1; i + 1 < bytes.length; i += 2) u += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
  return re.test(u);
}

async function processProp(job: Job, st: MessageState, it: PropItem, role: Role, level: string): Promise<void> {
  const type = propType(it.tag);
  const id = propId(it.tag);
  const base = type & ~MV_FLAG;
  const loc = it.stream ?? `${st.path}${streamName(it.tag)}`;
  if (!isVariable(type)) return; // fixed-size values are copied
  if (type === PT_OBJECT) {
    if (it.stream) throw new UnsupportedPartError(it.stream, 'object property stored as a stream');
    return; // storages are handled by their owner
  }
  // named internet headers dropped by the header policy
  if (id >= 0x8000) {
    const n = job.named.get(id);
    const policy = n?.name && n.guid === PS_INTERNET_HEADERS ? headerPolicy(n.name) : undefined;
    if (policy === 'drop') {
      if (job.write) {
        dropItem(job, st.ps, it);
        st.psChanged = true;
      }
      return;
    }
    if (policy === 'keep') return; // as in the transport headers: X-MimeOLE, MIME-Version, ...
  }
  if (base === PT_BINARY || base === 0x00fb || base === 0x00fd || base === 0x00fe) {
    await processBinary(job, st, it, level);
    return;
  }
  if (base === 0x0048) return; // GUIDs
  if (type & MV_FLAG && MV_FIXED.has(base)) return; // multi-valued numbers, times and booleans are copied
  if (base !== PT_UNICODE && base !== PT_STRING8) throw new UnsupportedPartError(loc, `property type 0x${type.toString(16)}`);
  const unicode = base === PT_UNICODE;
  if (type & MV_FLAG) {
    await processMultiString(job, st, it, unicode);
    return;
  }
  if (!it.stream || !job.has(it.stream)) return;
  if (role.k === 'skip') return;
  const bytes = job.read(it.stream);
  const sv = readString(bytes, unicode, st.charset);
  const limits = limitsFor(sv, st.charset);
  const recBase = st.path || 'message/';
  let nt: string | undefined;
  switch (role.k) {
    case 'seg': {
      const ctx: SegmentContext = { kind: role.kind };
      if (role.field) ctx.field = role.field;
      if (role.record) ctx.record = level === 'message' ? recBase + role.record : role.record;
      if (limits) ctx.limits = limits;
      const edits = job.seg(sv.text, loc, ctx);
      if (edits) nt = applyAll(sv.text, edits);
      break;
    }
    case 'addr':
      nt = rewriteSpans(job, sv.text, addressSpans(sv.text, role.field, level === 'message' ? recBase + role.record : role.record), loc, limits);
      break;
    case 'list':
      nt = rewriteSpans(job, sv.text, listSpans(sv.text, role.field), loc, limits);
      break;
    case 'msgid':
      nt = rewriteSpans(job, sv.text, msgidSpans(sv.text, role.field), loc, limits);
      break;
    case 'headers':
      nt = rewriteTransportHeaders(job, sv.text, loc);
      break;
    case 'body': {
      const all: Edit[] = [];
      plainTextBlocks(sv.text).forEach((b, k) => {
        const ctx: SegmentContext = { kind: 'paragraph' };
        if (limits) ctx.limits = limits;
        const edits = job.seg(b.text, `${loc}#p${k}`, ctx);
        if (edits) for (const e of nodeEdits(b, edits).get(0) ?? []) all.push(e);
      });
      if (all.length) nt = applyNodeEdits(sv.text, all.sort((a, b) => a.start - b.start));
      if (nt !== undefined) st.bodyChanged = true;
      break;
    }
    case 'html': {
      nt = rewriteHtml(sv.text, { loc, rewrite: job.ctx.rewrite, canEncode: (ch) => sv.unicode || encodeCharset(ch, st.charset) !== null });
      if (nt !== undefined) st.bodyChanged = true;
      break;
    }
  }
  if (nt === undefined || nt === sv.text || !job.write) return;
  writeString(job, st, it, sv, nt);
}

function writeString(job: Job, st: MessageState, it: PropItem, sv: StringValue, text: string): void {
  const oldLen = job.read(it.stream!).length;
  let bytes: Uint8Array | null = sv.unicode ? utf16le(text) : encodeCharset(text, st.charset);
  if (!bytes) {
    // the code page cannot hold the new text: store the property as PT_UNICODE
    const newTag = ((it.tag & 0xffff0000) | PT_UNICODE) >>> 0;
    const newPath = st.path + streamName(newTag);
    const ub = utf16le(text);
    const tail = new Uint8Array(sv.tail.length ? 2 : 0);
    job.del(it.stream!);
    job.set(newPath, concatBytes([ub, tail]));
    const e = it.entry;
    if (e) {
      e.tag = newTag;
      setU32(e.value, 0, ub.length + 2);
      st.psChanged = true;
    }
    it.stream = newPath;
    it.tag = newTag;
    return;
  }
  bytes = concatBytes([bytes, sv.tail]);
  job.set(it.stream!, bytes);
  if (it.entry) {
    setSize(it.entry, oldLen, bytes.length, sv.unicode ? 2 : 1);
    st.psChanged = true;
  }
}

async function processMultiString(job: Job, st: MessageState, it: PropItem, unicode: boolean): Promise<void> {
  if (!it.stream) return;
  const lengths = job.read(it.stream);
  const stride = it.values.length && lengths.length === it.values.length * 8 ? 8 : 4;
  let lenChanged = false;
  const newLengths = lengths.slice();
  for (let k = 0; k < it.values.length; k++) {
    const vp = it.values[k];
    if (!vp || !job.has(vp)) continue;
    const bytes = job.read(vp);
    const sv = readString(bytes, unicode, st.charset);
    const ctx: SegmentContext = { kind: 'text', field: fieldFor(job, it.tag) };
    const limits = limitsFor(sv, st.charset);
    if (limits) ctx.limits = limits;
    const edits = job.seg(sv.text, vp, ctx);
    if (!edits) continue;
    const text = applyAll(sv.text, edits);
    let enc = unicode ? utf16le(text) : encodeCharset(text, st.charset);
    if (!enc) enc = encodeCharset(text.replace(/[^\x00-\x7f]/g, '?'), 'us-ascii')!;
    const nb = concatBytes([enc, sv.tail]);
    job.set(vp, nb);
    if (k * stride + 4 <= newLengths.length) {
      const old = u32(newLengths, k * stride);
      const extra = old - bytes.length;
      setU32(newLengths, k * stride, nb.length + (extra >= 0 && extra <= 2 ? extra : unicode ? 2 : 1));
      lenChanged = true;
    }
  }
  if (lenChanged) job.set(it.stream, newLengths);
}

async function processBinary(job: Job, st: MessageState, it: PropItem, level: string): Promise<void> {
  const id = propId(it.tag);
  const type = propType(it.tag);
  if (id === 0x1009 && type === PT_BINARY) return processRtf(job, st, it);
  if (id === 0x1013 && type === PT_BINARY && level === 'message') return processHtmlBinary(job, st, it);
  if (id === 0x3701 && level === 'attachment') return; // attachment data: handled by the attachment
  let drop = DROP_BINARY.has(id);
  if (!drop && !COPY_BINARY.has(id)) {
    const streams = [it.stream, ...it.values].filter((p): p is string => !!p && job.has(p));
    drop = streams.some((p) => looksAddressBearing(job.read(p)));
  }
  if (drop && job.write) {
    dropItem(job, st.ps, it);
    st.psChanged = true;
  }
}

function htmlCharset(st: MessageState, bytes: Uint8Array): string | undefined {
  const cpid = longValue(st.ps, 0x3fde0003);
  const fromCp = codePageToCharset(cpid);
  if (fromCp && isKnownCharset(fromCp)) return fromCp;
  const meta = sniffHtmlCharset(bytesToBinary(bytes.subarray(0, 4096)));
  if (meta && isKnownCharset(meta)) return normCharset(meta);
  return undefined;
}

async function processHtmlBinary(job: Job, st: MessageState, it: PropItem): Promise<void> {
  if (!it.stream || !job.has(it.stream)) return;
  const bytes = job.read(it.stream);
  const cs = htmlCharset(st, bytes);
  let text: string;
  let enc: { kind: 'cs'; cs: string } | { kind: 'bom'; d: ReturnType<typeof decodeBytes> };
  if (cs) {
    text = decodeCharset(bytes, cs);
    enc = { kind: 'cs', cs };
  } else {
    const d = decodeBytes(bytes);
    text = d.text;
    enc = { kind: 'bom', d };
  }
  const label = enc.kind === 'cs' ? enc.cs : enc.d.encoding;
  const nt = rewriteHtml(text, { loc: it.stream, rewrite: job.ctx.rewrite, canEncode: (ch) => encodeCharset(ch, label) !== null });
  if (nt === undefined || !job.write) return;
  st.bodyChanged = true;
  let out: Uint8Array | null = enc.kind === 'cs' ? encodeCharset(nt, enc.cs) : encodeString(nt, enc.d.encoding, enc.d.bom);
  if (!out) {
    // multi-byte code page: keep the declared charset and write every non-ASCII char as a reference
    let ascii = '';
    for (const ch of nt) ascii += ch.charCodeAt(0) < 0x80 ? ch : `&#${ch.codePointAt(0)};`;
    out = encodeCharset(ascii, 'us-ascii')!;
  }
  const oldLen = bytes.length;
  job.set(it.stream, out);
  if (it.entry) {
    setSize(it.entry, oldLen, out.length, 0);
    st.psChanged = true;
  }
}

async function processRtf(job: Job, st: MessageState, it: PropItem): Promise<void> {
  if (!it.stream || !job.has(it.stream)) return;
  const bytes = job.read(it.stream);
  let rtf: string;
  try {
    const d = decompressRtf(bytes);
    if (d.type === 'LZFu' && d.crcStored !== d.crcComputed && d.crcStored !== 0) throw new Error('CRC mismatch');
    rtf = bytesToBinary(d.rtf);
    if (checkRtf(rtf.replace(/\0+$/, '')) === 'RTF does not start with {\\rtf') throw new Error('not RTF');
  } catch (e) {
    job.issue('warn', 'rtf-unreadable', `RTF body cannot be read and is removed: ${(e as Error).message}`, it.stream);
    if (job.write) {
      dropItem(job, st.ps, it);
      st.psChanged = true;
      st.rtfDropped = true;
    }
    return;
  }
  const nr = rewriteRtf(rtf, { loc: it.stream, rewrite: job.ctx.rewrite });
  if (nr === undefined || !job.write) return;
  st.bodyChanged = true;
  const comp = compressRtf(binaryToBytes(nr));
  const oldLen = bytes.length;
  job.set(it.stream, comp);
  if (it.entry) {
    setSize(it.entry, oldLen, comp.length, 0);
    st.psChanged = true;
  }
}

function rewriteTransportHeaders(job: Job, text: string, loc: string): string | undefined {
  const ent = parseEntity(text);
  const { fields } = splitHeaders(ent.headerText.replace(/\r?\n$/, ''), ent.eol);
  const r = rewriteHeaderFields(fields, { loc: `${loc}#`, rewrite: job.ctx.rewrite, mode: job.ctx.mode, eol: ent.eol, codec: unicodeRaw });
  if (!r.changed || !job.write) return undefined;
  return joinHeaders(r.fields, ent.eol) + ent.sep + ent.body;
}

async function processRecipient(job: Job, msg: MessageState, path: string): Promise<void> {
  const propsPath = path + PROPS;
  if (!job.tree.entries.has(propsPath)) throw new UnsupportedPartError(path, 'recipient without a property stream');
  const raw = job.read(propsPath);
  const ps = parseProps(raw, headerSizeFor(raw.length, 8));
  const st: MessageState = { ...msg, path, ps, propsPath, psChanged: false, bodyChanged: false, rtfDropped: false };
  const rtype = longValue(ps, 0x0c150003) ?? 1;
  const field = (rtype & 0xf) === 2 ? 'Cc' : (rtype & 0xf) === 3 ? 'Bcc' : 'To';
  const record = path.slice(0, -1);
  const { items } = collectProps(job, path, ps, false);
  const order = (it: PropItem) => (RECIP_NAME.has(propId(it.tag)) ? 0 : RECIP_ADDR.has(propId(it.tag)) ? 1 : 2);
  for (const it of [...items].sort((a, b) => order(a) - order(b) || a.tag - b.tag)) {
    await processProp(job, st, it, roleFor(job, it.tag, 'recipient', field, record), 'recipient');
  }
  if (st.psChanged) {
    job.props.set(propsPath, st.ps);
    job.changed = true;
  }
}

async function processAttachment(job: Job, msg: MessageState, path: string, depth: number): Promise<void> {
  const propsPath = path + PROPS;
  if (!job.tree.entries.has(propsPath)) throw new UnsupportedPartError(path, 'attachment without a property stream');
  const raw = job.read(propsPath);
  const ps = parseProps(raw, headerSizeFor(raw.length, 8));
  const st: MessageState = { ...msg, path, ps, propsPath, psChanged: false, bodyChanged: false, rtfDropped: false };
  const record = path.slice(0, -1);
  const { items, storages } = collectProps(job, path, ps, false);
  const method = longValue(ps, 0x37050003) ?? 1;
  // the original name, for recursion and reports
  const nameOf = (id: number) => {
    const it = items.find((x) => propId(x.tag) === id && x.stream && (propType(x.tag) === PT_UNICODE || propType(x.tag) === PT_STRING8));
    return it ? readString(job.read(it.stream!), propType(it.tag) === PT_UNICODE, st.charset).text : '';
  };
  const name = nameOf(0x3707) || nameOf(0x3704) || nameOf(0x3001) || 'attachment';
  const mime = nameOf(0x370e).toLowerCase();
  const order = (it: PropItem) => (ATTACH_NAME.has(propId(it.tag)) ? 0 : 1);
  for (const it of [...items].sort((a, b) => order(a) - order(b) || a.tag - b.tag)) {
    await processProp(job, st, it, roleFor(job, it.tag, 'attachment', undefined, record), 'attachment');
  }
  // data
  const data = items.find((x) => x.tag === 0x37010102);
  if (storages.includes(EMBEDDED)) {
    const sub = path + EMBEDDED + '/';
    if (method === 6 || !job.tree.entries.has(sub + PROPS)) {
      job.issue('fail', 'unsupported-attachment', `Embedded OLE object ${name} cannot be masked`, name);
    } else {
      await processMessage(job, sub, depth + 1, st.charset);
    }
  } else if (data?.stream && job.has(data.stream)) {
    const bytes = job.read(data.stream);
    const ext = extOf(name);
    // TNEF by its type or its signature, whatever the attachment is called
    if ((ext === 'dat' && /winmail/i.test(name)) || mime === 'application/ms-tnef' || mime === 'application/vnd.ms-tnef' || (bytes[0] === 0x78 && bytes[1] === 0x9f && bytes[2] === 0x3e && bytes[3] === 0x22)) {
      job.issue('fail', 'tnef', 'TNEF attachment (winmail.dat) cannot be masked', name);
    } else {
      let result: Uint8Array | null;
      let refused = false;
      try {
        result = await job.ctx.recurse(name, bytes);
      } catch (e) {
        // an attachment its handler refuses (encrypted, scanned, an older format) cannot be checked
        if (!(e instanceof SkipFileError || e instanceof UnsupportedPartError)) throw e;
        result = null;
        refused = true;
      }
      if (refused) {
        removeAttachmentData(job, st, data);
      } else if (result) {
        if (job.write && !sameBytes(result, bytes)) {
          job.set(data.stream, result);
          if (data.entry) setSize(data.entry, bytes.length, result.length, 0);
          st.psChanged = true;
        }
      } else if (mime.startsWith('image/') || IMAGE_EXT.has(ext)) {
        job.issue('info', 'image-not-checked', 'Image attachment copied, not checked', name);
      } else if (mime.startsWith('text/') || TEXT_EXT.has(ext)) {
        const d = decodeBytes(bytes);
        const all: Edit[] = [];
        plainTextBlocks(d.text).forEach((b, k) => {
          const edits = job.seg(b.text, `${data.stream}#p${k}`, { kind: 'paragraph' });
          if (edits) for (const e of nodeEdits(b, edits).get(0) ?? []) all.push(e);
        });
        if (all.length && job.write) {
          const nt = applyNodeEdits(d.text, all.sort((a, b) => a.start - b.start));
          let out = encodeString(nt, d.encoding, d.bom);
          if (d.encoding === 'windows-1252' && new TextDecoder('windows-1252').decode(out) !== nt) out = encodeString(nt, 'utf-8', true);
          job.set(data.stream, out);
          if (data.entry) setSize(data.entry, bytes.length, out.length, 0);
          st.psChanged = true;
        }
      } else {
        removeAttachmentData(job, st, data);
      }
    }
  }
  if (st.psChanged) {
    job.props.set(propsPath, st.ps);
    job.changed = true;
  }
}

/** The attachment stays listed with its (masked) name; its content goes. No name in the message: it goes into the report. */
function removeAttachmentData(job: Job, st: MessageState, data: PropItem): void {
  job.issue('warn', 'attachment-removed', 'An attachment was removed: it cannot be checked', data.stream);
  if (!job.write) return;
  dropItem(job, st.ps, data);
  st.psChanged = true;
}

// ---- named properties ---------------------------------------------------------------------------------------

function readNamed(job: Job): void {
  const guids = job.read(`${NAMEID}/__substg1.0_00020102`);
  const entries = job.read(`${NAMEID}/__substg1.0_00030102`);
  const strings = job.read(`${NAMEID}/__substg1.0_00040102`);
  const guidHex = (idx: number): string => {
    if (idx === 1) return '2803020000000000c000000000000046'; // PS_MAPI
    if (idx === 2) return '2903020000000000c000000000000046'; // PS_PUBLIC_STRINGS
    const o = (idx - 3) * 16;
    if (o < 0 || o + 16 > guids.length) return '';
    return Array.from(guids.subarray(o, o + 16), (b) => b.toString(16).padStart(2, '0')).join('');
  };
  for (let o = 0; o + 8 <= entries.length; o += 8) {
    const a = u32(entries, o);
    const b = u32(entries, o + 4);
    const isString = (b & 1) === 1;
    const guidIdx = (b >>> 1) & 0x7fff;
    const propIdx = b >>> 16;
    const info: { name?: string; lid?: number; guid: string } = { guid: guidHex(guidIdx) };
    if (isString) {
      if (a + 4 <= strings.length) {
        const len = u32(strings, a);
        info.name = fromUtf16le(strings.subarray(a + 4, Math.min(strings.length, a + 4 + len)));
      }
    } else info.lid = a;
    job.named.set(0x8000 + propIdx, info);
  }
}

// ---- output -------------------------------------------------------------------------------------------------

function buildOutput(job: Job): Uint8Array {
  const list: CfbEntry[] = [];
  const { cfb } = job.tree;
  for (const [path, e] of job.tree.entries) {
    if (path.endsWith('/')) {
      const ce: CfbEntry = { path: path.slice(0, -1), type: 'storage' };
      if (e.clsid && !/^0+$/.test(e.clsid)) ce.clsid = e.clsid;
      if (e.state) ce.state = e.state;
      list.push(ce);
      continue;
    }
    if (e.type !== 2 || job.deleted.has(path)) continue;
    const ps = job.props.get(path);
    list.push({ path, type: 'stream', content: ps ? serializeProps(ps) : job.read(path) });
  }
  for (const [path, bytes] of job.content) {
    if (!job.tree.entries.has(path) && !job.deleted.has(path)) list.push({ path, type: 'stream', content: bytes });
  }
  const rootClsid = cfb.FileIndex[0]?.clsid;
  return writeCfb(list, rootClsid && !/^0+$/.test(rootClsid) ? rootClsid : undefined);
}

/** The code page of PT_STRING8 values: PR_MESSAGE_CODEPAGE, else PR_INTERNET_CPID, else the parent's. */
function messageCharset(ps: PropStream | undefined, parent?: string): string {
  const cp = ps ? (longValue(ps, 0x3ffd0003) ?? longValue(ps, 0x3fde0003)) : undefined;
  return (cp !== undefined && codePageToCharset(cp)) || parent || 'windows-1252';
}

// ---- verify -------------------------------------------------------------------------------------------------

function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => w !== 'nbsp'));
}

function verifyStorage(tree: Tree, path: string, headerSize: number, problems: string[], isMessage: boolean, depth: number): void {
  const label = path || 'message';
  const propsPath = path + PROPS;
  const pe = tree.entries.get(propsPath);
  if (!pe) {
    problems.push(`${label}: no ${PROPS}`);
    return;
  }
  const raw = contentOf(pe);
  if (raw.length < headerSize || (raw.length - headerSize) % 16 !== 0) {
    problems.push(`${label}: property stream length ${raw.length} does not fit a ${headerSize}-byte header`);
    return;
  }
  const ps = parseProps(raw, headerSize);
  const charset = messageCharset(ps);
  for (const e of ps.entries) {
    const type = propType(e.tag);
    if (!isVariable(type) || type === PT_OBJECT) continue;
    const sp = path + streamName(e.tag);
    const se = tree.entries.get(sp);
    if (!se) {
      problems.push(`${label}: stream ${streamName(e.tag)} missing`);
      continue;
    }
    const len = contentOf(se).length;
    const size = u32(e.value);
    const base = type & ~MV_FLAG;
    const ok =
      type & MV_FLAG
        ? size === len
        : base === PT_UNICODE
          ? size === len + 2 || size === len
          : base === PT_STRING8
            ? size === len + 1 || size === len
            : size === len;
    if (!ok) problems.push(`${label}: ${streamName(e.tag)} declares ${size} bytes, stream has ${len}`);
  }
  if (isMessage) {
    // bodies
    const rtfE = tree.entries.get(path + '__substg1.0_10090102');
    const inSync = boolValue(ps, 0x0e1f000b);
    let rtfTextValue: string | undefined;
    if (rtfE) {
      try {
        const d = decompressRtf(contentOf(rtfE));
        if (d.type === 'LZFu' && d.crcStored !== d.crcComputed) problems.push(`${label}: RTF CRC mismatch`);
        const rtf = bytesToBinary(d.rtf).replace(/\0+$/, '');
        const bad = checkRtf(rtf);
        if (bad) problems.push(`${label}: ${bad}`);
        rtfTextValue = rtfText(rtf).text;
      } catch (e) {
        problems.push(`${label}: RTF body does not decompress (${(e as Error).message})`);
      }
    }
    const bodyE = tree.entries.get(path + '__substg1.0_1000001F') ?? tree.entries.get(path + '__substg1.0_1000001E');
    if (inSync && rtfTextValue !== undefined && bodyE) {
      const body = readString(contentOf(bodyE), !!tree.entries.get(path + '__substg1.0_1000001F'), charset).text;
      const bw = words(body);
      const rw = words(rtfTextValue);
      if (bw.size >= 8) {
        let hit = 0;
        for (const w of bw) if (rw.has(w)) hit++;
        if (hit / bw.size < 0.5) problems.push(`${label}: PR_RTF_IN_SYNC is set but the RTF and plain bodies differ`);
      }
    }
    const kids = tree.kids.get(path) ?? { streams: [], storages: [] };
    for (const s of kids.storages) {
      if (s.startsWith('__recip_version1.0_#') || s.startsWith('__attach_version1.0_#')) verifyStorage(tree, `${path}${s}/`, 8, problems, false, depth);
    }
  } else {
    const kids = tree.kids.get(path) ?? { streams: [], storages: [] };
    if (kids.storages.includes(EMBEDDED)) {
      const sub = `${path}${EMBEDDED}/`;
      const method = longValue(ps, 0x37050003);
      if (method !== 6 && tree.entries.has(sub + PROPS) && depth < MAX_DEPTH) {
        const len = contentOf(tree.entries.get(sub + PROPS)).length;
        verifyStorage(tree, sub, headerSizeFor(len, 24), problems, true, depth + 1);
      }
    }
  }
}

// ---- handler ------------------------------------------------------------------------------------------------

export const msgHandler: FormatHandler = {
  id: 'msg',
  accepts(name, head) {
    const ext = extOf(name);
    return (ext === 'msg' || ext === 'oft') && startsWithBytes(head, CFB_MAGIC);
  },
  async process(input, ctx) {
    const tree = openTree(input);
    const job = new Job(ctx, tree);
    if (tree.kids.get('')?.storages.includes(NAMEID)) readNamed(job);
    await processMessage(job, '', 0);
    if (!job.write || !job.changed) return input;
    return buildOutput(job);
  },
  async verify(output) {
    const problems: string[] = [];
    let tree: Tree;
    try {
      tree = openTree(output);
    } catch (e) {
      return { ok: false, problems: [`compound file does not open: ${(e as Error).message}`] };
    }
    const root = tree.entries.get(PROPS);
    if (!root) return { ok: false, problems: ['no top-level property stream'] };
    verifyStorage(tree, '', headerSizeFor(contentOf(root).length, 32), problems, true, 0);
    const r: VerifyResult = { ok: problems.length === 0, problems };
    return r;
  },
};

/** Text of the plain, HTML and RTF bodies of a .msg file, for tests and diagnostics. */
export function msgBodies(input: Uint8Array): { plain?: string; html?: string; rtf?: string; inSync?: boolean } {
  const tree = openTree(input);
  const get = (p: string) => tree.entries.get(p);
  const out: { plain?: string; html?: string; rtf?: string; inSync?: boolean } = {};
  const pr = get(PROPS);
  const ps = pr ? parseProps(contentOf(pr), headerSizeFor(contentOf(pr).length, 32)) : undefined;
  const pu = get('__substg1.0_1000001F');
  const p8 = get('__substg1.0_1000001E');
  if (pu) out.plain = readString(contentOf(pu), true, 'windows-1252').text;
  else if (p8) out.plain = readString(contentOf(p8), false, messageCharset(ps)).text;
  const h = get('__substg1.0_10130102');
  if (h) out.html = htmlToText(decodeBytes(contentOf(h)).text);
  const r = get('__substg1.0_10090102');
  if (r) out.rtf = rtfText(bytesToBinary(decompressRtf(contentOf(r)).rtf)).text;
  if (ps) {
    const v = boolValue(ps, 0x0e1f000b);
    if (v !== undefined) out.inSync = v;
  }
  return out;
}
