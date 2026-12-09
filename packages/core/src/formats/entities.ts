// Character references of HTML and XML: one decoder for both.
// HTML follows the browser: named references from the table below, numeric references with the
// windows-1252 mapping of 128-159, invalid code points as U+FFFD, and a few names without ';'.
// XML knows five names; a numeric reference that names no code point stays as written.

const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';

export const HTML_ENTITIES: Record<string, string> = (() => {
  const t: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '‌',
    zwj: '‍', lrm: '‎', rlm: '‏', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’',
    sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', dagger: '†', Dagger: '‡', bull: '•',
    hellip: '…', permil: '‰', prime: '′', Prime: '″', lsaquo: '‹', rsaquo: '›', oline: '‾',
    euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
    OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', fnof: 'ƒ', circ: 'ˆ',
    tilde: '˜', Zcaron: 'Ž', zcaron: 'ž', minus: '−', check: '✓', hyphen: '‐',
  };
  LATIN1.split(' ').forEach((name, i) => (t[name] = String.fromCharCode(160 + i)));
  return t;
})();

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const C1_1252: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030,
  0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/** Names a browser also reads without the ';'. */
const NO_SEMI = new Set(['amp', 'lt', 'gt', 'quot', 'nbsp']);

const HTML_REF = /&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]{0,31})(;?)/y;
const XML_REF = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g;

function codeOf(body: string): number {
  return body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
}

/** The text of an HTML reference ("#252", "uuml" and whether a ';' followed), or undefined when it is none. */
function htmlRef(body: string, semi: boolean): string | undefined {
  if (body[0] === '#') {
    let code = codeOf(body);
    code = C1_1252[code] ?? code;
    if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd;
    return String.fromCodePoint(code);
  }
  return semi || NO_SEMI.has(body) ? HTML_ENTITIES[body] : undefined;
}

export interface Decoded {
  text: string;
  /** pos[i] is the raw offset where decoded unit i starts; pos[text.length] is the raw length. */
  pos: Int32Array;
}

/** Decodes HTML character references and keeps the raw offset of every decoded UTF-16 unit. */
export function decodeHtml(raw: string): Decoded {
  const n = raw.length;
  let amp = raw.indexOf('&');
  if (amp < 0) {
    const pos = new Int32Array(n + 1);
    for (let i = 0; i <= n; i++) pos[i] = i;
    return { text: raw, pos };
  }
  const pos = new Int32Array(n + 1);
  let text = '';
  let len = 0;
  let i = 0;
  while (amp >= 0) {
    HTML_REF.lastIndex = amp;
    const m = HTML_REF.exec(raw);
    const val = m ? htmlRef(m[1]!, m[2] === ';') : undefined;
    if (val === undefined) {
      amp = raw.indexOf('&', amp + 1);
      continue;
    }
    // the plain run before the reference
    text += raw.slice(i, amp);
    for (let k = i; k < amp; k++) pos[len++] = k;
    text += val;
    for (let k = 0; k < val.length; k++) pos[len++] = amp;
    i = amp + m![0].length;
    amp = raw.indexOf('&', i);
  }
  text += raw.slice(i);
  for (let k = i; k < n; k++) pos[len++] = k;
  pos[len] = n;
  return { text, pos: pos.subarray(0, len + 1) };
}

/** Decodes HTML character references. */
export function decodeHtmlEntities(s: string): string {
  return s.indexOf('&') < 0 ? s : decodeHtml(s).text;
}

/** Decodes XML character references; one that names no code point (&#99999999;) stays as written. */
export function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(XML_REF, (m, e: string) => {
    if (e[0] !== '#') return XML_ENTITIES[e] ?? m;
    const code = codeOf(e);
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}
