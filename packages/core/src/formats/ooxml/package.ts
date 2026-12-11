// An Office package: ZIP entries, [Content_Types].xml and relationships. Parts are parsed lazily and
// written back only when changed, so untouched parts keep their exact compressed bytes. The archive itself
// is always written anew: no comment, nothing before or between the entries survives. The ZIP layer is the
// shared one (../zipio.ts) with the Office reasons for its errors (corrupt, encrypted, too-large).

import { SkipFileError } from '../../types.ts';
import { decodeEntities } from '../xml.ts';
import { entryBytes, isCompoundFile, isZip, readZip as readArchive, withContent, writeZip as writeArchive, type ZipEntry as RawEntry } from '../zipio.ts';
import { XmlPart } from './xmlpart.ts';

export { crc32, isCompoundFile, isZip } from '../zipio.ts';

export const CONTENT_TYPES = '[Content_Types].xml';

export interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
  /** Resolved part name for internal targets. */
  resolved?: string;
  /** Token index of the Relationship element in the rels part. */
  tok: number;
}

export class OoxmlPackage {
  readonly input: Uint8Array;
  entries: ZipEntry[];
  private byName = new Map<string, ZipEntry>();
  private parsed = new Map<string, XmlPart>();

  constructor(input: Uint8Array) {
    this.input = input;
    if (isCompoundFile(input)) throw new SkipFileError('encrypted', 'The file is password-protected (encrypted Office package)');
    if (!isZip(input)) throw new SkipFileError('corrupt', 'Not an Office Open XML package (no ZIP signature)');
    this.entries = readZip(input);
    for (const e of this.entries) {
      if (isDir(e.name)) continue;
      const key = e.name.toLowerCase();
      if (this.byName.has(key)) throw new SkipFileError('corrupt', `Duplicate part ${e.name}`);
      this.byName.set(key, e);
    }
    if (!this.byName.has(CONTENT_TYPES.toLowerCase())) throw new SkipFileError('corrupt', 'Missing [Content_Types].xml');
  }

  /** Part names in ZIP order, without directory entries. */
  parts(): string[] {
    return this.entries.filter((e) => !isDir(e.name)).map((e) => e.name);
  }

  has(name: string): boolean {
    return this.byName.has(name.toLowerCase());
  }

  /** The stored name of a part (case as in the ZIP). */
  actual(name: string): string | undefined {
    return this.byName.get(name.toLowerCase())?.name;
  }

  bytes(name: string): Uint8Array {
    const e = this.byName.get(name.toLowerCase());
    if (!e) throw new Error(`missing part ${name}`);
    return inflateEntry(e);
  }

  xml(name: string): XmlPart {
    const key = name.toLowerCase();
    let px = this.parsed.get(key);
    if (!px) {
      const e = this.byName.get(key);
      if (!e) throw new Error(`missing part ${name}`);
      px = new XmlPart(e.name, inflateEntry(e));
      this.parsed.set(key, px);
    }
    return px;
  }

  /** New content for a part; store leaves it uncompressed (pictures). */
  setBytes(name: string, data: Uint8Array, store = false): void {
    const e = this.byName.get(name.toLowerCase());
    if (!e) throw new Error(`missing part ${name}`);
    replaceEntry(e, data, store);
    this.parsed.delete(name.toLowerCase());
  }

  remove(name: string): void {
    const key = name.toLowerCase();
    if (!this.byName.has(key)) return;
    this.byName.delete(key);
    this.parsed.delete(key);
    this.entries = this.entries.filter((e) => e.name.toLowerCase() !== key);
  }

  /** Writes parsed parts that were modified back into their entries. */
  flush(): void {
    for (const [key, px] of this.parsed) {
      if (!px.modified) continue;
      // remove() forgets the parsed part with its entry
      replaceEntry(this.byName.get(key)!, px.toBytes());
      px.modified = false;
    }
  }

  /** Lowercased names of the parts with new content. */
  changedParts(): Set<string> {
    return new Set(this.entries.filter((e) => e.changed).map((e) => e.name.toLowerCase()));
  }

  toBytes(): Uint8Array {
    this.flush();
    const ct = this.entries.findIndex((e) => e.name === CONTENT_TYPES);
    const ordered = ct > 0 ? [this.entries[ct]!, ...this.entries.filter((_, i) => i !== ct)] : this.entries;
    return writeZip(ordered);
  }

