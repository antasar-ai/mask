// %XX escapes in links: "Max%20M%C3%BCller", "tel:+49%2089%20123456", "anna%40helix.de".

import { utf8 } from '../formats/encoding.ts';

export const ESCAPE = /%[0-9A-Fa-f]{2}/;
const ESCAPES = /(?:%[0-9A-Fa-f]{2})+/y;
const LATIN1 = new TextDecoder('windows-1252');

/** Escapes decoded as UTF-8, a byte that is no UTF-8 as Windows-1252; at[k] is the raw offset of text offset k. */
export function percentDecode(s: string): { text: string; at: number[] } {
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < s.length; ) {
    ESCAPES.lastIndex = i;
    const run = ESCAPES.exec(s);
    if (!run) {
      at.push(i);
      text += s[i++];
      continue;
    }
    const bytes = Uint8Array.from(run[0].slice(1).split('%'), (h) => parseInt(h, 16));
    for (let b = 0; b < bytes.length; ) {
      const lead = bytes[b]!;
      const n = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
      let ch: string | undefined;
      if (n && b + n <= bytes.length) {
        try {
          ch = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(b, b + n));
        } catch {
          ch = undefined;
        }
      }
      const len = ch === undefined ? 1 : n;
      ch ??= LATIN1.decode(bytes.subarray(b, b + 1));
      // both halves of a surrogate pair start where the character starts: an edit never splits an escape
      for (let k = 0; k < ch.length; k++) at.push(i + b * 3);
      text += ch;
      b += len;
    }
    i += run[0].length;
  }
  at.push(s.length);
  return { text, at };
}

/** Escapes what a URL cannot hold as it is: spaces, brackets, non-ASCII letters, %. */
export function percentEncode(s: string): string {
  return s.replace(/[^A-Za-z0-9\-._~!$&'()*+,;=:@/\\?#]+/g, (m) => [...utf8(m)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
}
