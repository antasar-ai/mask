// An Office package: ZIP entries, [Content_Types].xml and relationships. Parts are parsed lazily and
// written back only when changed, so untouched parts keep their exact compressed bytes.

import { SkipFileError } from '../../types.ts';
import { decodeEntities } from '../xml.ts';
import { XmlPart } from './xmlpart.ts';
import { inflateEntry, isCompoundFile, isZip, readZip, replaceEntry, writeZip, type ZipEntry } from './zip.ts';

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
  dirty = false;

  constructor(input: Uint8Array) {
    this.input = input;
    if (isCompoundFile(input)) throw new SkipFileError('encrypted', 'The file is password-protected (encrypted Office package)');
    if (!isZip(input)) throw new SkipFileError('corrupt', 'Not an Office Open XML package (no ZIP signature)');
    this.entries = readZip(input);
    this.dirty = this.entries.some((e) => e.renamed); // written back under the one name we read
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

  setBytes(name: string, data: Uint8Array): void {
    const e = this.byName.get(name.toLowerCase());
    if (!e) throw new Error(`missing part ${name}`);
    replaceEntry(e, data);
    this.parsed.delete(name.toLowerCase());
    this.dirty = true;
  }

  remove(name: string): void {
    const key = name.toLowerCase();
    if (!this.byName.has(key)) return;
    this.byName.delete(key);
    this.parsed.delete(key);
    this.entries = this.entries.filter((e) => e.name.toLowerCase() !== key);
    this.dirty = true;
  }

  /** Writes parsed parts that were modified back into their entries. */
  flush(): void {
    for (const [key, px] of this.parsed) {
      if (!px.modified) continue;
      const e = this.byName.get(key);
      if (!e) continue;
      replaceEntry(e, px.toBytes());
      px.modified = false;
      this.dirty = true;
    }
  }

  toBytes(): Uint8Array {
    this.flush();
    if (!this.dirty) return this.input;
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

  // --- content types ---------------------------------------------------------------------------

  contentType(part: string): string | undefined {
    const px = this.xml(CONTENT_TYPES);
    const want = `/${part}`.toLowerCase();
    const ext = part.slice(part.lastIndexOf('.') + 1).toLowerCase();
    let def: string | undefined;
    for (let i = 0; i < px.tokens.length; i++) {
      const c = px.canon[i];
      if (c !== 'ct:Override' && c !== 'ct:Default') continue;
      const a = px.attrs(i);
      if (c === 'ct:Override') {
        const pn = a.find((x) => x.name === 'PartName')?.value;
        if (pn && safeDecode(pn).toLowerCase() === want) return a.find((x) => x.name === 'ContentType')?.value;
      } else if (a.find((x) => x.name === 'Extension')?.value.toLowerCase() === ext) def = a.find((x) => x.name === 'ContentType')?.value;
    }
    return def;
  }

  // --- dropping ----------------------------------------------------------------------------------

  /**
   * Removes a part, its own relationships part, every relationship pointing to it, the references to
   * those relationships in their source parts, and its content type override.
   */
  dropPart(name: string): void {
    const actual = this.actual(name) ?? name;
    this.remove(actual);
    const own = relsPartFor(actual);
    if (this.has(own)) this.remove(own);
    this.removeRelationships((r) => !r.external && r.resolved !== undefined && r.resolved.toLowerCase() === actual.toLowerCase());
    this.removeOverride(actual);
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

  private removeOverride(part: string): void {
    const px = this.xml(CONTENT_TYPES);
    const want = `/${part}`.toLowerCase();
    for (let i = 0; i < px.tokens.length; i++) {
      if (px.canon[i] !== 'ct:Override') continue;
      const pn = px.attrs(i).find((x) => x.name === 'PartName')?.value;
      if (pn && safeDecode(pn).toLowerCase() === want) px.removeElement(i);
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
 * as the picture is inside it.
 */
const REMOVE_WITH_REL = new Set(['w:attachedTemplate', 'p:custData', 'w:dataSource', 'w:headerSource', 'w:src', 'x:customPr', 'o:OLEObject', 'w:objectEmbed', 'x:oleObject']);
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