  // --- relationships -------------------------------------------------------------------------

  /** Relationships of a source part ('' for the package). */
  rels(source: string): Relationship[] {
    const relsName = relsPartFor(source);
    if (!this.has(relsName)) return [];
    return parseRels(this.xml(relsName), source);
  }

  relsParts(): string[] {
    return this.parts().filter((p) => /(^|\/)_rels\/[^/]*\.rels$/i.test(p));
  }

  /** Internal relationship targets of a source part, resolved to existing part names. */
  targets(source: string, typeSuffix?: string): string[] {
    return this.rels(source)
      .filter((r) => !r.external && r.resolved && (!typeSuffix || relType(r.type) === typeSuffix))
      .map((r) => this.actual(r.resolved!) ?? r.resolved!);
  }

  // --- dropping ----------------------------------------------------------------------------------

  /**
   * Removes parts, their own relationships parts, every relationship pointing to them, the references to
   * those relationships in their source parts, and their content type overrides: one pass for all.
   */
  dropParts(names: readonly string[]): void {
    if (!names.length) return;
    const gone = new Set<string>();
    for (const name of names) {
      const actual = this.actual(name) ?? name;
      this.remove(actual);
      const own = relsPartFor(actual);
      if (this.has(own)) this.remove(own);
      gone.add(actual.toLowerCase());
    }
    this.removeRelationships((r) => !r.external && r.resolved !== undefined && gone.has(r.resolved.toLowerCase()));
    this.removeOverrides(gone);
  }

  /** Removes relationships matching a predicate from every rels part, and their references. */
  removeRelationships(pred: (r: Relationship) => boolean): number {
    let n = 0;
    for (const relsName of this.relsParts()) {
      const source = sourceOfRels(relsName);
      const px = this.xml(relsName);
      const removed: string[] = [];
      for (const r of parseRels(px, source)) {
        if (!pred(r)) continue;
        px.removeElement(r.tok);
        removed.push(r.id);
      }
      if (!removed.length) continue;
      n += removed.length;
      if (source && this.has(source) && /\.(xml|vml)$/i.test(source)) removeReferences(this.xml(source), new Set(removed));
    }
    return n;
  }

