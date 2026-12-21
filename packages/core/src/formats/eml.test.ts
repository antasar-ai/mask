import { describe, expect, it } from 'vitest';
import { writeEml } from '../../../../tools/fixtures/src/writers/eml.ts';
import type { MailSpec } from '../../../../tools/fixtures/src/writers/types.ts';
import type { FileIssue, FormatHandler, Segment } from '../types.ts';
import { SkipFileError } from '../types.ts';
import { csvHandler } from './csv.ts';
import { emlHandler } from './eml.ts';
import { legacyHandler } from './legacy.ts';
import { HandlerRegistry } from './registry.ts';
import { collectSegments, rewriteWith } from '../testing.ts';

const enc = (s: string) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};
const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');

const spec: MailSpec = {
  from: { name: 'Jürgen Müller', email: 'juergen.mueller@helix-logistik.de' },
  to: [
    { name: 'Eva Schmidt', email: 'eva.schmidt@example.com' },
    { name: 'Weiß, Hans', email: 'h.weiss@example.com' },
  ],
  cc: [{ name: 'Łukasz Nowak', email: 'lnowak@example.com' }],
  subject: 'AW: Projekt Falke – Termin mit Herrn Müller',
  date: new Date('2025-03-04T10:00:00Z'),
  bodyText: 'Hallo Eva,\n\nwie besprochen.\n\nViele Grüße\nJürgen Müller\nHelix Logistik GmbH\nTel. +49 89 1234567',
  bodyHtml:
    '<html><head><title>Termin</title></head><body><p>Hallo Eva,</p><p>wie besprochen.</p>' +
    '<p>Viele Gr&uuml;&szlig;e<br>J&uuml;rgen <b>M&uuml;ller</b><br><a href="mailto:juergen.mueller@helix-logistik.de">juergen.mueller@helix-logistik.de</a></p>' +
    '<img src="cid:logo" alt="Logo Helix"></body></html>',
  attachments: [
    { name: 'Notizen Müller.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Notiz von Jürgen Müller\n') },
    { name: 'logo.png', mime: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]) },
  ],
  messageId: 'CAH1234.juergen@helix-logistik.de',
  inReplyTo: 'prev.eva.schmidt@example.com',
};

const MAP = {
  Müller: 'Schulz',
  Jürgen: 'Peter',
  'juergen.mueller@helix-logistik.de': 'p.schulz@example.org',
  'helix-logistik.de': 'example.net',
  Weiß: 'Wagner',
  Łukasz: 'Lars',
};

function find(segs: Segment[], pred: (s: Segment) => boolean): Segment {
  const s = segs.find(pred);
  if (!s) throw new Error('segment not found');
  return s;
}

async function textOf(handler: FormatHandler, bytes: Uint8Array): Promise<string> {
  return (await collectSegments(handler, bytes)).map((s) => s.text).join('\n');
}

