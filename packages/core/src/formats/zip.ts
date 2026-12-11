// ZIP archives: every entry goes through ctx.recurse, entry names are rewritten per path component.
// Reader and writer in zipio.ts keep entry order, times, attributes, extra fields and unchanged
// entries' compressed bytes exactly. The archive is always written anew, without its comments.

import { SkipFileError, UnsupportedPartError, type FormatHandler, type HandlerContext, type VerifyResult } from '../types.ts';
import { extOf, utf8 } from './encoding.ts';
import { IMAGE_EXT, isSystemFile } from './media.ts';
import { stripImageMetadata } from './imagemeta.ts';
import { rewriteText } from './text.ts';
import { entryBytes, readZip, stripExtra, withContent, writeZip, type ZipEntry } from './zipio.ts';

export { readZip, ZIP_LIMITS } from './zipio.ts';

const FORBIDDEN_NAME_CHARS = '/\\:*?"<>|';

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function processZip(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  const archive = readZip(input);
  // Name components: each distinct component is one segment, rewritten the same way everywhere.
  const renamed = new Map<string, string>();
  // .DS_Store, Thumbs.db, desktop.ini, __MACOSX/ and ._ AppleDouble files are left out of the output. A name
  // written on Windows may separate folders with backslashes, which unpackers read as folders: so do we.
  const entries = archive.entries.filter((e) => !isSystemFile(e.name)).map((e) => (e.name.includes('\\') ? { ...e, name: e.name.replace(/\\/g, '/') } : e));
  for (const e of entries) {
    const comps = e.name.split('/');
    comps.forEach((c, i) => {
      if (!c || renamed.has(c)) return;
      const loc = `${comps.slice(0, i + 1).join('/')}#name`;
      const out = rewriteText(ctx.rewrite, c, loc, { kind: 'file-name', limits: { forbidden: FORBIDDEN_NAME_CHARS } });
      renamed.set(c, out === undefined ? c : out.replace(/[/\\:*?"<>|\r\n]/g, '_'));
    });
  }
  const out: ZipEntry[] = [];
  const fresh = new Set<string>();
  let leftOut = 0;
  const targets = entries.map((e) =>
    e.name
      .split('/')
      .map((c) => (c ? (renamed.get(c) ?? c) : c))
      .join('/'),
  );
  // Every output name, lowercased (unpacking on Windows or macOS ignores case). Names that stay are
  // reserved first, so a renamed entry never lands on one that comes later in the archive.
  const usedNames = new Set<string>(entries.filter((e, i) => targets[i] === e.name).map((e) => e.name.toLowerCase()));
  for (const [i, e] of entries.entries()) {
    let name = targets[i]!;
    if (name !== e.name && !e.name.endsWith('/')) {
      // Two names that became the same get a number (folders that meet are merged).
      const base = name;
      for (let n = 2; usedNames.has(name.toLowerCase()); n++) {
        const dot = base.lastIndexOf('.');
        name = dot > base.lastIndexOf('/') + 1 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
      }
    }
    usedNames.add(name.toLowerCase());
    const isDir = e.name.endsWith('/');
    let entry: ZipEntry = e;
    if (!isDir && e.usize > 0) {
      let bytes: Uint8Array | undefined;
      let result: Uint8Array | null;
      try {
        bytes = entryBytes(e);
        result = await ctx.recurse(e.name, bytes);
      } catch (err) {
        // an entry its handler refuses (encrypted, scanned, an older format) or stored with a method we
        // cannot unpack cannot be checked: it is left out, like one no handler reads
        const unreadable = err instanceof SkipFileError && (bytes !== undefined || err.reason === 'zip-unsupported');
        if (!unreadable && !(err instanceof UnsupportedPartError)) throw err;
        result = null;
      }
      if (result === null) {
        if (bytes && IMAGE_EXT.has(extOf(e.name))) {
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
    if (name !== e.name || e.rawName.includes(0x5c)) {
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
