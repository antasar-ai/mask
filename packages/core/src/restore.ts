// The restore file (.antasar): substitute → original pairs as plain JSON. Having the file is enough to put the
// real names back, so it holds them as plainly as the original files do. It is downloaded separately from the
// masked copy and never written into the output folder.

import type { RestoreEntry } from './mask.ts';
import { applyEdits, type Edit } from './types.ts';
import { Matcher } from './text/matcher.ts';
import { matchCase } from './text/normalize.ts';
import { fromUtf8, utf8 } from './formats/encoding.ts';

export interface RestoreData {
  format: 'antasar-restore';
  /** 2: plain JSON. Version 1 files (a password envelope) are not read. */
  version: 2;
  created: string;
  /** Seed and settings, so a later run gives the same people the same substitutes. */
  seed: string;
  style: 'realistic' | 'placeholder';
  entries: RestoreEntry[];
  /** Each saved file: its path in the copy, its original path and when the original was last modified. A save into a
   * folder cannot set file dates, and a created date is not visible to a browser at all. Missing in older files. */
  files?: RestoreFile[];
}

export interface RestoreFile {
  /** Path in the masked copy. */
  path: string;
  /** Path of the original file, as selected. */
  original: string;
  /** Last modified, ISO 8601 in UTC. */
  modified: string;
}

/** The files part of a restore file, by path in the copy; times a Date cannot hold are left out. */
export function restoreFiles(list: Iterable<{ path: string; original: string; modified: number }>): RestoreFile[] {
  const out: RestoreFile[] = [];
  for (const f of list) {
    const d = new Date(f.modified);
    if (Number.isFinite(d.getTime())) out.push({ path: f.path, original: f.original, modified: d.toISOString() });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function writeRestoreFile(data: RestoreData): Uint8Array {
  return utf8(JSON.stringify(data, null, 1));
}

/** Reads a restore file; anything else throws 'Not a restore file'. */
export function readRestoreFile(bytes: Uint8Array): RestoreData {
  let data: Partial<RestoreData> | undefined;
  try {
    data = JSON.parse(fromUtf8(bytes)) as Partial<RestoreData>;
  } catch {
    // not JSON: not a restore file either
  }
  if (data?.format !== 'antasar-restore' || data.version !== 2 || typeof data.seed !== 'string' || !Array.isArray(data.entries)) throw new Error('Not a restore file');
  return data as RestoreData;
}

/** Puts real names back into text produced from masked data, e.g. an AI's answer. */
const SIBILANT = /(?:s|ß|x|z|ce)$/i;

/** A stand-in as the masked files mark it, with an AI's spaces or line break inside: [[Jonas Becker]]. */
const MARK = /\[\[\s*([^\[\]\n]{1,120}?)\s*\]\]/g;
/** What a removed detail is marked as: [[phone]], [[iban]], [[id]], [[secret]], [[date]], [[address]]. */
const PLACEHOLDER = /^(?:phone|iban|id|secret|date|address|email)$/;

export class Restorer {
  private matcher: Matcher<RestoreEntry>;
  constructor(entries: RestoreEntry[]) {
    this.matcher = new Matcher(
      entries.flatMap((e) => {
        // initials only as written (JT, not "jt" inside a word or sentence)
        const list = [{ text: e.substitute, caseSensitive: e.type === 'initials', value: e }];
        // genitives: Beckers → Müllers, Heß' → Müllers, Nowaks → Kloß'
        if (e.type === 'first' || e.type === 'last') {
          const original = SIBILANT.test(e.original) ? `${e.original}'` : `${e.original}s`;
          const genitive = SIBILANT.test(e.substitute) ? `${e.substitute}'` : `${e.substitute}s`;
          list.push({ text: genitive, caseSensitive: false, value: { ...e, original, substitute: genitive } });
        }
        return list;
      }),
    );
  }

  /** Where the real names go back in; also the Rewrite for putting names back into a document.
   * A marked stand-in, [[Jonas Becker]]s, loses its marks: Max Müllers. A mark around anything unknown stays as written. */
  edits(text: string): Edit[] {
    const out: Edit[] = [];
    let at = 0;
    for (const m of text.matchAll(MARK)) {
      if (m.index < at) continue;
      out.push(...this.plain(text.slice(at, m.index), at));
      const inner = m[1]!;
      let end = m.index + m[0].length;
      // the genitive outside the marks goes with the name: [[Becker]]s, [[Heß]]'
      const tail = /^(?:s|['’])(?![\p{L}])/u.exec(text.slice(end))?.[0];
      const whole = tail ? this.plain(inner + tail, 0) : [];
      let e = this.plain(inner, 0);
      let src = inner;
      if (whole.length === 1 && whole[0]!.start === 0 && whole[0]!.end === inner.length + tail!.length) {
        e = whole;
        src = inner + tail;
        end += tail!.length;
      }
      if (e.length) out.push({ start: m.index, end, text: applyEdits(src, e) });
      // [[phone]]: the number never comes back; the placeholder stays, as the unmarked copy writes it
      else if (PLACEHOLDER.test(inner)) out.push({ start: m.index, end, text: `[${inner}]` });
      at = end;
    }
    out.push(...this.plain(text.slice(at), at));
    return out;
  }

  private plain(text: string, offset: number): Edit[] {
    return this.matcher.find(text).map((h) => ({ start: offset + h.start, end: offset + h.end, text: matchCase(h.pattern.value.original, text.slice(h.start, h.end)) }));
  }

  restore(text: string): { text: string; count: number } {
    const edits = this.edits(text);
    return { text: applyEdits(text, edits), count: edits.length };
  }

}
