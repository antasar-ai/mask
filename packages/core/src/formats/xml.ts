// A byte-preserving XML tokenizer. Untouched tokens are written back exactly as read,
// so a file that needs no edits round-trips identically. It is not a validating parser.

export type XmlTokenType = 'text' | 'open' | 'close' | 'selfclose' | 'cdata' | 'comment' | 'pi' | 'doctype';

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
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError('unterminated comment');
      out.push({ type: 'comment', raw: xml.slice(lt, end + 3) });
      i = end + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError('unterminated CDATA');
      out.push({ type: 'cdata', raw: xml.slice(lt, end + 3) });
      i = end + 3;
    } else if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError('unterminated processing instruction');
      out.push({ type: 'pi', raw: xml.slice(lt, end + 2) });
      i = end + 2;
    } else if (xml.startsWith('<!', lt)) {
      const end = findTagEnd(xml, lt + 2, true);
      out.push({ type: 'doctype', raw: xml.slice(lt, end + 1) });
      i = end + 1;
    } else {
      const end = findTagEnd(xml, lt + 1, false);
      const raw = xml.slice(lt, end + 1);
      if (raw[1] === '/') {
        out.push({ type: 'close', raw, name: raw.slice(2, -1).trim() });
      } else {
        const selfclose = raw[raw.length - 2] === '/';
        const m = /^<([^\s/>]+)/.exec(raw);
        if (!m) throw new XmlError(`bad tag ${raw.slice(0, 40)}`);
        out.push({ type: selfclose ? 'selfclose' : 'open', raw, name: m[1] });
      }
      i = end + 1;
    }
  }
  return out;
}

/** Finds the closing '>' of a tag, skipping quoted attribute values (and brackets inside a DOCTYPE). */
function findTagEnd(xml: string, from: number, doctype: boolean): number {
  let quote = '';
  let depth = 0;
  for (let i = from; i < xml.length; i++) {
    const c = xml[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (doctype && c === '[') depth++;
    else if (doctype && c === ']') depth--;
    else if (c === '>' && depth <= 0) return i;
  }
  throw new XmlError('unterminated tag');
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

export function joinXml(tokens: readonly XmlToken[]): string {
  let s = '';
  for (const t of tokens) s += t.raw;
  return s;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return NAMED[e] ?? m;
  });
}

export function encodeText(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

export function encodeAttr(s: string, quote: '"' | "'" = '"'): string {
  return encodeText(s).replace(quote === '"' ? /"/g : /'/g, quote === '"' ? '&quot;' : '&apos;');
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

export function getAttr(rawTag: string, name: string): string | undefined {
  return parseAttrs(rawTag).find((a) => a.name === name)?.value;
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
  const stack: string[] = [];
  for (const t of tokens) {
    if (t.type === 'open') stack.push(t.name!);
    else if (t.type === 'close') {
      const top = stack.pop();
      if (top !== t.name) return `mismatched </${t.name}>, expected </${top ?? ''}>`;
    }
  }
  return stack.length ? `unclosed <${stack[stack.length - 1]}>` : undefined;
}
