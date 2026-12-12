import { describe, expect, it } from 'vitest';
import { collectSegments, rewriteWith } from '../testing.ts';
import { encodeString, fromUtf8, utf8 } from './encoding.ts';
import { htmlHandler, tokenizeHtml } from './html.ts';

const page = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Bericht J&uuml;rgen M&uuml;ller</title>
<meta name="author" content="Max Mustermann">
<style>p { color: red } /* Max */</style>
<script>if (a < b) { name = "Max Mustermann"; }</script>
</head><body>
<h1>Status</h1>
<p>Kontakt: <b>Max</b> Mustermann<br>Tel. 030&nbsp;123 &amp; mehr</p>
<p><a href="mailto:max@example.com" title="Max Mustermann">Mail</a> <img src=x.png alt=Max></p>
<table><tr><th>Name</th></tr><tr><td>Erika</td></tr></table>
</body></html>
`;

describe('html handler', () => {
  it('tokenizes byte-preserving', () => {
    expect(tokenizeHtml(page).map((t) => t.raw).join('')).toBe(page);
  });

  it('groups text per block, skips script and style, reads title and attributes', async () => {
    const segs = await collectSegments(htmlHandler, utf8(page), 'a.html');
    expect(segs.find((s) => s.ctx.kind === 'subject')!.text).toBe('Bericht Jürgen Müller');
    expect(segs.find((s) => s.ctx.kind === 'metadata')).toMatchObject({ text: 'Max Mustermann', ctx: { field: 'author' } });
    expect(segs.some((s) => s.text.includes('color'))).toBe(false);
    expect(segs.some((s) => s.text.includes('name ='))).toBe(false);
    expect(segs.find((s) => s.text.startsWith('Kontakt'))!.text).toBe('Kontakt: Max Mustermann\nTel. 030 123 & mehr');
    expect(segs.find((s) => s.ctx.field === 'href')!.text).toBe('mailto:max@example.com');
    expect(segs.find((s) => s.ctx.field === 'alt')!.text).toBe('Max');
    expect(segs.find((s) => s.text === 'Erika')!.ctx.kind).toBe('cell');
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('rewrites across inline tags and re-encodes only what it replaces', async () => {
    const { output } = await rewriteWith(htmlHandler, utf8(page), { 'Max Mustermann': 'Person <A>', Müller: 'Meier', Max: 'Ben', max: 'ben' }, 'a.html');
    const out = fromUtf8(output);
    expect(out).toContain('<title>Bericht J&uuml;rgen Meier</title>');
    expect(out).toContain('content="Person &lt;A&gt;"');
    expect(out).toContain('<p>Kontakt: <b>Person &lt;A&gt;</b><br>Tel. 030&nbsp;123 &amp; mehr</p>');
    expect(out).toContain('href="mailto:ben@example.com" title="Person &lt;A&gt;"');
    expect(out).toContain('alt="Ben"');
    expect(out).toContain('name = "Max Mustermann"'); // script untouched
  });

  it('masks names in comments, commented-out markup and the inside of conditional comments', async () => {
    const html = '<html><body><!-- Entwurf von Max Mustermann --><p>Max <!-- Mustermann? --> Mustermann</p><!--[if mso]>Max<![endif]--><!-- <p>Max</p> --></body></html>';
    const segs = await collectSegments(htmlHandler, utf8(html), 'a.html');
    expect(segs.filter((s) => s.ctx.field === 'comment').map((s) => s.text)).toEqual(['Entwurf von Max Mustermann', 'Mustermann?', '<p>Max</p>']);
    expect(segs.filter((s) => s.text === 'Max')).toHaveLength(1);
    expect(segs.find((s) => s.text.startsWith('Max'))!.text).toBe('Max Mustermann');
    const { output } = await rewriteWith(htmlHandler, utf8(html), { Mustermann: 'Kurz--Lang>' }, 'a.html');
    expect(fromUtf8(output)).toBe(
      '<html><body><!-- Entwurf von Max Kurz-Lang  --><p>Max <!-- Kurz-Lang ? --> Kurz--Lang&gt;</p><!--[if mso]>Max<![endif]--><!-- <p>Max</p> --></body></html>',
    );
  });

  it('reads noscript and template text and in-page anchors; unknown elements run on like inline ones', async () => {
    const html = '<body><noscript>Max Mustermann</noscript><template><p>Erika</p></template><a href="#Max_Mustermann">x</a><p>Herr <st1:personname>Max</st1:personname> Mustermann</p></body>';
    const segs = await collectSegments(htmlHandler, utf8(html), 'a.html');
    expect(segs.map((s) => s.text)).toEqual(expect.arrayContaining(['Max Mustermann', 'Erika', '#Max_Mustermann', 'Herr Max Mustermann']));
  });

  it('returns identical bytes without edits and keeps windows-1252', async () => {
    const input = utf8(page);
    expect((await rewriteWith(htmlHandler, input, { Nobody: 'x' }, 'a.html')).output).toBe(input);
    const w = encodeString('<html><head><meta charset="windows-1252"></head><body><p>Jürgen Müller</p></body></html>', 'windows-1252');
    const { output } = await rewriteWith(htmlHandler, w, { Müller: 'Schäfer' }, 'a.htm');
    expect(Array.from(output)).toEqual(Array.from(encodeString('<html><head><meta charset="windows-1252"></head><body><p>Jürgen Schäfer</p></body></html>', 'windows-1252')));
  });
});
