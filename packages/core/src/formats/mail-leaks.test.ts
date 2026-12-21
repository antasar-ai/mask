// Mail, text and PDF paths that copied real names into the output: mailbox files, vCard 2.1, per-line base64,
// HTML comments and <xml>, character sets, attachment names, embedded files that were never checked.

import { describe, expect, it } from 'vitest';
import { MaskJob, type JobFile } from '../job.ts';
import { SAVED_FLAGGED } from '../outcome.ts';
import type { FileIssue } from '../types.ts';
import { namesModel, testLexicon } from '../testing.ts';
import { decodeBase64, decodeQP } from './msg/charset.ts';
import { emlHandler } from './eml.ts';
import { HandlerRegistry } from './registry.ts';
import { textFallbackHandler, textFamilyHandlers } from './text-family.ts';

const u8 = (s: string) => new TextEncoder().encode(s);
const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');
const file = (path: string, bytes: Uint8Array): JobFile => ({ path, size: bytes.length, read: async () => bytes });
const b64 = (s: string) => Buffer.from(s).toString('base64');
const NOTES = file('notes.txt', u8('Jürgen Müller und Klaus Krause kommen am Montag. Petra Lehmann auch.\n'));

async function mask(files: JobFile[]) {
  const job = new MaskJob(testLexicon(), new HandlerRegistry([emlHandler, ...textFamilyHandlers, textFallbackHandler]), { seed: 'test' });
  for (const f of [NOTES, ...files]) await job.scanFile(f);
  // the notes name the people; the model finds them there, and the masker wherever else they stand
  await job.classify(namesModel(['Jürgen Müller', 'Klaus Krause', 'Petra Lehmann', 'Petra Łukasik']));
  const out = new Map<string, Uint8Array>();
  for (const f of files) {
    const r = await job.writeFile(f);
    if (r) out.set(f.path, r.bytes);
  }
  return { job, out };
}

/** Every text body of a mail, decoded: what a mail program shows. */
function bodies(raw: string): string {
  let text = raw;
  for (const m of raw.matchAll(/Content-Transfer-Encoding: base64\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)/g)) text += new TextDecoder().decode(decodeBase64(m[1]!));
  for (const m of raw.matchAll(/Content-Transfer-Encoding: quoted-printable\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)(?:\r?\n--|$)/g)) text += new TextDecoder().decode(decodeQP(m[1]!));
  return text;
}

const NAMES = /Müller|M=C3=BCller|Krause|Lehmann|Jürgen/;

describe('mailbox files', () => {
  const mail = `From: a@x.de\r\nTo: b@x.de\r\nSubject: t\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64('Gruss Jürgen Müller, Klaus Krause\n')}\r\n`;
  it('masks .mbox, .emlx and .mht as mail, not as plain text', async () => {
    const files = [
      file('Inbox.mbox', u8(`From - Mon Mar  3 10:00:00 2025\r\n${mail}\r\nFrom klaus.krause@x.de Tue Mar  4 10:00:00 2025\r\n${mail.replace('Subject: t', 'Subject: zwei')}`)),
      file('m.emlx', u8(`${mail.length}\n${mail}<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>flags</key><integer>8590195713</integer></dict></plist>\n`)),
      file('page.mht', u8(`MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="b"\r\n\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64('<p>Klaus Krause</p>')}\r\n--b--\r\n`)),
    ];
    const { job, out } = await mask(files);
    for (const f of files) {
      expect(job.files.get(f.path), f.path).toMatchObject({ status: 'written', handler: 'eml' });
      const raw = latin1(out.get(f.path)!);
      expect(bodies(raw), f.path).not.toMatch(NAMES);
      if (!f.path.endsWith('.mht')) expect(raw, f.path).toContain('Subject: t');
    }
    expect(latin1(out.get('Inbox.mbox')!)).toMatch(/^From - Mon Mar {2}3 10:00:00 2025\r\n[\s\S]*\r\nFrom \S+@\S+ Tue Mar {2}4 10:00:00 2025\r\n[\s\S]*Subject: zwei/);
    expect(latin1(out.get('Inbox.mbox')!)).not.toMatch(/krause/i);
    const emlx = latin1(out.get('m.emlx')!);
    const len = Number(/^(\d+)\n/.exec(emlx)![1]);
    expect(emlx.slice(emlx.indexOf('\n') + 1 + len)).toMatch(/^<\?xml/);
  });

  it('never lets the text fallback copy an encoded mail body', async () => {
    const { job } = await mask([file('mail.dat', u8(mail))]);
    expect(job.files.get('mail.dat')!.status).not.toBe('written');
  });
});

