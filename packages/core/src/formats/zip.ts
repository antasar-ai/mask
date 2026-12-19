// ZIP archives: every entry goes through ctx.recurse, entry names are rewritten per path component.
// Reader and writer in zipio.ts keep entry order, times, attributes, extra fields and unchanged
// entries' compressed bytes exactly. The archive is always written anew, without its comments.

import { SkipFileError, UnsupportedPartError, type FormatHandler, type HandlerContext, type VerifyResult } from '../types.ts';
import { extOf, sameBytes, utf8 } from './encoding.ts';
import { IMAGE_EXT, isSystemFile } from './media.ts';
import { stripImageMetadata } from './imagemeta.ts';
import { OutputPaths } from './paths.ts';
import { rewriteText } from './text.ts';
import { entryBytes, readZip, stripExtra, withContent, writeZip, type ZipEntry } from './zipio.ts';

export { readZip, ZIP_LIMITS } from './zipio.ts';

const FORBIDDEN_NAME_CHARS = '/\\:*?"<>|';

async function processZip(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  const archive = readZip(input);
  // Name components: each distinct component is one segment, rewritten the same way everywhere.
  const renamed = new Map<string, string>();
  // .DS_Store, Thumbs.db, desktop.ini, __MACOSX/ and ._ AppleDouble files are left out of the output. A name
  // written on Windows may separate folders with backslashes, which unpackers read as folders: so do we.
  const entries = archive.entries.map((e) => {
    const name = e.name.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    return name === e.name ? e : { ...e, name, normalized: true };
  }).filter((e) => !isSystemFile(e.name) && (e.name || e.usize));
  for (const e of entries) {
    if (!e.name || (e.name.endsWith('/') && e.usize)) throw new SkipFileError('unsafe', 'Invalid archive directory');
    const comps = e.name.split('/');
    if (comps.some((c, i) => c === '..' || c === '.' || (!c && i < comps.length - 1) || /[\x00-\x1f]/.test(c)) || /^[a-z]:/i.test(e.name)) {
      throw new SkipFileError('unsafe', 'The archive contains an invalid file path');
    }
    comps.forEach((c, i) => {
      const folder = i < comps.length - 1;
      const key = folder ? c + '/' : c;
      if (!c || renamed.has(key)) return;
      const loc = `${comps.slice(0, i + 1).join('/')}#name`;
      const out = rewriteText(ctx.rewrite, c, loc, { kind: 'file-name', field: folder ? 'folder' : undefined, limits: { forbidden: FORBIDDEN_NAME_CHARS } });
      renamed.set(key, out === undefined ? c : out.replace(/[/\\:*?"<>|\r\n]/g, '_'));
    });
  }
  const out: ZipEntry[] = [];
  const fresh = new Set<string>();
  let leftOut = 0;
  const targets = entries.map((e) =>
    e.name
      .split('/')
      .map((c, i, all) => (c ? (renamed.get(i < all.length - 1 ? c + '/' : c) ?? c) : c))
      .join('/'),
  );
  // Every output name, lowercased (unpacking on Windows or macOS ignores case). Names that stay are
  // reserved first, so a renamed entry never lands on one that comes later in the archive.
  const paths = new OutputPaths();
  const unchanged = targets.map((t, i) => t === entries[i]!.name);
  for (const same of [true, false]) {
    for (const [i, e] of entries.entries()) if (unchanged[i] === same) targets[i] = paths.claim(e.name, targets[i]!);
  }
  for (const [i, e] of entries.entries()) {
    const name = targets[i]!;
    const isDir = e.name.endsWith('/');
    let entry: ZipEntry = e;
    if (!isDir && e.usize > 0) {
      let bytes: Uint8Array | undefined;
      let result: Uint8Array | null;
      try {
        bytes = entryBytes(e);
        result = await ctx.recurse(e.name, bytes, true);
      } catch (err) {
        // an entry its handler refuses (encrypted, scanned, an older format) or stored with a method we
        // cannot unpack cannot be checked: it is left out, like one no handler reads
        const unreadable = err instanceof SkipFileError && (bytes !== undefined || err.reason === 'zip-unsupported');
        if (!unreadable && !(err instanceof UnsupportedPartError)) throw err;
        result = null;
      }
      if (result === null) {
        if (bytes && !ctx.blankImages && IMAGE_EXT.has(extOf(e.name))) {
          ctx.issue({ level: 'info', code: 'not-checked', message: `Image ${e.name} copied, not checked`, part: e.name });
          const clean = ctx.mode === 'write' ? stripImageMetadata(bytes, extOf(e.name)) : bytes;
          // packed pictures do not pack again
          if (clean !== bytes) entry = withContent(e, clean, true);
        } else {
          leftOut++;
          continue;
        }
      } else if (!sameBytes(result, bytes!)) entry = withContent(e, result);
    }
    if (name !== e.name || 'normalized' in e) {
      entry = {
        ...entry,
        name,
        rawName: utf8(name),
        flags: entry.flags | 0x800,
        // Info-ZIP Unicode path fields carry the old name.
        centralExtra: stripExtra(entry.centralExtra, [0x7075, 0x0001]),
        localExtra: stripExtra(entry.localExtra, [0x7075, 0x0001]),
      };
    }
    if (entry.data !== e.data) fresh.add(name);
    out.push(entry);
  }
  // no entry names in the message: it goes into the report, and a name can hold a person's name
  if (leftOut) {
    const message = leftOut === 1 ? 'A file in the archive was left out: it cannot be checked' : `${leftOut} files in the archive were left out: they cannot be checked`;
    ctx.issue({ level: 'warn', code: 'entry-left-out', message });
  }
  if (ctx.mode === 'scan') return input;
  const bytes = writeZip(out);
  written.set(bytes, fresh);
  return bytes;
}

/** The entries each written archive packed anew; the others keep the bytes read and checked on input. */
const written = new WeakMap<Uint8Array, ReadonlySet<string>>();

export const zipHandler: FormatHandler = {
  id: 'zip',
  accepts: (name) => extOf(name) === 'zip',
  process: processZip,
  verify: async (output): Promise<VerifyResult> => {
    try {
      const a = readZip(output);
      const fresh = written.get(output);
      for (const e of a.entries) if (!e.name.endsWith('/') && (!fresh || fresh.has(e.name))) entryBytes(e);
      return { ok: true, problems: [] };
    } catch (e) {
      return { ok: false, problems: [(e as Error).message] };
    }
  },
};
