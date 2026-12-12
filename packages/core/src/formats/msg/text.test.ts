import { describe, expect, it } from 'vitest';
import type { Segment } from '../../types.ts';
import { wordRewrite } from '../../testing.ts';
import { decodeEncodedWords, encodeUnstructured, paramValue, parseAddressList, parseStructured } from './mime-headers.ts';
import { decodeHtml } from '../entities.ts';
import { htmlToText, rewriteHtml } from '../html.ts';
import { checkRtf, rewriteRtf, rtfText } from './rtf.ts';
import { decodeCharset, decodeQP, encodeCharset, encodeQP } from './charset.ts';

function run(fn: (o: { loc: string; rewrite: (s: Segment) => ReturnType<ReturnType<typeof wordRewrite>> }) => string | undefined, map: Record<string, string>) {
  const segs: Segment[] = [];
  const rw = wordRewrite(map);
  const out = fn({
    loc: 'x',
    rewrite: (s) => {
      segs.push(s);
      return rw(s);
    },
  });
  return { out, segs };
}

describe('RTF', () => {
  it('decodes \\\'xx in the code page, \\uN with \\uc fallbacks and keeps markup', () => {
    const rtf =
      "{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\fnil\\fcharset0 Calibri;}{\\f1\\fnil\\fcharset238 Arial CE;}}" +
      "{\\info{\\author Hans Weber}{\\title Notiz}}\\pard\\f0 Gr\\'fc\\'dfe J\\'fcrgen M\\'fcller\\par\\uc1 \\u321?ukasz \\f1 Nowak \\'b3\\'f3d\\'9f\\par}";
    const { text, info } = rtfText(rtf);
    expect(text).toBe('Grüße Jürgen Müller\nŁukasz Nowak łódź');
    expect(info).toEqual({ charset: 'windows-1252', fromHtml: false, fromText: false });
    const { out, segs } = run((o) => rewriteRtf(rtf, o), { Müller: 'Weiß', Łukasz: 'Lars', Jürgen: 'Zoë', łódź: 'Kraków', Weber: 'Kurz' });
    expect(segs.map((s) => [s.loc, s.ctx.kind, s.text])).toEqual([
      ['x#p0', 'paragraph', 'Grüße Jürgen Müller\nŁukasz Nowak łódź'],
      ['x#author0', 'metadata', 'Hans Weber'],
      ['x#title1', 'metadata', 'Notiz'],
    ]);
    expect(out).toContain("Gr\\'fc\\'dfe Zo\\'eb Wei\\'df\\par");
    expect(out).toContain('\\uc1 Lars \\f1 Nowak ');
    expect(out).toContain("Krak\\'f3w\\par"); // ó exists in windows-1250 as well
    expect(out).toContain('{\\author Hans Kurz}');
    expect(rtfText(out!).text).toBe('Grüße Zoë Weiß\nLars Nowak Kraków');
    expect(checkRtf(out!)).toBeUndefined();
  });

  it('rewrites the HTML encapsulated in RTF (\\fromhtml1) including link targets', () => {
    const rtf =
      '{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\deff0{\\fonttbl{\\f0\\fswiss Arial;}}\\uc1\\pard\\plain' +
      '{\\*\\htmltag19 <html>}{\\*\\htmltag64 <p>}\\htmlrtf {\\htmlrtf0 Hallo Hans Weber,\\htmlrtf }\\htmlrtf0 {\\*\\htmltag72 </p>}\\htmlrtf \\par \\htmlrtf0' +
      '{\\*\\htmltag84 <a href="mailto:hans.weber@example.com">}\\htmlrtf {\\field{\\*\\fldinst{HYPERLINK "mailto:hans.weber@example.com"}}{\\fldrslt\\cf1\\ul \\htmlrtf0 hans.weber@example.com\\htmlrtf }\\htmlrtf0 \\htmlrtf }\\htmlrtf0 {\\*\\htmltag92 </a>}' +
      '{\\*\\htmltag27 </html>}}';
    const { out, segs } = run((o) => rewriteRtf(rtf, o), { Weber: 'Kurz', 'hans.weber@example.com': 'hk@example.org' });
    expect(segs.filter((s) => s.ctx.kind === 'paragraph').map((s) => s.text)).toEqual(['Hallo Hans Weber,', 'hans.weber@example.com']);
    expect(segs.filter((s) => s.ctx.kind === 'attribute').map((s) => s.text)).toEqual(['mailto:hans.weber@example.com', 'mailto:hans.weber@example.com']);
    expect(out).toContain('<a href="mailto:hk@example.org">');
    expect(out).toContain('HYPERLINK "mailto:hk@example.org"');
    expect(out).toContain('\\htmlrtf0 Hallo Hans Kurz,');
    expect(out).not.toMatch(/weber/i);
  });

  it('returns undefined when nothing changes and reports broken RTF', () => {
    expect(run((o) => rewriteRtf('{\\rtf1 Hallo\\par}', o), {}).out).toBeUndefined();
    expect(checkRtf('{\\rtf1 Hallo')).toMatch(/brace/);
    expect(checkRtf('Hallo')).toBeTypeOf('string');
  });
});

