// The shared skeleton of the Word, Excel and PowerPoint handlers: open the package, refuse macros,
// apply the part policy (drop, rewrite, recurse, copy, or fail), and write the package back.

import { SkipFileError, UnsupportedPartError, type FormatHandler, type HandlerContext, type VerifyResult } from '../../types.ts';
import { extOf, sameBytes } from '../encoding.ts';
import { checkTokens } from '../xml.ts';
import { CONTENT_TYPES, isCompoundFile, isZip, OoxmlPackage, parseRels, relType, safeDecode, sourceOfRels } from './package.ts';
import { appUnits, byOrder, chartRanges, chartSheetUnits, chartUnits, followSheetRenames, coreUnits, drawingUnits, emitUnits, genericUnits, relsUnits, themeUnits, vmlUnits } from './parts.ts';
import { DROPPED_RELATIONSHIP_TYPES, findRule, isMacroPart, type PartKind, type PartRule } from './policy.ts';
import type { Unit, XmlPart } from './xmlpart.ts';
import { IMAGE_EXT } from '../media.ts';
import { blankRaster, PHOTO_EXT, stripImageMetadata } from '../imagemeta.ts';
import { blankPicture, objectPictures } from './previews.ts';
import { legacyOfficeKind } from '../legacy.ts';

export type PartProcessor = (px: XmlPart, pkg: OoxmlPackage, ctx: HandlerContext) => Unit[];

export interface PlannedPart {
  name: string;
  rule: PartRule;
}

export interface OoxmlFormat {
  id: string;
  extensions: readonly string[];
  policy: readonly PartRule[];
  /** The main part; verify() requires it. */
  mainPart: string;
  processors: Partial<Record<PartKind, PartProcessor>>;
  /** Rewrites all 'rewrite' parts at once, for formats with state across parts (Excel). */
  rewriteParts?: (pkg: OoxmlPackage, parts: PlannedPart[], ctx: HandlerContext) => void;
  /** Extra structural checks; changed holds the parts a write changed, when known. */
  verifyExtra?: (pkg: OoxmlPackage, problems: string[], changed: ReadonlySet<string> | undefined) => void;
}

export const SHARED_PROCESSORS: Partial<Record<PartKind, PartProcessor>> = {
  rels: (px) => relsUnits(px),
  core: (px) => coreUnits(px),
  app: (px) => appUnits(px),
  chart: (px) => byOrder([...chartUnits(px), ...chartSheetUnits(px)]),
  drawingml: (px) => drawingUnits(px),
  vml: (px) => vmlUnits(px),
  generic: (px) => genericUnits(px),
  theme: (px) => themeUnits(px),
};


