// Office packages on top of the shared ZIP module (../zipio.ts): the same limits and CRC checks as ZIP
// archives. Unchanged entries keep their compressed bytes, so a part we do not touch stays
// byte-identical in the output. Errors keep the Office reasons (corrupt, encrypted, too-large).

import { SkipFileError } from '../../types.ts';
import { entryBytes, readZip as readArchive, withContent, writeZip as writeArchive, type ZipEntry as RawEntry } from '../zipio.ts';

export { crc32, isCompoundFile, isZip } from '../zipio.ts';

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
