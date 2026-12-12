// The restore file: substitute → original pairs, optionally encrypted with a password.
// It is downloaded separately from the masked copy and never written into the output folder.

import type { RestoreEntry } from './mask.ts';
import { applyEdits, type Edit } from './types.ts';
import { Matcher } from './text/matcher.ts';
import { matchCase } from './text/normalize.ts';
import { fromUtf8, utf8 } from './formats/encoding.ts';

export interface RestoreData {
  format: 'antasar-restore';
  version: 1;
  created: string;
  /** Seed and settings, so a later run gives the same people the same substitutes. */
  seed: string;
  style: 'realistic' | 'placeholder';
  entries: RestoreEntry[];
}

interface Envelope {
  format: 'antasar-restore';
  version: 1;
  encrypted: boolean;
  kdf?: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  iv?: string;
  data: string; // JSON, or base64 ciphertext
}

const ITERATIONS = 600_000;

export async function writeRestoreFile(data: RestoreData, password?: string): Promise<Uint8Array> {
  const json = JSON.stringify(data);
  let env: Envelope;
  if (password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt, ITERATIONS);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ab(iv) }, key, ab(utf8(json))));
    env = { format: 'antasar-restore', version: 1, encrypted: true, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS, salt: b64(salt) }, iv: b64(iv), data: b64(ct) };
  } else {
    env = { format: 'antasar-restore', version: 1, encrypted: false, data: json };
  }
  return utf8(JSON.stringify(env, null, 1));
}

export async function readRestoreFile(bytes: Uint8Array, password?: string): Promise<RestoreData> {
  const env = JSON.parse(fromUtf8(bytes)) as Envelope;
  if (env.format !== 'antasar-restore') throw new Error('Not a restore file');
  if (!env.encrypted) return JSON.parse(env.data) as RestoreData;
  if (!password) throw new Error('This restore file needs its password');
  const key = await deriveKey(password, unb64(env.kdf!.salt), env.kdf!.iterations);
  try {
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ab(unb64(env.iv!)) }, key, ab(unb64(env.data))));
    return JSON.parse(fromUtf8(pt)) as RestoreData;
  } catch {
    throw new Error('Wrong password');
  }
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number) {
  const base = await crypto.subtle.importKey('raw', ab(utf8(password)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: ab(salt), iterations, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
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

/** A copy backed by a plain ArrayBuffer, as WebCrypto's types require. */
function ab(u: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(u);
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