export function makeOoxmlHandler(format: OoxmlFormat): FormatHandler {
  const exts = new Set(format.extensions);
  return {
    id: format.id,
    accepts(name, head) {
      if (!exts.has(extOf(name))) return false;
      return head.length < 8 || isZip(head) || isCompoundFile(head);
    },
    async process(input, ctx) {
      const pkg = openPackage(input, extOf(ctx.path));
      const plan = planParts(pkg, format.policy);
      applyDrops(pkg, plan);
      const rewrite = plan.filter((p) => p.rule.policy === 'rewrite' && pkg.has(p.name));
      const previews = objectPictures(pkg, rewrite.map((p) => p.name));
      // a chart in Word or PowerPoint has a workbook of its own (Excel's charts follow its renames itself)
      const charts = new Map(format.rewriteParts ? [] : rewrite.filter((p) => p.rule.as === 'chart').map((p) => [p.name, chartRanges(pkg.xml(p.name))]));
      if (format.rewriteParts) format.rewriteParts(pkg, rewrite, ctx);
      else {
        for (const p of rewrite) {
          const proc = format.processors[p.rule.as!] ?? SHARED_PROCESSORS[p.rule.as!];
          if (!proc) throw new UnsupportedPartError(p.name, `no processor for ${p.rule.as}`);
          const px = pkg.xml(p.name);
          emitUnits(px, proc(px, pkg, ctx), ctx);
        }
      }
      const { pictures: unread, before } = await recurseParts(pkg, plan, ctx);
      if (ctx.mode === 'write') for (const [chart, ranges] of charts) followWorkbook(pkg, chart, ranges, before);
      const embedded = [...plan.filter((p) => p.rule.policy === 'copy' && IMAGE_EXT.has(extOf(p.name)) && pkg.has(p.name) && !previews.includes(p.name)).map((p) => p.name), ...unread];
      const pictures: string[] = [];
      for (const name of embedded) {
        const blank = ctx.blankImages && blankRaster(extOf(name));
        if (!blank) pictures.push(name);
        else if (ctx.mode === 'write') pkg.setBytes(name, blank.slice());
      }
      const removed = embedded.length - pictures.length;
      if (removed) ctx.issue({ level: 'info', code: 'image-blanked', message: 'Embedded images replaced with blank images.' });
      if (pictures.length) {
        const message = pictures.length === 1 ? 'A picture copied, not checked' : `${pictures.length} pictures copied, not checked`;
        ctx.issue({ level: 'info', code: 'image-not-checked', message });
      }
      if (previews.length) {
        const message = previews.length === 1 ? 'The picture of an embedded object is left empty: Office draws it again when the object is opened' : `${previews.length} pictures of embedded objects are left empty: Office draws them again when the objects are opened`;
        ctx.issue({ level: 'info', code: 'preview-blanked', message });
      }
      if (ctx.mode === 'scan') return input;
      for (const name of previews) pkg.setBytes(name, blankPicture(pkg.bytes(name), extOf(name)));
      scrubPictures(pkg, pictures);
      const out = pkg.toBytes();
      written.set(out, pkg.changedParts());
      return out;
    },
    async verify(output) {
      return verifyPackage(output, format);
    },
  };
}

export function openPackage(input: Uint8Array, ext: string): OoxmlPackage {
  if (isCompoundFile(input)) {
    if (containsUtf16(input, 'EncryptedPackage')) throw new SkipFileError('encrypted', 'The file is password-protected');
    const kind = legacyOfficeKind(input);
    throw new SkipFileError(
      'unsupported',
      kind
        ? `The file is ${kind.what} (.${kind.ext}) named .${ext}: save it as .${kind.save} to mask it`
        : 'The file is an older binary Office file with an Open XML extension',
    );
  }
  return new OoxmlPackage(input);
}

function containsUtf16(bytes: Uint8Array, s: string): boolean {
  const pat = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) pat[i * 2] = s.charCodeAt(i);
  outer: for (let i = 0; i + pat.length <= bytes.length; i++) {
    if (bytes[i] !== pat[0]) continue;
    for (let k = 1; k < pat.length; k++) if (bytes[i + k] !== pat[k]) continue outer;
    return true;
  }
  return false;
}

/**
 * Every part gets a rule, or the file fails. Macro parts skip the file. An entry without a rule that no
 * relationship points to is no part of the document (Office never reads it): it is dropped.
 */
export function planParts(pkg: OoxmlPackage, policy: readonly PartRule[]): PlannedPart[] {
  const plan: PlannedPart[] = [];
  let targets: Set<string> | undefined;
  for (const name of pkg.parts()) {
    if (isMacroPart(name)) throw new SkipFileError('macros', `The file contains macros (${name})`);
    let rule = findRule(policy, name);
    if (!rule) {
      targets ??= relationshipTargets(pkg);
      if (targets.has(name.toLowerCase())) throw new UnsupportedPartError(name);
      rule = UNREFERENCED;
    }
    plan.push({ name, rule });
  }
  return plan;
}

const UNREFERENCED: PartRule = { pattern: '', policy: 'drop', note: 'no relationship points to it' };

