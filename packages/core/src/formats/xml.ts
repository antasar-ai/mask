// A byte-preserving XML tokenizer. Untouched tokens are written back exactly as read,
// so a file that needs no edits round-trips identically. It is not a validating parser.

import { decodeEntities } from './entities.ts';

export { decodeEntities };

/** 'raw': HTML only, the content of script and style. */
export type XmlTokenType = 'text' | 'open' | 'close' | 'selfclose' | 'cdata' | 'comment' | 'pi' | 'doctype' | 'raw';

export interface XmlToken {
  type: XmlTokenType;
  /** Exact source text of the token. Replace it to change the output. */
  raw: string;
  /** Qualified element name for open, close and selfclose tags, e.g. "w:t". */
  name?: string;
}

export function tokenizeXml(xml: string): XmlToken[] {
  const out: XmlToken[] = [];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      out.push({ type: 'text', raw: xml.slice(i) });
      break;
    }
    if (lt > i) out.push({ type: 'text', raw: xml.slice(i, lt) });
    const c1 = xml.charCodeAt(lt + 1);
    if (c1 === 33 /* ! */ && xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError('unterminated comment');
      out.push({ type: 'comment', raw: xml.slice(lt, end + 3) });
      i = end + 3;
    } else if (c1 === 33 && xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError('unterminated CDATA');
      out.push({ type: 'cdata', raw: xml.slice(lt, end + 3) });
      i = end + 3;
    } else if (c1 === 63 /* ? */) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError('unterminated processing instruction');
      out.push({ type: 'pi', raw: xml.slice(lt, end + 2) });
      i = end + 2;
    } else if (c1 === 33) {
      const end = findTagEnd(xml, lt + 2, true);
      out.push({ type: 'doctype', raw: xml.slice(lt, end + 1) });
      i = end + 1;
    } else {
      const end = findTagEnd(xml, lt + 1, false);
      const raw = xml.slice(lt, end + 1);
      if (c1 === 47 /* / */) {
        out.push({ type: 'close', raw, name: raw.slice(2, -1).trim() });
      } else {
        const selfclose = end - 1 > lt && xml.charCodeAt(end - 1) === 47;
        // the name runs to the first whitespace, / or >
        let k = lt + 1;
        while (k < end && !isNameStop(xml.charCodeAt(k))) k++;
        if (k === lt + 1) throw new XmlError(`bad tag ${raw.slice(0, 40)}`);
        out.push({ type: selfclose ? 'selfclose' : 'open', raw, name: xml.slice(lt + 1, k) });
      }
      i = end + 1;
    }
  }
  return out;
}

/** What ends a tag name: '/', '>' or a character JavaScript's \s matches. */
function isNameStop(c: number): boolean {
  if (c === 47 || c === 62 || c === 32 || (c >= 9 && c <= 13)) return true;
  if (c < 0xa0) return false;
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

/** Finds the closing '>' of a tag, skipping quoted attribute values (and brackets inside a DOCTYPE). */
function findTagEnd(xml: string, from: number, doctype: boolean): number {
  let depth = 0;
  const n = xml.length;
  for (let i = from; i < n; i++) {
    const c = xml.charCodeAt(i);
    if (c === 62 /* > */) {
      if (depth <= 0) return i;
    } else if (c === 34 || c === 39) {
      const q = xml.indexOf(c === 34 ? '"' : "'", i + 1);
      if (q < 0) break;
      i = q;
    } else if (doctype) {
      if (c === 91) depth++;
      else if (c === 93) depth--;
    }
  }
  throw new XmlError('unterminated tag');
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

export function encodeText(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

/** Line breaks and tabs as references: written plainly, a reader turns them into spaces. */
export function encodeAttr(s: string, quote: '"' | "'" = '"'): string {
  return encodeText(s)
    .replace(quote === '"' ? /"/g : /'/g, quote === '"' ? '&quot;' : '&apos;')
    .replace(/[\n\r\t]/g, (c) => (c === '\n' ? '&#10;' : c === '\r' ? '&#13;' : '&#9;'));
}

export interface XmlAttr {
  name: string;
  value: string; // decoded
  /** Offsets of the raw value (between the quotes) inside the tag's raw text. */
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'";
}

export function parseAttrs(rawTag: string): XmlAttr[] {
  const attrs: XmlAttr[] = [];
  const re = /([^\s=/<>"']+)\s*=\s*(["'])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawTag))) {
    const quote = m[2] as '"' | "'";
    const valueStart = m.index + m[0].length;
    const valueEnd = rawTag.indexOf(quote, valueStart);
    if (valueEnd < 0) break;
    attrs.push({ name: m[1]!, value: decodeEntities(rawTag.slice(valueStart, valueEnd)), valueStart, valueEnd, quote });
    re.lastIndex = valueEnd + 1;
  }
  return attrs;
}

/** Returns the tag with one attribute value replaced (value given decoded). */
export function setAttr(rawTag: string, attr: XmlAttr, value: string): string {
  return rawTag.slice(0, attr.valueStart) + encodeAttr(value, attr.quote) + rawTag.slice(attr.valueEnd);
}

/** Local name without namespace prefix: "w:t" -> "t". */
export function localName(name: string | undefined): string {
  if (!name) return '';
  const i = name.indexOf(':');
  return i < 0 ? name : name.slice(i + 1);
}

/** Cheap well-formedness check: tags balance. Used by verify(). */
export function checkBalanced(xml: string): string | undefined {
  let tokens: XmlToken[];
  try {
    tokens = tokenizeXml(xml);
  } catch (e) {
    return (e as Error).message;
  }
  return checkTokens(tokens);
}

/** Tags balance in tokens already read; a void element (HTML-style <br> in VML) needs no close tag. */
export function checkTokens(tokens: readonly XmlToken[], isVoid?: (name: string) => boolean): string | undefined {
  const stack: string[] = [];
  for (const t of tokens) {
    if (t.type === 'open' && !isVoid?.(t.name!)) stack.push(t.name!);
    else if (t.type === 'close') {
      const top = stack.pop();
      if (top !== t.name) return `mismatched </${t.name}>, expected </${top ?? ''}>`;
    }
  }
  return stack.length ? `unclosed <${stack[stack.length - 1]}>` : undefined;
}