describe('HTML', () => {
  it('groups text by blocks, keeps entities and markup, rewrites attributes', () => {
    const html =
      '<html><head><title>Termin Weber</title><meta name="author" content="Hans Weber"><style>p{color:red}</style></head>' +
      '<body><div>Hallo&nbsp;Hans <b>We</b>ber,</div><p>Gr&uuml;&szlig;e<br>Eva &amp; Co</p><!-- notiert von Hans Weber -->' +
      '<a href="mailto:hans.weber@example.com" title="Hans Weber">Mail</a><img src="cid:x" alt="Bild"><script>var weber=1</script></body></html>';
    const { out, segs } = run((o) => rewriteHtml(html, o), { Weber: 'Kurz', 'hans.weber@example.com': 'hk@example.org', Eva: 'Ida' });
    expect(segs.map((s) => [s.ctx.kind, s.ctx.field ?? '', s.text])).toEqual([
      ['subject', 'title', 'Termin Weber'],
      ['metadata', 'author', 'Hans Weber'],
      ['paragraph', '', 'Hallo Hans Weber,'],
      ['paragraph', '', 'Grüße\nEva & Co'],
      ['text', 'comment', 'notiert von Hans Weber'],
      // attributes of inline elements come before the text block that holds them
      ['attribute', 'href', 'mailto:hans.weber@example.com'],
      ['attribute', 'title', 'Hans Weber'],
      ['attribute', 'alt', 'Bild'],
      ['paragraph', '', 'Mail'],
    ]);
    expect(out).toContain('<div>Hallo&nbsp;Hans <b>Kurz</b>,</div>');
    expect(out).toContain('<p>Gr&uuml;&szlig;e<br>Ida &amp; Co</p>');
    expect(out).toContain('<a href="mailto:hk@example.org" title="Hans Kurz">');
    expect(out).toContain('<script>var weber=1</script>');
    expect(out).toContain('<title>Termin Kurz</title>');
    expect(out).toContain('<!-- notiert von Hans Kurz -->');
    expect(htmlToText(out!)).toContain('Hallo Hans Kurz,');
  });

  it('decodes entities without a semicolon only where browsers do', () => {
    expect(decodeHtml('a&amp b &uuml c &#252; &#x00FC; &notanentity;').text).toBe('a& b &uuml c ü ü &notanentity;');
    expect(decodeHtml('&#150;').text).toBe('–');
  });

  it('encodes replacements that the charset cannot hold as numeric references', () => {
    const { out } = run((o) => rewriteHtml('<p>Hans Weber</p>', { ...o, canEncode: (c) => c.charCodeAt(0) < 128 }), { Weber: 'Weiß' });
    expect(out).toBe('<p>Hans Wei&#223;</p>');
  });
});