function relationshipTargets(pkg: OoxmlPackage): Set<string> {
  const out = new Set<string>();
  for (const rels of pkg.relsParts()) for (const r of parseRels(pkg.xml(rels), sourceOfRels(rels))) if (!r.external && r.resolved) out.add(r.resolved.toLowerCase());
  return out;
}

export function applyDrops(pkg: OoxmlPackage, plan: readonly PlannedPart[]): void {
  pkg.dropParts(plan.filter((p) => p.rule.policy === 'drop' && pkg.has(p.name)).map((p) => p.name));
  pkg.removeRelationships((r) => DROPPED_RELATIONSHIP_TYPES.includes(relType(r.type)));
}

/**
 * Recurses into embedded files. Returns the embedded pictures no handler reads, which are kept, and the
 * bytes before masking of each embedded file that masking changed (by lower-case name).
 */
async function recurseParts(pkg: OoxmlPackage, plan: readonly PlannedPart[], ctx: HandlerContext): Promise<{ pictures: string[]; before: Map<string, Uint8Array> }> {
  const removed: string[] = [];
  const pictures: string[] = [];
  const before = new Map<string, Uint8Array>();
  for (const p of plan) {
    if (p.rule.policy !== 'recurse' || !pkg.has(p.name)) continue;
    const bytes = pkg.bytes(p.name);
    let out: Uint8Array | null;
    try {
      out = await ctx.recurse(p.name, bytes);
    } catch (e) {
      // an embedded file its handler refuses (encrypted, macros, an older format) cannot be checked either
      if (!p.rule.removable || !(e instanceof SkipFileError || e instanceof UnsupportedPartError)) throw e;
      out = null;
    }
    if (out === null) {
      if (IMAGE_EXT.has(extOf(p.name))) {
        pictures.push(p.name);
        continue;
      }
      if (!p.rule.removable) throw new UnsupportedPartError(p.name, 'embedded object that no handler can read');
      removed.push(p.name);
      continue;
    }
    if (ctx.mode === 'write' && !sameBytes(out, bytes)) {
      before.set(p.name.toLowerCase(), bytes);
      pkg.setBytes(p.name, out);
    }
  }
  if (removed.length) {
    pkg.dropParts(removed);
    const message = removed.length === 1 ? 'An embedded object was removed: it cannot be checked' : `${removed.length} embedded objects were removed: they cannot be checked`;
    ctx.issue({ level: 'warn', code: 'embedded-removed', message });
  }
  return { pictures, before };
}

/** The chart's ranges take the sheet names its embedded workbook got, when masking changed the workbook. */
function followWorkbook(pkg: OoxmlPackage, chart: string, ranges: ReadonlyMap<number, string>, before: ReadonlyMap<string, Uint8Array>): void {
  const book = pkg.rels(chart).find((r) => !r.external && relType(r.type) === 'package' && r.resolved && before.has(r.resolved.toLowerCase()))?.resolved;
  if (!book) return;
  const sheets = sheetRenames(before.get(book.toLowerCase())!, pkg.bytes(book));
  if (sheets.size) followSheetRenames(pkg.xml(chart), ranges, sheets);
}

/** Each sheet's name before masking (lower case) and after, paired by position; empty when the workbook does not read as one. */
function sheetRenames(before: Uint8Array, after: Uint8Array): Map<string, string> {
  const names = (bytes: Uint8Array): string[] | undefined => {
    try {
      const pkg = new OoxmlPackage(bytes);
      const part = pkg.actual('xl/workbook.xml');
      if (!part) return undefined;
      const px = pkg.xml(part);
      return px.tokens.flatMap((t, i) => ((t.type === 'open' || t.type === 'selfclose') && px.canon[i] === 'x:sheet' ? [px.attr(i, 'name')?.value ?? ''] : []));
    } catch {
      return undefined;
    }
  };
  const was = names(before);
  const is = names(after);
  return new Map(was && is && was.length === is.length ? was.map((n, k) => [n.toLowerCase(), is[k]!]) : []);
}