describe('vCard 2.1', () => {
  it('masks quoted-printable values and properties outside the usual set', async () => {
    const vcf =
      'BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen\r\nFN;ENCODING=QUOTED-PRINTABLE:Klaus Krause\r\n' +
      'ADR;WORK;ENCODING=QUOTED-PRINTABLE:;;Hauptstra=C3=9Fe 12=0D=0A10115 Berlin\r\nX-PHONETIC-LAST-NAME:Lehmann\r\nIMPP:skype:klaus.krause\r\n' +
      `KEY;ENCODING=b:${b64('Klaus Krause')}\r\nEND:VCARD\r\n`;
    const { job, out } = await mask([file('c.vcf', u8(vcf))]);
    expect(job.files.get('c.vcf')!.status).toBe('written');
    const raw = latin1(out.get('c.vcf')!);
    expect(new TextDecoder().decode(decodeQP(raw))).not.toMatch(NAMES);
    expect(raw).not.toContain(b64('Klaus Krause'));
    expect(raw).toMatch(/^N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:\S+;\S+\r$/m);
  });

  it('reads a binary attachment of an event through its handler', async () => {
    const ics = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nATTENDEE;CN=A;DELEGATED-TO="mailto:klaus.krause@x.de":mailto:a@x.de\r\nATTACH;ENCODING=BASE64;VALUE=BINARY;X-FILENAME=Notiz Krause.txt:${b64('Klaus Krause kommt.')}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    const { job, out } = await mask([file('e.ics', u8(ics))]);
    expect(job.files.get('e.ics')!.status).toBe('written');
    const raw = latin1(out.get('e.ics')!);
    expect(raw.replace(/\r\n /g, '')).not.toMatch(/krause/i);
    const att = /ATTACH;[^:]*:([A-Za-z0-9+/=]+)/.exec(raw.replace(/\r\n /g, ''))![1]!;
    expect(new TextDecoder().decode(decodeBase64(att))).toMatch(/^\[\[\p{L}+ \p{L}+\]\] kommt\.$/u);
  });
});