describe('MIME helpers', () => {
  it('decodes encoded words, joining split multibyte characters', () => {
    expect(decodeEncodedWords('=?utf-8?B?SsO8?= =?utf-8?B?cmdlbg==?= Müller')).toBe('Jürgen Müller');
    expect(decodeEncodedWords('=?ISO-8859-1?Q?Gr=FC=DFe?= aus =?windows-1252?Q?=80?=')).toBe('Grüße aus €');
    expect(encodeUnstructured('Termin – Müller', 'Q')).toBe('Termin =?utf-8?Q?=E2=80=93_M=C3=BCller?=');
    expect(decodeEncodedWords('Termin =?utf-8?Q?=E2=80=93_M=C3=BCller?=')).toBe('Termin – Müller');
  });

  it('parses address lists with groups, comments and quoted names', () => {
    const v = ' "Weber, Hans" <hw@example.com>, Team: a@example.com, (Eva) eva@example.com;, broken';
    const list = parseAddressList(v).map((a) => ({ display: a.display && v.slice(a.display.start, a.display.end), addr: a.addr && v.slice(a.addr.start, a.addr.end) }));
    expect(list).toEqual([
      { display: '"Weber, Hans"', addr: 'hw@example.com' },
      { display: undefined, addr: 'a@example.com' },
      { display: undefined, addr: 'eva@example.com' },
      { display: undefined, addr: 'broken' }, // a bare word is taken as an address
    ]);
  });

  it('reads RFC 2231 parameters', () => {
    const ps = parseStructured(" attachment; filename*0*=iso-8859-1''Gr%FC; filename*1=sse.txt; size=12");
    expect(paramValue(ps, 'filename')).toBe('Grüsse.txt');
    expect(paramValue(parseStructured(' text/plain; name="=?utf-8?Q?M=C3=BCller.txt?="'), 'name')).toBe('Müller.txt');
  });

  it('round-trips quoted-printable and single-byte charsets', () => {
    const bytes = encodeCharset('Grüße – Müller € ok   \n.Punkt', 'windows-1252')!;
    expect(decodeCharset(decodeQP(encodeQP(bytes, '\r\n', false)), 'windows-1252')).toBe('Grüße – Müller € ok   \r\n.Punkt');
    expect(encodeCharset('Łukasz', 'iso-8859-1')).toBeNull();
    expect(decodeCharset(encodeCharset('Łukasz', 'iso-8859-2')!, 'iso-8859-2')).toBe('Łukasz');
  });
});

describe('review: RTF places outside the body text', () => {
  it('masks shape alt text, text in htmltag groups and link tooltips', () => {
    const rtf =
      String.raw`{\rtf1\ansi\fromhtml1{\*\htmltag64 <p>}{\*\htmltag0 Klaus Krause}` +
      String.raw`{\shp{\*\shpinst{\sp{\sn wzDescription}{\sv Klaus Krause}}}}` +
      String.raw`{\field{\*\fldinst HYPERLINK "https://x.de/" \o "Profil von Klaus Krause"}{\fldrslt Profil}}\par}`;
    const { out } = run((o) => rewriteRtf(rtf, o), { Krause: 'Kurz' });
    expect(out).not.toContain('Krause');
    expect(checkRtf(out!)).toBeUndefined();
  });
});

describe('review: charsets and RTF code pages', () => {
  it('writes UTF-16 with its byte order mark, so it reads back', () => {
    const b = encodeCharset('Müller', 'utf-16')!;
    expect([b[0], b[1]]).toEqual([0xff, 0xfe]);
    expect(decodeCharset(b, 'utf-16')).toBe('Müller');
  });

  it('reads a double-byte character whose trail byte is written as a plain letter', () => {
    expect(rtfText(String.raw`{\rtf1\ansi\ansicpg932 \'83e\'83X}`).text).toBe('テス');
  });

  it('decodes base64 padded on every line', async () => {
    const { decodeBase64 } = await import('./charset.ts');
    const lines = ['Hallo Team\n', 'Gruss Max\n'].map((s) => Buffer.from(s).toString('base64')).join('\r\n');
    expect(new TextDecoder().decode(decodeBase64(lines))).toBe('Hallo Team\nGruss Max\n');
  });
});