describe('eml: segments', () => {
  it('finds every header, body and attachment segment with the right kind and field', async () => {
    const segs = await collectSegments(emlHandler, writeEml(spec), 'a.eml');
    const fromName = find(segs, (s) => s.text === 'Jürgen Müller' && s.ctx.field === 'From');
    const fromAddr = find(segs, (s) => s.text === 'juergen.mueller@helix-logistik.de' && s.ctx.field === 'From');
    expect(fromName.ctx.kind).toBe('mail-header');
    expect(fromAddr.ctx.kind).toBe('mail-header');
    expect(fromName.ctx.record).toBe(fromAddr.ctx.record);
    expect(find(segs, (s) => s.text === 'Weiß, Hans').ctx).toMatchObject({ kind: 'mail-header', field: 'To' });
    expect(find(segs, (s) => s.text === 'Łukasz Nowak').ctx).toMatchObject({ kind: 'mail-header', field: 'Cc' });
    expect(find(segs, (s) => s.ctx.field === 'Subject').ctx.kind).toBe('subject');
    expect(find(segs, (s) => s.ctx.field === 'Subject').text).toBe(spec.subject);
    expect(find(segs, (s) => s.ctx.field === 'Message-ID').text).toBe('CAH1234.juergen@helix-logistik.de');
    expect(find(segs, (s) => s.ctx.field === 'In-Reply-To').text).toBe('prev.eva.schmidt@example.com');
    expect(find(segs, (s) => s.ctx.field === 'References').ctx.kind).toBe('text');
    // plain and HTML bodies
    expect(segs.filter((s) => s.loc.includes('body#') && s.ctx.kind === 'paragraph').map((s) => s.text)).toContain(
      'Viele Grüße\nJürgen Müller\nHelix Logistik GmbH\nTel. +49 89 1234567',
    );
    expect(segs.filter((s) => s.loc.includes('html#p')).map((s) => s.text)).toContain(
      'Viele Grüße\nJürgen Müller\njuergen.mueller@helix-logistik.de',
    );
    expect(find(segs, (s) => s.ctx.kind === 'attribute' && s.ctx.field === 'href').text).toBe('mailto:juergen.mueller@helix-logistik.de');
    expect(find(segs, (s) => s.ctx.kind === 'attribute' && s.ctx.field === 'alt').text).toBe('Logo Helix');
    expect(find(segs, (s) => s.loc.includes('html#p') && s.text === 'Termin').ctx.kind).toBe('subject');
    // attachments
    expect(segs.filter((s) => s.ctx.kind === 'file-name').map((s) => s.text)).toEqual(['Notizen Müller.txt', 'logo.png']);
    expect(find(segs, (s) => s.text === 'Notiz von Jürgen Müller').ctx.kind).toBe('paragraph');
    // locs are unique and headers come before bodies
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
    const firstBody = segs.findIndex((s) => s.ctx.kind === 'paragraph');
    expect(segs.slice(firstBody).some((s) => s.ctx.kind === 'mail-header')).toBe(false);
  });

  it('scan mode returns the input and locs are identical in write mode', async () => {
    const eml = writeEml(spec);
    const reg = new HandlerRegistry([emlHandler]);
    const scanLocs: string[] = [];
    const out = await emlHandler.process(eml, reg.context('a.eml', 'scan', (s) => void scanLocs.push(s.loc), () => {}));
    expect(out).toBe(eml);
    const writeLocs: string[] = [];
    await emlHandler.process(eml, reg.context('a.eml', 'write', (s) => void writeLocs.push(s.loc), () => {}));
    expect(writeLocs).toEqual(scanLocs);
  });

  it('reports images as not checked and copies them', async () => {
    const issues: (FileIssue & { path: string })[] = [];
    const reg = new HandlerRegistry([emlHandler]);
    await emlHandler.process(writeEml(spec), reg.context('a.eml', 'scan', () => undefined, (i) => issues.push(i)));
    expect(issues).toEqual([expect.objectContaining({ level: 'info', code: 'image-not-checked', part: 'logo.png' })]);
  });
});

