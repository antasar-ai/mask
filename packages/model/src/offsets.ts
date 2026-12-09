// Character offsets for byte-level BPE tokens. The tokenizer gives token strings in the GPT-2
// byte alphabet; each character stands for one byte of the UTF-8 text.

let byteOf: Map<string, number> | undefined;

/** The inverse of GPT-2's bytes_to_unicode table. */
function byteTable(): Map<string, number> {
  if (byteOf) return byteOf;
  const bs: number[] = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  byteOf = new Map(bs.map((b, i) => [String.fromCharCode(cs[i]!), b]));
  return byteOf;
}

/** Bytes per token. Throws when a token is not in the byte alphabet (a special token). */
export function tokenByteLengths(tokens: string[]): number[] {
  const t = byteTable();
  return tokens.map((tok) => {
    let n = 0;
    for (const ch of tok) {
      if (!t.has(ch)) throw new Error(`token outside the byte alphabet: ${JSON.stringify(tok)}`);
      n++;
    }
    return n;
  });
}

/**
 * Start and end character offsets (UTF-16) of each token in text. A token that ends inside a
 * multi-byte character is widened to cover the whole character.
 */
export function tokenOffsets(text: string, tokens: string[]): { start: Int32Array; end: Int32Array } {
  const lens = tokenByteLengths(tokens);
  // char index for every byte offset
  const bytes = new TextEncoder().encode(text);
  const byteToChar = new Int32Array(bytes.length + 1);
  let b = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!;
    const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    for (let k = 0; k < len; k++) byteToChar[b + k] = i;
    b += len;
    if (cp > 0xffff) i++;
  }
  byteToChar[bytes.length] = text.length;
  const total = lens.reduce((a, x) => a + x, 0);
  if (total !== bytes.length) throw new Error(`tokens cover ${total} bytes, text has ${bytes.length}`);
  const start = new Int32Array(tokens.length);
  const end = new Int32Array(tokens.length);
  let at = 0;
  for (let t = 0; t < tokens.length; t++) {
    start[t] = byteToChar[at]!;
    at += lens[t]!;
    // end: first char that starts at or after this byte
    let e = byteToChar[at]!;
    if (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) e = nextCharStart(byteToChar, bytes, at);
    end[t] = e;
  }
  return { start, end };
}

function nextCharStart(byteToChar: Int32Array, bytes: Uint8Array, at: number): number {
  let k = at;
  while (k < bytes.length && (bytes[k]! & 0xc0) === 0x80) k++;
  return byteToChar[k]!;
}