  /** Removes the content type overrides of parts (lowercased names). */
  private removeOverrides(parts: ReadonlySet<string>): void {
    const px = this.xml(CONTENT_TYPES);
    for (let i = 0; i < px.tokens.length; i++) {
      if (px.canon[i] !== 'ct:Override' || !px.tokens[i]!.raw) continue;
      const pn = px.attrs(i).find((x) => x.name === 'PartName')?.value;
      if (pn && parts.has(safeDecode(pn).replace(/^\//, '').toLowerCase())) px.removeElement(i);
    }
  }
}

function isDir(name: string): boolean {
  return name.endsWith('/');
}

/** decodeURIComponent that leaves a malformed name as it is. */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function relType(type: string): string {
  return type.slice(type.lastIndexOf('/') + 1);
}

/** "word/document.xml" -> "word/_rels/document.xml.rels"; "" -> "_rels/.rels". */
export function relsPartFor(source: string): string {
  const slash = source.lastIndexOf('/');
  return `${source.slice(0, slash + 1)}_rels/${source.slice(slash + 1)}.rels`;
}

/** "word/_rels/document.xml.rels" -> "word/document.xml"; "_rels/.rels" -> "". */
export function sourceOfRels(rels: string): string {
  const m = /^(.*?)_rels\/([^/]*)\.rels$/i.exec(rels);
  if (!m) return '';
  return `${m[1]}${m[2]}`;
}

/** Resolves a relationship target against its source part. */
export function resolveTarget(source: string, target: string): string {
  let t = target.split('#')[0]!;
  t = safeDecode(t).replace(/\\/g, '/');
  let parts: string[];
  if (t.startsWith('/')) parts = [];
  else {
    parts = source.split('/');
    parts.pop();
  }
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

export function parseRels(px: XmlPart, source: string): Relationship[] {
  const out: Relationship[] = [];
  for (let i = 0; i < px.tokens.length; i++) {
    const c = px.canon[i];
    if (c !== 'rel:Relationship' && c !== 'Relationship') continue;
    const t = px.tokens[i]!;
    if (t.type === 'close' || !t.raw) continue;
    const a = px.attrs(i);
    const get = (n: string) => a.find((x) => x.name === n)?.value;
    const target = get('Target') ?? '';
    const external = (get('TargetMode') ?? '').toLowerCase() === 'external';
    const r: Relationship = { id: get('Id') ?? '', type: get('Type') ?? '', target, external, tok: i };
    // "#Sheet1!A1" is a location inside the document, not a part.
    if (!external && !target.startsWith('#')) r.resolved = resolveTarget(source, target);
    out.push(r);
  }
  return out;
}

/**
 * Elements that are meaningless without their relationship and are removed with it. An embedded object
 * in Word or Excel goes, its picture stays; PowerPoint's p:oleObj only loses its r:id (optional there),
 * as the picture is inside it. A chart without its workbook keeps its cached values, not a dead data link.
 */
const REMOVE_WITH_REL = new Set(['w:attachedTemplate', 'p:custData', 'w:dataSource', 'w:headerSource', 'w:src', 'x:customPr', 'o:OLEObject', 'w:objectEmbed', 'x:oleObject', 'c:externalData', 'cx:externalData']);
/** Containers that must not stay empty once their children went with a relationship. */
const REMOVE_IF_EMPTY = new Set(['x:customProperties', 'x:oleObjects', 'mc:AlternateContent']);
/** Judged by their mc:AlternateContent: emptied, all of them go with it. */
const MC_BRANCH = new Set(['mc:Choice', 'mc:Fallback']);

/** Removes references to the given relationship IDs from a source part. */
export function removeReferences(px: XmlPart, ids: ReadonlySet<string>): void {
  for (let i = 0; i < px.tokens.length; i++) {
    const t = px.tokens[i]!;
    if ((t.type !== 'open' && t.type !== 'selfclose') || !t.raw) continue;
    let hit = false;
    for (const id of ids) if (t.raw.includes(id)) hit = true;
    if (!hit) continue;
    for (const a of px.attrs(i)) {
      if (!a.canon.startsWith('r:') || !ids.has(decodeEntities(a.value))) continue;
      if (REMOVE_WITH_REL.has(px.canon[i]!)) {
        px.removeElement(i);
        for (let up = px.parent[i]!; up >= 0; up = px.parent[up]!) {
          if (MC_BRANCH.has(px.canon[up]!)) continue;
          if (!REMOVE_IF_EMPTY.has(px.canon[up]!) || hasElementContent(px, up)) break;
          px.removeElement(up);
        }
        break;
      }
      px.removeAttr(i, a.name);
    }
  }
}

/** Whether an element still holds an element other than empty mc:Choice and mc:Fallback branches. */
function hasElementContent(px: XmlPart, open: number): boolean {
  const end = px.match[open]!;
  for (let k = open + 1; k < end; k++) {
    const t = px.tokens[k]!;
    if ((t.type === 'open' || t.type === 'selfclose') && t.raw && !MC_BRANCH.has(px.canon[k]!)) return true;
  }
  return false;
}

// --- ZIP ------------------------------------------------------------------------------------------

export interface ZipEntry extends RawEntry {
  /** Uncompressed bytes, set by inflateEntry() or by a replacement. */
  content?: Uint8Array;
  /** True when content replaced the original. */
  changed: boolean;
  /** Written uncompressed. */
  store?: boolean;
}

const REASON: Record<string, string> = { 'zip-corrupt': 'corrupt', 'zip-password': 'encrypted', 'zip-too-large': 'too-large', 'zip-unsupported': 'corrupt' };

function office<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof SkipFileError && REASON[e.reason]) throw new SkipFileError(REASON[e.reason]!, e.message);
    throw e;
  }
}

/** Reads the central directory. Throws SkipFileError('corrupt') when the archive cannot be read. */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  return office(() => readArchive(bytes).entries.map((e) => ({ ...e, changed: false })));
}

/** Uncompressed content of an entry, checked against its size and CRC. */
export function inflateEntry(e: ZipEntry): Uint8Array {
  return (e.content ??= office(() => entryBytes(e)));
}

export function replaceEntry(e: ZipEntry, data: Uint8Array, store = false): void {
  e.content = data;
  e.changed = true;
  e.store = store;
}

/** Writes the entries in the given order. Unchanged entries keep their compressed bytes. */
export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  return office(() => writeArchive(entries.map((e) => (e.changed ? withContent(e, e.content ?? new Uint8Array(0), e.store) : e))));
}