describe('eml: rewrite', () => {
  it('masks headers, bodies, file names and attachment text, and verifies', async () => {
    const eml = writeEml(spec);
    const { output, issues } = await rewriteWith(emlHandler, eml, MAP, 'a.eml');
    expect(issues.filter((i) => i.level === 'fail')).toEqual([]);
    const all = await textOf(emlHandler, output);
    for (const k of Object.keys(MAP)) expect(all).not.toContain(k);
    expect(all).toContain('Peter Schulz');
    expect(all).toContain('mailto:p.schulz@example.org');
    expect(all).toContain('Notizen Schulz.txt');
    expect(all).toContain('Notiz von Peter Schulz');
    expect(all).toContain('Wagner, Hans');
    expect(all).toContain('Lars Nowak');
    expect(all).toContain('CAH1234.juergen@example.net');
    const raw = latin1(output);
    expect(raw).toMatch(/^From: Peter Schulz <p\.schulz@example\.org>\r\n/);
    expect(raw).toContain('To: Eva Schmidt <eva.schmidt@example.com>, "Wagner, Hans"\r\n <h.weiss@example.com>\r\n');
    expect(raw).toContain("filename*=utf-8''Notizen%20Schulz.txt");
    expect(raw).toContain('name="Notizen Schulz.txt"');
    expect(await emlHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
    // untouched parts stay byte-identical: the PNG part and the Date header
    expect(raw).toContain(latin1(eml).match(/Content-Type: image\/png;[\s\S]*?\r\n\r\n[A-Za-z0-9+/=\r\n]+?\r\n/)![0]);
    expect(raw).toContain('Date: Tue, 04 Mar 2025 10:00:00 +0000\r\n');
  });

  it('re-encodes non-ASCII names in the encoding style of the original', async () => {
    const { output } = await rewriteWith(emlHandler, writeEml(spec), { Weiß: 'Groß', Müller: 'Wöhler' });
    const raw = latin1(output);
    expect(raw).toContain(`=?utf-8?B?${Buffer.from('Groß, Hans').toString('base64')}?=`);
    expect(raw).toContain('From: =?utf-8?Q?J=C3=BCrgen_W=C3=B6hler?= <juergen.mueller@helix-logistik.de>');
  });

  it('returns a mail without edits byte-identical', async () => {
    const eml = writeEml(spec);
    const { output } = await rewriteWith(emlHandler, eml, {}, 'a.eml');
    expect(output).toBe(eml);
    const { output: o2 } = await rewriteWith(emlHandler, eml, { Nobody: 'X' }, 'a.eml');
    expect(o2).toBe(eml);
  });

  it('drops transport headers in write mode and keeps folding of untouched headers', async () => {
    const raw =
      'Return-Path: <bounce@mx.helix-logistik.de>\r\n' +
      'Received: from mail.helix-logistik.de (mail.helix-logistik.de [192.0.2.25])\r\n\tby mx.example.com with ESMTPS; Tue, 4 Mar 2025 10:00:01 +0000\r\n' +
      'DKIM-Signature: v=1; a=rsa-sha256; d=helix-logistik.de; s=sel;\r\n\tb=abc\r\n' +
      'ARC-Seal: i=1; a=rsa-sha256; cv=none\r\n' +
      'Authentication-Results: mx.example.com; spf=pass\r\n' +
      'X-MS-Exchange-Organization-AuthAs: Internal\r\n' +
      'X-Originating-IP: [198.51.100.7]\r\n' +
      'From: Hans Weber <hans.weber@helix-logistik.de>\r\n' +
      'To: Anna Berg <anna.berg@example.com>,\r\n Peter Klein <peter.klein@example.com>\r\n' +
      'Subject: Status\r\n' +
      'Keywords: Hans Weber\r\n' +
      'Delivered-To: anna.berg@example.com\r\n' +
      '\r\n' +
      'Hallo Anna,\r\nGruss Hans Weber\r\n';
    const reg = new HandlerRegistry([emlHandler]);
    const segs = await collectSegments(emlHandler, enc(raw));
    expect(segs.some((s) => s.text.includes('192.0.2.25'))).toBe(false); // dropped headers are not segmented
    expect(find(segs, (s) => s.ctx.field === 'Keywords').ctx.kind).toBe('text');
    expect(find(segs, (s) => s.ctx.field === 'Return-Path').text).toBe('bounce@mx.helix-logistik.de');
    expect(find(segs, (s) => s.ctx.field === 'Delivered-To').ctx.kind).toBe('mail-header');
    const scanned = await emlHandler.process(enc(raw), reg.context('a.eml', 'scan', () => undefined, () => {}));
    expect(latin1(scanned)).toBe(raw);
    const { output } = await rewriteWith(emlHandler, enc(raw), { Hans: 'Jan' });
    const out = latin1(output);
    expect(out).not.toMatch(/^(Received|DKIM-Signature|ARC-Seal|Authentication-Results|X-MS-Exchange-Organization-AuthAs|X-Originating-IP):/m);
    expect(out).toContain('To: Anna Berg <anna.berg@example.com>,\r\n Peter Klein <peter.klein@example.com>\r\n');
    expect(out).toContain('From: Jan Weber <hans.weber@helix-logistik.de>\r\n');
    expect(out).toContain('Keywords: Jan Weber\r\n');
    expect(out).toContain('Gruss Jan Weber');
    // a second pass changes nothing
    const { output: again } = await rewriteWith(emlHandler, output, { Hans: 'Jan' });
    expect(again).toBe(output);
  });

  it('keeps only the X- headers mail clients read, also in an attached message', async () => {
    const xHeaders =
      'X-Priority: 1 (Highest)\r\n' +
      'X-Unsent: 1\r\n' +
      'X-Mailer: Microsoft Outlook 16.0\r\n' +
      'X-Keywords: Weber, Angebot\r\n' +
      'X-Custom-Owner: Hans Weber\r\n';
    const inner = 'From: Hans Weber <hans.weber@helix-logistik.de>\r\nSubject: Angebot\r\n' + xHeaders + '\r\nHallo Anna\r\n';
    const raw =
      'From: Hans Weber <hans.weber@helix-logistik.de>\r\nTo: Anna Berg <anna.berg@example.com>\r\nSubject: Fwd: Angebot\r\n' +
      'MIME-Version: 1.0\r\n' + xHeaders + 'Organization: Helix Logistik\r\n' +
      'Content-Type: multipart/mixed; boundary="b1"\r\n\r\n' +
      '--b1\r\nContent-Type: text/plain\r\n\r\nSiehe unten.\r\n' +
      '--b1\r\nContent-Type: message/rfc822\r\n\r\n' + inner + '\r\n--b1--\r\n';
    const segs = await collectSegments(emlHandler, enc(raw));
    expect(segs.some((s) => /X-(Mailer|Keywords|Custom-Owner)/i.test(s.ctx.field ?? ''))).toBe(false);
    const out = latin1((await rewriteWith(emlHandler, enc(raw), { Hans: 'Jan' })).output);
    expect(out.match(/^X-[\w-]+(?=:)/gm)).toEqual(['X-Priority', 'X-Unsent', 'X-Priority', 'X-Unsent']);
    // a header without a policy that is no X- header is masked as text
    expect(out).toContain('Organization: Helix Logistik\r\n');
    expect(out).toContain('From: Jan Weber <hans.weber@helix-logistik.de>\r\nSubject: Angebot\r\nX-Priority: 1 (Highest)\r\nX-Unsent: 1\r\n\r\n');
  });

  it('decodes and re-encodes quoted-printable, base64 and legacy charsets', async () => {
    const qpLatin1 = 'Hallo Herr M=FCller,\r\nviele Gr=FC=DFe\r\nJ=FCrgen';
    const b64 = Buffer.from('Grüße von Jürgen Müller\r\n', 'utf-8').toString('base64');
    const cp1252 = 'Gru\xdf von J\xfcrgen M\xfcller \x96 \x80 5\r\n';
    const raw =
      'From: =?iso-8859-1?Q?J=FCrgen_M=FCller?= <jm@example.com>\r\n' +
      'To: =?UTF-8?B?RXZhIFNjaG1pZHQ=?= <eva@example.com>\r\n' +
      'Subject: =?iso-8859-15?Q?Re=3A_Projekt_=A4_M=FCller?=\r\n' +
      'MIME-Version: 1.0\r\n' +
      'Content-Type: multipart/mixed; boundary="b1"\r\n\r\n' +
      '--b1\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' +
      qpLatin1 +
      '\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
      b64 +
      '\r\n--b1\r\nContent-Type: text/plain; charset=windows-1252\r\nContent-Transfer-Encoding: 8bit\r\n\r\n' +
      cp1252 +
      '--b1\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\nJuergen Mueller\r\n' +
      '--b1--\r\n';
    const segs = await collectSegments(emlHandler, enc(raw));
    expect(find(segs, (s) => s.ctx.field === 'From' && s.loc.endsWith('.name')).text).toBe('Jürgen Müller');
    expect(find(segs, (s) => s.ctx.field === 'To' && s.loc.endsWith('.name')).text).toBe('Eva Schmidt');
    expect(find(segs, (s) => s.ctx.field === 'Subject').text).toBe('Re: Projekt € Müller');
    expect(segs.map((s) => s.text)).toContain('Hallo Herr Müller,\nviele Grüße\nJürgen');
    expect(segs.map((s) => s.text)).toContain('Grüße von Jürgen Müller');
    const p1252 = find(segs, (s) => s.text.startsWith('Gruß'));
    expect(p1252.text).toBe('Gruß von Jürgen Müller – € 5');
    expect(p1252.ctx.limits).toEqual({ charset: 'cp1252' });

    const { output } = await rewriteWith(emlHandler, enc(raw), { Müller: 'Weiß', Jürgen: 'Zoë', Mueller: 'Łoś' });
    const out = latin1(output);
    expect(out).toContain('From: =?utf-8?Q?Zo=C3=AB_Wei=C3=9F?= <jm@example.com>');
    expect(out).toContain('To: =?UTF-8?B?RXZhIFNjaG1pZHQ=?= <eva@example.com>'); // untouched header keeps its bytes
    expect(out).toContain('Hallo Herr Wei=DF,\r\nviele Gr=FC=DFe\r\nZo=EB'); // still latin-1 quoted-printable
    expect(out).toContain('Content-Type: text/plain; charset=windows-1252\r\nContent-Transfer-Encoding: 8bit\r\n\r\nGru\xdf von Zo\xeb Wei\xdf \x96 \x80 5');
    expect(out).toContain(Buffer.from('Grüße von Zoë Weiß\r\n', 'utf-8').toString('base64'));
    // us-ascii 7bit cannot hold "Łoś": the part switches to UTF-8 quoted-printable
    expect(out).toMatch(/Content-Type: text\/plain;[\s\S]{0,4}charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nJuergen =C5=81o=C5=9B/);
    const again = await collectSegments(emlHandler, output);
    expect(again.map((s) => s.text).join('\n')).not.toMatch(/Müller|Jürgen|Mueller/);
    expect(find(again, (s) => s.ctx.field === 'Subject').text).toBe('Re: Projekt € Weiß');
    expect(await emlHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('handles RFC 2231 continuations, encoded-word file names and comments in addresses', async () => {
    const raw =
      'From: hans.weber@example.com (Hans Weber)\r\n' +
      'To: "Weber, Hans" <hans.weber@example.com>, undisclosed-recipients:;\r\n' +
      'Subject: Bericht\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=xyz\r\n\r\n' +
      '--xyz\r\nContent-Type: text/plain\r\n\r\nsiehe Anhang\r\n' +
      '--xyz\r\nContent-Type: text/csv; name="=?utf-8?Q?Liste_Weber=2Ecsv?="\r\nContent-Disposition: attachment;\r\n filename*0*=utf-8\'\'Liste%20;\r\n filename*1=Weber.csv\r\n\r\n' +
      'Name;Telefon\r\nHans Weber;0171 2345678\r\n' +
      '--xyz--\r\n';
    const registry = new HandlerRegistry([emlHandler, csvHandler]);
    const segs = await collectSegments(emlHandler, enc(raw), 'a.eml', registry);
    expect(find(segs, (s) => s.loc.includes('From') && s.loc.endsWith('.c0')).text).toBe('Hans Weber');
    expect(find(segs, (s) => s.ctx.field === 'To' && s.loc.endsWith('#0.name')).text).toBe('Weber, Hans');
    expect(find(segs, (s) => s.ctx.kind === 'file-name').text).toBe('Liste Weber.csv');
    expect(find(segs, (s) => s.text === '0171 2345678').ctx).toMatchObject({ kind: 'cell', field: 'Telefon' });
    const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz', 'hans.weber@example.com': 'h.k@example.org' }, 'a.eml', registry);
    const out = latin1(output);
    expect(out).toContain('From: h.k@example.org (Hans Kurz)\r\n');
    expect(out).toContain('To: "Kurz, Hans" <h.k@example.org>, undisclosed-recipients:;\r\n');
    expect(out).toContain("filename*=utf-8''Liste%20Kurz.csv");
    expect(out).toContain('name="Liste Kurz.csv"');
    expect(out).toContain('Hans Kurz;0171 2345678');
    const after = await collectSegments(emlHandler, output);
    expect(find(after, (s) => s.ctx.kind === 'file-name').text).toBe('Liste Kurz.csv');
  });
});

describe('eml: policies', () => {
  it('recurses into message/rfc822 and into registered handlers for attachments', async () => {
    const inner = latin1(writeEml({ ...spec, attachments: [] }));
    const raw =
      'From: Eva Schmidt <eva@example.com>\r\nTo: x@example.com\r\nSubject: Fwd\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="o"\r\n\r\n' +
      '--o\r\nContent-Type: text/plain\r\n\r\nsiehe unten\r\n' +
      '--o\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename="original.eml"\r\n\r\n' +
      inner +
      '\r\n--o--\r\n';
    const segs = await collectSegments(emlHandler, enc(raw));
    expect(segs.filter((s) => s.text === 'Jürgen Müller' && s.ctx.field === 'From')).toHaveLength(1);
    expect(find(segs, (s) => s.text === 'Jürgen Müller' && s.ctx.field === 'From').loc).toMatch(/^2\/msg\//);
    const { output } = await rewriteWith(emlHandler, enc(raw), MAP);
    const all = await textOf(emlHandler, output);
    expect(all).not.toContain('Müller');
    expect(await emlHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('removes attachments it cannot check, fails TNEF, skips encrypted mail', async () => {
    const mk = (part: string) =>
      enc(
        'From: a@example.com\r\nTo: b@example.com\r\nSubject: x\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="q"\r\n\r\n' +
          '--q\r\nContent-Type: text/plain\r\n\r\nHallo\r\n--q\r\n' +
          part +
          '\r\n--q--\r\n',
      );
    const issues = async (bytes: Uint8Array, reg = new HandlerRegistry([emlHandler])) => {
      const list: FileIssue[] = [];
      await emlHandler.process(bytes, reg.context('a.eml', 'scan', () => undefined, (i) => list.push(i)));
      return list;
    };
    const unknown = mk('Content-Type: application/octet-stream; name="data.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC');
    expect(await issues(unknown)).toEqual([expect.objectContaining({ level: 'warn', code: 'attachment-removed', message: 'An attachment was removed: it cannot be checked' })]);
    const removed = await rewriteWith(emlHandler, unknown, {}, 'a.eml', new HandlerRegistry([emlHandler]));
    expect(latin1(removed.output)).not.toContain('data.bin');
    expect(latin1(removed.output)).toContain('Hallo\r\n--q--');
    expect(await emlHandler.verify(removed.output, null as never)).toEqual({ ok: true, problems: [] });
    // an attachment its handler refuses (an older Word file) goes the same way
    const legacy = mk('Content-Type: application/msword; name="alt.doc"\r\nContent-Transfer-Encoding: base64\r\n\r\n0M8R4KGxGuE=');
    expect(await issues(legacy, new HandlerRegistry([emlHandler, legacyHandler]))).toEqual([expect.objectContaining({ code: 'attachment-removed' })]);
    expect(await issues(mk('Content-Type: application/ms-tnef; name="winmail.dat"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC'))).toEqual([
      expect.objectContaining({ level: 'fail', code: 'tnef' }),
    ]);
    // a handler for the attachment: its result is written back base64
    const upper: FormatHandler = {
      id: 'bin',
      accepts: (n) => n.endsWith('.bin'),
      process: async (b, ctx) => (ctx.mode === 'write' ? new Uint8Array([...b, 9]) : b),
      verify: async () => ({ ok: true, problems: [] }),
    };
    const reg = new HandlerRegistry([emlHandler, upper]);
    const bytes = mk('Content-Type: application/octet-stream; name="data.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC');
    const { output, issues: none } = await rewriteWith(emlHandler, bytes, {}, 'a.eml', reg);
    expect(none).toEqual([]);
    expect(latin1(output)).toContain('\r\n\r\nAAECCQ==\r\n--q--');
    await expect(
      emlHandler.process(
        enc('From: a@example.com\r\nSubject: x\r\nContent-Type: application/pkcs7-mime; smime-type=enveloped-data\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC\r\n'),
        new HandlerRegistry([emlHandler]).context('a.eml', 'scan', () => undefined, () => {}),
      ),
    ).rejects.toBeInstanceOf(SkipFileError);
  });

  it('removes S/MIME signatures by unwrapping multipart/signed', async () => {
    const raw =
      'From: Hans Weber <hans@example.com>\r\nTo: b@example.com\r\nSubject: signiert\r\nMIME-Version: 1.0\r\n' +
      'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="s"\r\n\r\n' +
      '--s\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nGruss Hans Weber\r\n' +
      '--s\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\n\r\nMIAGCSqGSIb3DQEHAqCAMIACAQE=\r\n' +
      '--s--\r\n';
    const segs = await collectSegments(emlHandler, enc(raw));
    expect(segs.map((s) => s.text)).toContain('Gruss Hans Weber');
    const issues: FileIssue[] = [];
    const reg = new HandlerRegistry([emlHandler]);
    const out = latin1(await emlHandler.process(enc(raw), reg.context('a.eml', 'write', () => undefined, (i) => issues.push(i))));
    expect(issues).toEqual([expect.objectContaining({ level: 'info', code: 'signature-removed' })]);
    expect(out).not.toContain('pkcs7');
    expect(out).toBe(
      'From: Hans Weber <hans@example.com>\r\nTo: b@example.com\r\nSubject: signiert\r\nMIME-Version: 1.0\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nGruss Hans Weber\r\n',
    );
    expect(await emlHandler.verify(enc(out), null as never)).toEqual({ ok: true, problems: [] });
  });

  it('segments iCalendar attachments line by line, joining folded lines', async () => {
    const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nORGANIZER;CN="Weber, Hans":mailto:hans.weber@ex\r\n ample.com\r\nSUMMARY:Abstimmung mit Hans Weber\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    const raw = `From: a@example.com\r\nSubject: Einladung\r\nMIME-Version: 1.0\r\nContent-Type: text/calendar; method=REQUEST; charset=utf-8\r\n\r\n${ics}`;
    const segs = await collectSegments(emlHandler, enc(raw));
    expect(segs.map((s) => s.text)).toContain('ORGANIZER;CN="Weber, Hans":mailto:hans.weber@example.com');
    const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz', 'hans.weber@example.com': 'hk@example.org' });
    expect(latin1(output)).toContain('ORGANIZER;CN="Kurz, Hans":mailto:hk@example.org\r\nSUMMARY:Abstimmung mit Hans Kurz\r\n');
  });

  it('accepts .eml by extension and mail-like text without extension, not compound files', () => {
    const head = enc('Received: from x\r\nFrom: a@b.c\r\nSubject: s\r\n\r\n');
    expect(emlHandler.accepts('a.eml', head)).toBe(true);
    expect(emlHandler.accepts('attachment', head)).toBe(true);
    expect(emlHandler.accepts('a.txt', head)).toBe(false);
    expect(emlHandler.accepts('a.msg', head)).toBe(true);
    expect(emlHandler.accepts('a.eml', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))).toBe(false);
    expect(emlHandler.accepts('', enc('hello world'))).toBe(false);
  });

  it('verify finds broken boundaries and bad base64', async () => {
    const bad = enc('From: a@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="nope"\r\n\r\n--other\r\n\r\nx\r\n');
    expect((await emlHandler.verify(bad, null as never)).ok).toBe(false);
    const b64 = enc('From: a@example.com\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n%%%\r\n');
    expect((await emlHandler.verify(b64, null as never)).problems).toEqual(['body: invalid base64']);
  });
});


it('uses the declared CSV type and code page for an extensionless attachment', async () => {
  const input = 'Name;Notes\r\nŁukasz;"One\nTwo"\r\n';
  const bytes = Buffer.from(input.replace('Ł', '\xa3'), 'latin1').toString('base64');
  const raw = 'Subject: Test\r\nContent-Type: multipart/mixed; boundary=csv\r\n\r\n--csv\r\nContent-Type: text/csv; charset=iso-8859-2\r\nContent-Disposition: attachment; filename="export"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + bytes + '\r\n--csv--\r\n';
  const { output } = await rewriteWith(emlHandler, enc(raw), { Łukasz: 'Anna; Ł' }, 'mail.eml', new HandlerRegistry([emlHandler, csvHandler]));
  const saved = latin1(output);
  expect(saved).toContain('charset=iso-8859-2');
  const body = /base64\r\n\r\n([\s\S]+?)\r\n--csv--/.exec(saved)![1]!;
  expect(new TextDecoder('iso-8859-2').decode(Buffer.from(body, 'base64'))).toBe(input.replace('Łukasz', '"Anna; Ł"'));
});

it('removes an unchecked fallback filename and stale content length after masking', async () => {
  const raw = 'Subject: Notes\r\nContent-Type: multipart/mixed; boundary=b\r\nContent-Length: 900\r\n\r\n' +
    '--b\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="private-name.txt"; filename*=UTF-8\'\'notes.txt\r\n\r\nWeber\r\n--b--\r\n';
  const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz' }, 'notes.eml');
  expect(latin1(output)).not.toMatch(/private-name|Content-Length|Weber/);
  expect(latin1(output)).toContain('notes.txt');
});

describe('eml: mails as mail programs send them', () => {
  const head = 'From: Hans Weber <hans@example.com>\r\nTo: x@example.com\r\nSubject: Angebot\r\nMIME-Version: 1.0\r\n';
  const issuesOf = async (bytes: Uint8Array, reg: HandlerRegistry) => {
    const list: FileIssue[] = [];
    await emlHandler.process(bytes, reg.context('a.eml', 'scan', () => undefined, (i) => list.push(i)));
    return list;
  };

  it('reads a multipart without its close delimiter to the end of the mail', async () => {
    const raw = head + 'Content-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nGruß Hans Weber\r\n';
    const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz' });
    expect(latin1(output)).not.toContain('Weber');
    expect(latin1(output)).toContain('Hans Kurz');
    expect(await emlHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
    // a bounce returns the headers of a multipart mail without its body
    const bounce = head + 'Content-Type: multipart/report; report-type=delivery-status; boundary="r"\r\n\r\n--r\r\nContent-Type: text/plain\r\n\r\nUndeliverable\r\n' +
      '--r\r\nContent-Type: text/rfc822-headers\r\n\r\nFrom: Hans Weber <hans@example.com>\r\nContent-Type: multipart/mixed; boundary="gone"\r\n\r\n--r--\r\n';
    const returned = await rewriteWith(emlHandler, enc(bounce), { Weber: 'Kurz' });
    expect(latin1(returned.output)).not.toContain('Weber');
    expect(await emlHandler.verify(returned.output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('removes an attachment its reader fails on, and an attached mail that is damaged or encrypted', async () => {
    const broken: FormatHandler = { id: 'pdf', accepts: (n) => n.endsWith('.pdf'), process: async () => { throw new Error('Invalid PDF structure'); }, verify: async () => ({ ok: true, problems: [] }) };
    const reg = new HandlerRegistry([emlHandler, broken]);
    const raw = head + 'Content-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nGruß Hans Weber\r\n' +
      '--b\r\nContent-Type: application/pdf; name="Angebot.pdf"\r\nContent-Disposition: attachment; filename="Angebot.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n' +
      '--b\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename="fwd.eml"\r\n\r\nFrom: a@example.com\r\nContent-Type: application/pkcs7-mime; smime-type=enveloped-data\r\nContent-Transfer-Encoding: base64\r\n\r\nMIAGCSqGSIb3DQEHA6CAMIACAQAx\r\n' +
      '--b\r\nContent-Type: message/external-body; access-type=URL; URL="https://example.com/x"\r\n\r\nContent-Type: text/plain\r\n\r\n' +
      '--b--\r\n';
    expect((await issuesOf(enc(raw), reg)).map((i) => i.code)).toEqual(['attachment-removed', 'attachment-removed', 'attachment-removed']);
    const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz' }, 'a.eml', reg);
    const out = latin1(output);
    expect(out).toContain('Hans Kurz');
    expect(out).not.toMatch(/Angebot\.pdf|pkcs7|external-body/);
    expect(await emlHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('keeps a charset the browser does not know, and writes a changed part in the charset it was read in', async () => {
    const body = 'Gru\xdf Hans Weber\r\n';
    for (const charset of ['unknown-8bit', 'utf-8']) {
      const raw = head + `Content-Type: text/plain; charset=${charset}\r\nContent-Transfer-Encoding: 8bit\r\n\r\n` + body;
      const same = await rewriteWith(emlHandler, enc(raw), {});
      expect(await emlHandler.verify(same.output, null as never), charset).toEqual({ ok: true, problems: [] });
      const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz' });
      expect(latin1(output), charset).toContain('charset=windows-1252');
      expect(latin1(output), charset).toContain('Gru\xdf Hans Kurz');
    }
  });

  it('reads transfer encodings as some mailers spell them', async () => {
    const raw = head + 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8-bit\r\n\r\nGruß Hans Weber\r\n';
    const { output } = await rewriteWith(emlHandler, enc(raw), { Weber: 'Kurz' });
    expect(latin1(output)).toContain('Hans Kurz');
  });
});

it('blanks PNG, JPEG and GIF pictures written into an HTML body when images are removed', async () => {
  const pic = Buffer.from('a photo of Hans Weber').toString('base64');
  const raw = 'From: a@example.com\r\nSubject: x\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' +
    `<html><body><p>Hans Weber</p><img src="data:image/png;base64,${pic}"><img src='data:image/jpeg;base64,${pic}'></body></html>\r\n`;
  const blank = new HandlerRegistry([emlHandler], true);
  const list: FileIssue[] = [];
  await emlHandler.process(enc(raw), blank.context('a.eml', 'scan', () => undefined, (i) => list.push(i)));
  expect(list.map((i) => i.code)).toEqual(['image-blanked']);
  const { output } = await rewriteWith(emlHandler, enc(raw), {}, 'a.eml', blank);
  expect(latin1(output)).not.toContain(pic);
  expect(latin1(output)).toMatch(/src="data:image\/png;base64,[A-Za-z0-9+/=]+"><img src='data:image\/jpeg;base64,/);
  // kept as they are, they are reported, so the file can stay out of the copy
  const kept: FileIssue[] = [];
  await emlHandler.process(enc(raw), new HandlerRegistry([emlHandler]).context('a.eml', 'scan', () => undefined, (i) => kept.push(i)));
  expect(kept.map((i) => i.code)).toEqual(['image-not-checked']);
  // an SVG is no picture a blank replaces
  const svg: FileIssue[] = [];
  await emlHandler.process(enc(raw.replace('image/png', 'image/svg+xml')), blank.context('a.eml', 'scan', () => undefined, (i) => svg.push(i)));
  expect(svg.map((i) => i.code)).toEqual(['image-not-checked']);
});