/** Copied JPEG and PNG pictures lose their EXIF, XMP and text chunks: camera owner, author, place. */
function scrubPictures(pkg: OoxmlPackage, pictures: readonly string[]): void {
  for (const name of pictures) {
    if (!PHOTO_EXT.has(extOf(name))) continue;
    const bytes = pkg.bytes(name);
    const out = stripImageMetadata(bytes, extOf(name));
    // packed pictures do not pack again
    if (out !== bytes) pkg.setBytes(name, out, true);
  }
}

// --- verify ---------------------------------------------------------------------------------------------

/**
 * The parts each written package changed. A part copied as it was keeps its compressed bytes and opens
 * as before, so verify reads the changed ones (all of them for a package it did not write).
 */
const written = new WeakMap<Uint8Array, ReadonlySet<string>>();

export function verifyPackage(bytes: Uint8Array, format: OoxmlFormat): VerifyResult {
  const problems: string[] = [];
  const changed = written.get(bytes);
  let pkg: OoxmlPackage;
  try {
    pkg = new OoxmlPackage(bytes);
  } catch (e) {
    return { ok: false, problems: [`package does not open: ${(e as Error).message}`] };
  }
  try {
    const parts = pkg.parts();
    if (!pkg.has(format.mainPart)) problems.push(`main part ${format.mainPart} is missing`);
    // Content types
    const ct = pkg.xml(CONTENT_TYPES);
    const overrides = new Set<string>();
    const defaults = new Set<string>();
    for (let i = 0; i < ct.tokens.length; i++) {
      const c = ct.canon[i];
      if (!ct.tokens[i]!.raw) continue;
      if (c === 'ct:Override') {
        const pn = ct.attrs(i).find((a) => a.name === 'PartName')?.value;
        if (pn) overrides.add(safeDecode(pn).replace(/^\//, '').toLowerCase());
      } else if (c === 'ct:Default') {
        const ext = ct.attrs(i).find((a) => a.name === 'Extension')?.value;
        if (ext) defaults.add(ext.toLowerCase());
      }
    }
    for (const p of parts) {
      if (p === CONTENT_TYPES) continue;
      if (!overrides.has(p.toLowerCase()) && !defaults.has(extOf(p))) problems.push(`no content type for ${p}`);
    }
    // Policy
    for (const p of parts) {
      if (isMacroPart(p)) problems.push(`macro part ${p} present`);
      const rule = findRule(format.policy, p);
      if (!rule) problems.push(`part without policy ${p}`);
      else if (rule.policy === 'drop') problems.push(`dropped part ${p} present`);
    }
    // XML and relationships
    for (const p of parts) {
      if (!/\.(xml|rels|vml)$/i.test(p) || (changed && !changed.has(p.toLowerCase()))) continue;
      let px: XmlPart;
      try {
        px = pkg.xml(p); // parsed once: verifyExtra reads the same parts
      } catch (e) {
        problems.push(`${p}: ${(e as Error).message}`);
        continue;
      }
      // Legacy VML written by Excel uses HTML-style <br> inside text boxes; Office reads it.
      const err = checkTokens(px.tokens, /\.vml$/i.test(p) ? (n) => /^br$/i.test(n) : undefined);
      if (err) problems.push(`${p}: ${err}`);
    }
    for (const relsName of pkg.relsParts()) {
      const source = sourceOfRels(relsName);
      if (source && !pkg.has(source)) problems.push(`relationships for missing part ${source}`);
      for (const r of parseRels(pkg.xml(relsName), source)) {
        if (DROPPED_RELATIONSHIP_TYPES.includes(relType(r.type))) problems.push(`${relsName}: ${relType(r.type)} relationship present`);
        if (r.external || !r.resolved) continue;
        if (!pkg.has(r.resolved)) problems.push(`${relsName}: target ${r.target} does not exist`);
      }
    }
    format.verifyExtra?.(pkg, problems, changed);
  } catch (e) {
    problems.push(`verify failed: ${(e as Error).message}`);
  }
  return { ok: problems.length === 0, problems };
}