describe('mail bodies', () => {
  it('decodes base64 padded line by line', async () => {
    const eml = `From: a@x.de\r\nTo: b@x.de\r\nSubject: t\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64('Hallo Team\n')}\r\n${b64('Gruss Jürgen Müller\n')}\r\n`;
    const { out } = await mask([file('b.eml', u8(eml))]);
    const body = latin1(out.get('b.eml')!).split('\r\n\r\n')[1]!;
    const lines = body.trim().split(/\r\n/).map((l) => Buffer.from(l, 'base64').toString('utf8')).join('');
    expect(lines + new TextDecoder().decode(decodeBase64(body))).not.toMatch(NAMES);
    expect(new TextDecoder().decode(decodeBase64(body))).toMatch(/^Hallo Team\nGruss \[\[/);
  });

  it('masks conditional comments, comments with markup and Word <xml> properties', async () => {
    const html =
      '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><!--[if gte mso 9]><xml><o:DocumentProperties><o:Author>Klaus Krause</o:Author><o:LastAuthor>Petra Lehmann</o:LastAuthor></o:DocumentProperties></xml><![endif]--></head>' +
      '<body><!--[if gte vml 1]><v:shape alt="Klaus Krause"><v:imagedata o:title="Klaus Krause"/></v:shape><![endif]--><p>Hallo Team</p><!-- Signatur Klaus Krause <k@x.de> --></body></html>';
    const eml = `From: a@x.de\r\nTo: b@x.de\r\nSubject: t\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(html)}\r\n`;
    const { job, out } = await mask([file('h.eml', u8(eml)), file('p.htm', u8(html))]);
    for (const p of ['h.eml', 'p.htm']) expect(job.files.get(p)!.detail ?? 'written', p).toBe('written');
    expect(bodies(latin1(out.get('h.eml')!))).not.toMatch(NAMES);
    const page = new TextDecoder().decode(out.get('p.htm')!);
    expect(page).not.toMatch(NAMES);
    expect(page).toMatch(/<o:Author>\p{L}+ \p{L}+<\/o:Author><o:LastAuthor>\p{L}+ \p{L}+<\/o:LastAuthor>/u);
    expect(page).toContain('<!--[if gte vml 1]><v:shape alt="');
  });

  it('keeps the charset of an attachment, and takes the RFC 2231 file name', async () => {
    const latin2 = Uint8Array.from([...u8('Petra '), 0xa3, ...u8('ukasik kommt mit Klaus Krause.\n')]); // Łukasik in iso-8859-2
    const eml =
      'From: a@x.de\r\nTo: b@x.de\r\nSubject: t\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHallo\r\n' +
      `--b\r\nContent-Type: text/plain; charset=iso-8859-2; name="Notiz.txt"\r\nContent-Disposition: attachment; filename="Notiz Krause.txt"; filename*=UTF-8''Notiz%20Krause.txt\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(latin2).toString('base64')}\r\n--b--\r\n`;
    const { job, out } = await mask([file('a.eml', u8(eml)), file('people.txt', u8('Petra Łukasik\n'))]);
    expect(job.files.get('a.eml')!.status).toBe('written');
    const raw = latin1(out.get('a.eml')!);
    expect(raw).not.toMatch(/Krause|\.txtUTF-8/);
    const att = /charset=iso-8859-2[\s\S]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+)\r\n--b--/.exec(raw)![1]!;
    const text = new TextDecoder('iso-8859-2').decode(decodeBase64(att));
    expect(text).not.toMatch(/ukasik|Krause/);
    expect(text).toMatch(/^\[\[\p{L}+ \p{L}+\]\] kommt mit \[\[/u);
  });
});

describe('character sets', () => {
  it('reads UTF-16 without a byte order mark as UTF-16', async () => {
    const t = 'Gruss Klaus Krause\r\n';
    const b = new Uint8Array(t.length * 2);
    for (let i = 0; i < t.length; i++) b[2 * i] = t.charCodeAt(i);
    const { job, out } = await mask([file('u16.txt', b)]);
    const res = job.files.get('u16.txt')!;
    if (res.status === 'written') expect(new TextDecoder('utf-16le').decode(out.get('u16.txt')!)).toMatch(/^Gruss \[\[\p{L}+ \p{L}+\]\]\r\n$/u);
    else expect(res.status).toBe('skipped');
  });
});

describe('mail headers', () => {
  it('decodes an encoded word with a space, and keeps a display name without brackets apart from the address', async () => {
    const eml = 'From: "Klaus Krause" klaus@x.de\r\nTo: b@x.de\r\nSubject: =?utf-8?Q?Gespr=C3=A4ch mit J=C3=BCrgen M=C3=BCller?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHallo\r\n';
    const { job, out } = await mask([file('a.eml', u8(eml))]);
    expect(job.files.get('a.eml')!.status).toBe('written');
    const raw = latin1(out.get('a.eml')!);
    expect(raw).not.toMatch(/Krause|M=C3=BCller/);
    expect(raw).toMatch(/^From: "?\p{L}+ \p{L}+"? <?[\w.-]+@[\w.-]+>?\r$/mu);
  });

  it('writes a forwarded mail as 8bit, never quoted-printable', async () => {
    const inner = 'From: a@x.de\r\nSubject: inner\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nGrüße von Klaus Krause\r\n';
    const eml = `From: a@x.de\r\nTo: b@x.de\r\nSubject: t\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nsiehe unten\r\n--b\r\nContent-Type: message/rfc822\r\n\r\n${inner}--b--\r\n`;
    const { out } = await mask([file('f.eml', u8(eml))]);
    const raw = latin1(out.get('f.eml')!);
    expect(raw).not.toMatch(/Krause/);
    expect(raw).not.toMatch(/Content-Type: message\/rfc822\r\nContent-Transfer-Encoding: quoted-printable/);
  });
});

describe('embedded files', () => {
  it('are checked by their own handler, and a part that fails its check fails the file', async () => {
    const broken = {
      id: 'broken',
      accepts: (name: string) => name.endsWith('.brk'),
      process: async (input: Uint8Array) => input,
      verify: async () => ({ ok: false, problems: ['does not open'] }),
    };
    const changes = { ...broken, process: async () => u8('changed') };
    const issues: FileIssue[] = [];
    const ctx = (h: typeof broken) => new HandlerRegistry([h]).context('a.eml', 'write', () => undefined, (i) => issues.push(i));
    // a removable attachment is dropped by the mail; any other part fails the file and keeps its masked bytes
    await expect(ctx(changes).recurse('x.brk', u8('data'), true)).rejects.toThrow(/does not open/);
    await expect(ctx(changes).recurse('x.brk', u8('data'))).resolves.toEqual(u8('changed'));
    expect(issues).toMatchObject([{ level: 'fail', code: 'check-failed', message: expect.stringMatching(/does not open/) }]);
    // an unchanged part is the input itself, which was never written by us
    await expect(ctx(broken).recurse('x.brk', u8('data'))).resolves.toEqual(u8('data'));
  });
});

describe('a mail the checks flag can still be saved', () => {
  // a winmail.dat cannot be masked: the scan flags the mail, and it used to be left out with nothing to save
  const tnef = file('tnef.eml', u8(`From: a@x.de\r\nSubject: t\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nHallo Klaus Krause\r\n--b\r\nContent-Type: application/ms-tnef; name="winmail.dat"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64('xx')}\r\n--b--\r\n`));

  it('is masked and held for Save anyway', async () => {
    const { job, out } = await mask([tnef]);
    expect(out.has('tnef.eml')).toBe(false);
    expect(job.files.get('tnef.eml')).toMatchObject({ status: 'skipped', reason: 'unsafe', held: true, detail: expect.stringMatching(/winmail\.dat/) });
    const held = latin1(job.held.get('tnef.eml')!);
    expect(held).not.toMatch(NAMES);
    expect(held).toContain('winmail.dat');
  });

  it('goes into the copy when the user chose to save flagged files, with what the check found', async () => {
    const job = new MaskJob(testLexicon(), new HandlerRegistry([emlHandler, ...textFamilyHandlers, textFallbackHandler]), { seed: 'test' });
    for (const f of [NOTES, tnef]) await job.scanFile(f);
    await job.classify(namesModel(['Klaus Krause']));
    job.saveFlagged = true;
    const r = await job.writeFile(tnef);
    expect(latin1(r!.bytes)).not.toMatch(NAMES);
    const res = job.files.get('tnef.eml')!;
    expect(res).toMatchObject({ status: 'written', handler: 'eml', outPath: 'tnef.eml' });
    expect(res.held).toBeUndefined();
    expect(res.issues.find((i) => i.code === SAVED_FLAGGED)).toMatchObject({ level: 'warn', message: expect.stringMatching(/winmail\.dat/) });
    expect(job.held.size).toBe(0);
  });
});

describe('what an AI marks in a mail with attachments', () => {
  /** One mail, masked as the job does it, the model marking `people` and `orgs`: what rewriteFile gives. */
  async function rewrite(eml: string, people: string[], orgs: string[]) {
    const job = new MaskJob(testLexicon(), new HandlerRegistry([emlHandler, ...textFamilyHandlers, textFallbackHandler]), { seed: 'test' });
    const f = file('a.eml', u8(eml));
    await job.scanFile(f);
    await job.classify(namesModel(people, orgs));
    return { job, ...(await job.rewriteFile(f)) };
  }
  const attached = (name: string, id: string, body: string) =>
    `From: a@x.de\r\nTo: b@x.de\r\nSubject: t\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nDie meinOrt App ist ähnlich aufgebaut.\r\n--b\r\nContent-Type: text/plain; charset=utf-8; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <${id}>\r\nX-Attachment-Id: ${id}\r\n\r\n${b64(body)}\r\n--b--\r\n`;

  it('reads no name in a Content-ID: the masker leaves an id without @ as it is', async () => {
    // read alone, a Gmail attachment id looked like a company to the model, and the final check held the mail for it
    const { job, result } = await rewrite(attached('Notiz.txt', 'f_mxstmkwl1', 'Hallo\n'), [], ['f_mxstmkwl1']);
    expect(result.status).toBe('written');
    expect([...job.reg.last.keys(), ...job.reg.first.keys(), ...job.reg.orgs.keys()].join()).not.toMatch(/mxstmkwl/);
  });

  it('masks a company written glued in an attachment name, which the name read as words splits', async () => {
    // "meinOrt_Broschuere_A4" reads as "mein Ort Broschuere A4"; the company is meinOrt
    const { result, bytes } = await rewrite(attached('meinOrt_Broschuere_A4.txt', 'f_1', 'Broschüre\n'), [], ['meinOrt']);
    expect(result.status).toBe('written');
    expect(latin1(bytes!)).not.toMatch(/meinOrt/i);
  });
});
