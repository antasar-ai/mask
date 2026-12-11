import * as CFB from 'cfb';
import { describe, expect, it } from 'vitest';
import { writeMsg } from '../../../../../tools/fixtures/src/writers/msg.ts';
import type { MailSpec } from '../../../../../tools/fixtures/src/writers/types.ts';
import type { FileIssue, Segment } from '../../types.ts';
import { emlHandler } from '../eml.ts';
import { textHandler } from '../text.ts';
import { HandlerRegistry } from '../registry.ts';
import { collectSegments, rewriteWith } from '../../testing.ts';
import { type CfbEntry, cfbNameCompare, writeCfb } from './cfb-write.ts';
import { UNCOMPRESSED, compressRtf, decompressRtf, rtfCrc } from './lzfu.ts';
import { msgBodies, msgHandler } from './msg.ts';
import { parseProps, serializeProps, u32 } from './props.ts';

const spec: MailSpec = {
  from: { name: 'Jürgen Müller', email: 'juergen.mueller@helix-logistik.de' },
  to: [
    { name: 'Eva Schmidt', email: 'eva.schmidt@example.com' },
    { name: 'Weiß, Hans', email: 'h.weiss@example.com' },
  ],
  cc: [{ name: 'Łukasz Nowak', email: 'lnowak@example.com' }],
  subject: 'AW: Projekt Falke – Termin mit Herrn Müller',
  date: new Date('2025-03-04T10:00:00Z'),
  bodyText: 'Hallo Eva,\n\nwie besprochen.\n\nViele Grüße\nJürgen Müller\nHelix Logistik GmbH',
  bodyHtml:
    '<html><body><p>Hallo Eva,</p><p>wie besprochen.</p><p>Viele Gr&uuml;&szlig;e<br>J&uuml;rgen M&uuml;ller<br>' +
    '<a href="mailto:juergen.mueller@helix-logistik.de">juergen.mueller@helix-logistik.de</a></p></body></html>',
  attachments: [
    { name: 'Notizen Müller.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Notiz von Jürgen Müller\r\n') },
    { name: 'foto.png', mime: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
  ],
  messageId: 'AM0PR07MB.juergen@helix-logistik.de',
  inReplyTo: 'prev.eva.schmidt@example.com',
};

const MAP = {
  Müller: 'Schulz',
  Jürgen: 'Peter',
  'juergen.mueller@helix-logistik.de': 'p.schulz@example.org',
  'JUERGEN.MUELLER@HELIX-LOGISTIK.DE': 'P.SCHULZ@EXAMPLE.ORG',
  'helix-logistik.de': 'example.net',
  Weiß: 'Wagner',
  Łukasz: 'Lars',
  'h.weiss@example.com': 'h.wagner@example.org',
};

// a text attachment goes to the text handler, as in the app
const REG = new HandlerRegistry([msgHandler, textHandler]);

function find(segs: Segment[], pred: (s: Segment) => boolean): Segment {
  const s = segs.find(pred);
  if (!s) throw new Error('segment not found');
  return s;
}

function tree(bytes: Uint8Array) {
  const cfb = CFB.parse(bytes);
  const root = cfb.FullPaths[0]!;
  const streams = new Map<string, Uint8Array>();
  cfb.FullPaths.forEach((p, k) => {
    const e = cfb.FileIndex[k]!;
    if (e.type === 2) streams.set(p.slice(root.length), Uint8Array.from((e.content ?? []) as ArrayLike<number>).subarray(0, e.size));
  });
  return streams;
}

const fromU16 = (b: Uint8Array) => new TextDecoder('utf-16le').decode(b);

describe('msg: segments', () => {
  it('finds names, addresses, subjects, ids, headers, bodies and attachments with kind, field and record', async () => {
    const segs = await collectSegments(msgHandler, writeMsg(spec), 'a.msg', REG);
    const byLoc = (loc: string) => find(segs, (s) => s.loc === loc);
    expect(byLoc('__substg1.0_0C1A001F')).toMatchObject({ text: 'Jürgen Müller', ctx: { kind: 'mail-header', field: 'From', record: 'message/sender' } });
    expect(byLoc('__substg1.0_0C1F001F').ctx).toMatchObject({ kind: 'mail-header', field: 'From', record: 'message/sender' });
    expect(byLoc('__substg1.0_5D01001F').text).toBe('juergen.mueller@helix-logistik.de');
    expect(byLoc('__substg1.0_0042001F').ctx.record).toBe('message/sent-representing');
    expect(byLoc('__substg1.0_0065001F').ctx.kind).toBe('mail-header');
    expect(byLoc('__substg1.0_5D02001F').ctx.kind).toBe('mail-header');
    expect(byLoc('__substg1.0_0E04001F#1')).toMatchObject({ text: 'Weiß, Hans', ctx: { kind: 'mail-header', field: 'To' } });
    expect(byLoc('__substg1.0_0E03001F#0')).toMatchObject({ text: 'Łukasz Nowak', ctx: { field: 'Cc' } });
    for (const loc of ['__substg1.0_0037001F', '__substg1.0_0E1D001F', '__substg1.0_0070001F']) expect(byLoc(loc).ctx.kind).toBe('subject');
    expect(byLoc('__substg1.0_1035001F#0')).toMatchObject({ text: 'AM0PR07MB.juergen@helix-logistik.de', ctx: { field: 'Message-ID' } });
    expect(byLoc('__substg1.0_1042001F#0').ctx.field).toBe('In-Reply-To');
    // recipients: name and address share the recipient storage as record
    const r1 = '__recip_version1.0_#00000001';
    for (const tag of ['3001001F', '3003001F', '39FE001F', '5FF6001F']) {
      expect(byLoc(`${r1}/__substg1.0_${tag}`).ctx).toMatchObject({ kind: 'mail-header', field: 'To', record: r1 });
    }
    expect(byLoc('__recip_version1.0_#00000002/__substg1.0_3001001F').ctx.field).toBe('Cc');
    // transport headers: same policy as .eml, Received not segmented
    expect(find(segs, (s) => s.loc.startsWith('__substg1.0_007D001F#') && s.ctx.field === 'From').text).toBe('Jürgen Müller');
    expect(segs.some((s) => s.text.includes('192.0.2.25'))).toBe(false);
    // bodies: plain, HTML and RTF hold the same blocks
    const blocks = (prefix: string) => segs.filter((s) => s.loc.startsWith(prefix + '#p')).map((s) => s.text);
    expect(blocks('__substg1.0_1000001F')).toEqual(['Hallo Eva,', 'wie besprochen.', 'Viele Grüße\nJürgen Müller\nHelix Logistik GmbH']);
    expect(blocks('__substg1.0_10130102')).toEqual(['Hallo Eva,', 'wie besprochen.', 'Viele Grüße\nJürgen Müller\njuergen.mueller@helix-logistik.de']);
    expect(blocks('__substg1.0_10090102')).toEqual(blocks('__substg1.0_10130102'));
    expect(find(segs, (s) => s.loc.startsWith('__substg1.0_10090102#a')).text).toBe('mailto:juergen.mueller@helix-logistik.de');
    expect(find(segs, (s) => s.loc.startsWith('__substg1.0_10130102#a')).ctx.kind).toBe('attribute');
    // attachments
    const a0 = '__attach_version1.0_#00000000';
    for (const tag of ['3707001F', '3704001F', '3001001F']) expect(byLoc(`${a0}/__substg1.0_${tag}`).ctx).toMatchObject({ kind: 'file-name', record: a0 });
    expect(find(segs, (s) => s.loc.startsWith('Notizen Müller.txt>')).text).toBe('Notiz von Jürgen Müller');
    // unique locs, envelope before bodies
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
    const firstBody = segs.findIndex((s) => s.ctx.kind === 'paragraph');
    expect(segs.slice(firstBody).some((s) => s.ctx.kind === 'mail-header')).toBe(false);
  });

  it('scan returns the input; write locs equal scan locs; images are reported', async () => {
    const msg = writeMsg(spec);
    const reg = REG;
    const scan: string[] = [];
    const issues: FileIssue[] = [];
    expect(await msgHandler.process(msg, reg.context('a.msg', 'scan', (s) => void scan.push(s.loc), (i) => issues.push(i)))).toBe(msg);
    const write: string[] = [];
    await msgHandler.process(msg, reg.context('a.msg', 'write', (s) => void write.push(s.loc), () => {}));
    expect(write).toEqual(scan);
    expect(issues).toEqual([expect.objectContaining({ level: 'info', code: 'image-not-checked', part: 'foto.png' })]);
  });
});

describe('msg: rewrite', () => {
  it('masks every place, drops address-bearing binaries and transport headers, keeps bodies in sync', async () => {
    const msg = writeMsg(spec);
    const { output, issues } = await rewriteWith(msgHandler, msg, MAP, 'a.msg', REG);
    expect(issues.filter((i) => i.level !== 'info')).toEqual([]);
    expect(await msgHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
    const all = (await collectSegments(msgHandler, output, 'a.msg', REG)).map((s) => s.text).join('\n');
    for (const k of Object.keys(MAP)) expect(all).not.toContain(k);
    expect(all).toContain('Peter Schulz');
    expect(all).toContain('Wagner, Hans');
    expect(all).toContain('Notizen Schulz.txt');
    expect(all).toContain('Notiz von Peter Schulz');

    const before = tree(msg);
    const after = tree(output);
    // search keys are gone, stream and property entry
    for (const p of ['__substg1.0_0C1D0102', '__substg1.0_003B0102', '__recip_version1.0_#00000000/__substg1.0_300B0102']) {
      expect(before.has(p)).toBe(true);
      expect(after.has(p)).toBe(false);
    }
    const rootProps = parseProps(after.get('__properties_version1.0')!, 32);
    expect(rootProps.entries.some((e) => e.tag === 0x0c1d0102 || e.tag === 0x003b0102)).toBe(false);
    expect(rootProps.header).toEqual(parseProps(before.get('__properties_version1.0')!, 32).header);
    // transport headers lose Received and Authentication-Results
    const headers = fromU16(after.get('__substg1.0_007D001F')!);
    expect(headers).not.toMatch(/^(Received|Authentication-Results):/m);
    expect(headers).toContain('From: "Peter Schulz" <p.schulz@example.org>');
    // bodies agree and PR_RTF_IN_SYNC stays true
    const b = msgBodies(output);
    expect(b.inSync).toBe(true);
    expect(b.plain).toContain('Peter Schulz');
    expect(b.html).toContain('Peter Schulz\np.schulz@example.org');
    expect(b.rtf).toBe(b.html);
    // sizes follow the streams
    const subj = rootProps.entries.find((e) => e.tag === 0x0037001f)!;
    expect(u32(subj.value)).toBe(after.get('__substg1.0_0037001F')!.length + 2);
    // RTF was recompressed with a valid CRC
    const rtf = decompressRtf(after.get('__substg1.0_10090102')!);
    expect(rtf.type).toBe('LZFu');
    expect(rtf.crcComputed).toBe(rtf.crcStored);
    // untouched streams are byte-identical
    expect(after.get('__attach_version1.0_#00000001/__substg1.0_37010102')).toEqual(before.get('__attach_version1.0_#00000001/__substg1.0_37010102'));
  });

  it('returns unchanged files byte-identical and is idempotent after the first write', async () => {
    const msg = writeMsg(spec);
    const reg = new HandlerRegistry([msgHandler]);
    const first = await msgHandler.process(msg, reg.context('a.msg', 'write', () => undefined, () => {}));
    expect(first).not.toBe(msg); // search keys and Received headers are dropped even without edits
    const second = await msgHandler.process(first, reg.context('a.msg', 'write', () => undefined, () => {}));
    expect(second).toBe(first);
    const masked = (await rewriteWith(msgHandler, msg, MAP)).output;
    const again = await rewriteWith(msgHandler, masked, MAP);
    expect(again.output).toBe(masked);
  });

  it('writes a valid compound file that the cfb library reads', async () => {
    const { output } = await rewriteWith(msgHandler, writeMsg(spec), MAP);
    const cfb = CFB.parse(output);
    expect(cfb.FullPaths.some((p) => p.includes('Sh33tJ5'))).toBe(false);
    expect(cfb.FullPaths).toContain('Root Entry/__nameid_version1.0/');
  });
});

// ---- hand-built messages ----------------------------------------------------------------------------------

interface P {
  tag: number;
  data?: Uint8Array;
  value?: number;
}

const u16 = (s: string) => new Uint8Array(new Uint16Array(Array.from(s, (c) => c.charCodeAt(0))).buffer);
const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function storage(dir: string, list: P[], headerSize: number, header?: (h: Uint8Array) => void): CfbEntry[] {
  const out: CfbEntry[] = [];
  const ps = new Uint8Array(headerSize + list.length * 16);
  header?.(ps);
  const dv = new DataView(ps.buffer);
  list.forEach((p, k) => {
    const o = headerSize + k * 16;
    dv.setUint32(o, p.tag >>> 0, true);
    dv.setUint32(o + 4, 6, true);
    const type = p.tag & 0xffff;
    if (p.data) {
      dv.setUint32(o + 8, p.data.length + (type === 0x001f ? 2 : type === 0x001e ? 1 : 0), true);
      out.push({ path: `${dir}__substg1.0_${(p.tag >>> 0).toString(16).toUpperCase().padStart(8, '0')}`, type: 'stream', content: p.data });
    } else dv.setUint32(o + 8, p.value ?? 0, true);
  });
  out.push({ path: `${dir}__properties_version1.0`, type: 'stream', content: ps });
  return out;
}

describe('msg: special cases', () => {
  it('rewrites the CN of X500 addresses and keeps the rest of the DN', async () => {
    const dn = '/O=EXCHANGELABS/OU=EXCHANGE ADMINISTRATIVE GROUP (FYDIBOHF23SPDLT)/CN=RECIPIENTS/CN=0a1b2c3d4e5f60718293a4b5c6d7e8f9-hweber';
    const entries = [
      ...storage('', [
        { tag: 0x001a001f, data: u16('IPM.Note') },
        { tag: 0x0c1a001f, data: u16('Hans Weber') },
        { tag: 0x0c1e001f, data: u16('EX') },
        { tag: 0x0c1f001f, data: u16(dn) },
      ], 32),
    ];
    const msg = writeCfb(entries);
    const segs = await collectSegments(msgHandler, msg);
    expect(find(segs, (s) => s.loc === '__substg1.0_0C1F001F#cn')).toMatchObject({ text: 'hweber', ctx: { kind: 'mail-header', field: 'From', record: 'message/sender' } });
    expect(find(segs, (s) => s.loc === '__substg1.0_0C1F001F#o').text).toBe('EXCHANGELABS');
    const { output } = await rewriteWith(msgHandler, msg, { hweber: 'jkurz', Weber: 'Kurz' });
    expect(fromU16(tree(output).get('__substg1.0_0C1F001F')!)).toBe(dn.replace('hweber', 'jkurz'));
    expect(await msgHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('reads the received-representing address (0x0078), not its address type (0x0077), and drops the submission id', async () => {
    const dn = '/O=FIRST ORGANIZATION/OU=EXCHANGE ADMINISTRATIVE GROUP (FYDIBOHF23SPDLT)/CN=RECIPIENTS/CN=KWEBER';
    const msg = writeCfb(
      storage('', [
        { tag: 0x001a001f, data: u16('IPM.Note') },
        { tag: 0x00470102, data: latin('c=DE;a= ;p=Weber Logistik;l=SRV01-250304100000Z-1') },
        { tag: 0x0077001f, data: u16('EX') },
        { tag: 0x0078001f, data: u16(dn) },
      ], 32),
    );
    const segs = await collectSegments(msgHandler, msg);
    expect(find(segs, (s) => s.loc === '__substg1.0_0078001F#cn')).toMatchObject({ text: 'KWEBER', ctx: { kind: 'mail-header', field: 'Received-By' } });
    expect(segs.some((s) => s.loc.startsWith('__substg1.0_0077'))).toBe(false);
    const { output } = await rewriteWith(msgHandler, msg, { KWEBER: 'JKURZ' });
    const t = tree(output);
    expect(fromU16(t.get('__substg1.0_0078001F')!)).toBe(dn.replace('KWEBER', 'JKURZ'));
    expect(t.has('__substg1.0_00470102')).toBe(false);
    expect(await msgHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('removes an attachment it cannot check and keeps it listed', async () => {
    const issues: FileIssue[] = [];
    const msg = writeCfb([
      ...storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }, { tag: 0x1000001f, data: u16('Anbei der Bericht') }], 32),
      ...storage('__attach_version1.0_#00000000/', [{ tag: 0x37050003, value: 1 }, { tag: 0x3707001f, data: u16('Bericht.bin') }, { tag: 0x37010102, data: new Uint8Array([0, 1, 2, 3]) }], 8),
    ]);
    const reg = new HandlerRegistry([msgHandler]);
    const output = await msgHandler.process(msg, reg.context('a.msg', 'write', () => undefined, (i) => issues.push(i)));
    expect(issues).toEqual([expect.objectContaining({ level: 'warn', code: 'attachment-removed', message: 'An attachment was removed: it cannot be checked' })]);
    const t = tree(output);
    expect(t.has('__attach_version1.0_#00000000/__substg1.0_37010102')).toBe(false);
    expect(fromU16(t.get('__attach_version1.0_#00000000/__substg1.0_3707001F')!)).toBe('Bericht.bin');
    expect(await msgHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('keeps PT_STRING8 in the code page and stores it as PT_UNICODE when the code page cannot hold the text', async () => {
    const msg = writeCfb(
      storage('', [
        { tag: 0x001a001e, data: latin('IPM.Note') },
        { tag: 0x0037001e, data: latin('Termin mit Herrn M\xfcller') },
        { tag: 0x0c1a001e, data: latin('J\xfcrgen M\xfcller') },
        { tag: 0x1000001e, data: latin('Gr\xfc\xdfe\r\nJ\xfcrgen M\xfcller\r\n\0') },
        { tag: 0x3ffd0003, value: 1252 },
      ], 32),
    );
    const segs = await collectSegments(msgHandler, msg);
    expect(find(segs, (s) => s.loc === '__substg1.0_0037001E')).toMatchObject({ text: 'Termin mit Herrn Müller', ctx: { kind: 'subject', limits: { charset: 'cp1252' } } });
    const { output } = await rewriteWith(msgHandler, msg, { Müller: 'Weiß', Jürgen: 'Łukasz' });
    const t = tree(output);
    expect(t.get('__substg1.0_0037001E')).toEqual(latin('Termin mit Herrn Wei\xdf'));
    expect(t.has('__substg1.0_1000001E')).toBe(false);
    expect(fromU16(t.get('__substg1.0_1000001F')!)).toBe('Grüße\r\nŁukasz Weiß\r\n\0');
    // the sender name holds "Ł", which windows-1252 lacks: it moved to PT_UNICODE
    expect(t.has('__substg1.0_0C1A001E')).toBe(false);
    expect(fromU16(t.get('__substg1.0_0C1A001F')!)).toBe('Łukasz Weiß');
    const ps = parseProps(t.get('__properties_version1.0')!, 32);
    expect(ps.entries.some((e) => e.tag === 0x0c1a001f)).toBe(true);
    expect(await msgHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
  });

  it('recurses into embedded messages', async () => {
    const inner = tree(writeMsg({ ...spec, attachments: [] }));
    const outerEntries: CfbEntry[] = [
      ...storage('', [
        { tag: 0x001a001f, data: u16('IPM.Note') },
        { tag: 0x0037001f, data: u16('Fwd: Termin') },
        { tag: 0x1000001f, data: u16('siehe Anhang') },
      ], 32, (h) => {
        h[12] = 1;
        h[20] = 1;
      }),
      ...storage('__attach_version1.0_#00000000/', [
        { tag: 0x37050003, value: 5 },
        { tag: 0x3001001f, data: u16('Termin mit Müller') },
        { tag: 0x3701000d, value: 0xffffffff },
      ], 8),
    ];
    const sub = '__attach_version1.0_#00000000/__substg1.0_3701000D/';
    for (const [p, c] of inner) {
      if (p.startsWith('__nameid')) continue;
      // the embedded message has a 24-byte property header
      const content = p === '__properties_version1.0' ? new Uint8Array([...c.subarray(0, 24), ...c.subarray(32)]) : c;
      outerEntries.push({ path: sub + p, type: 'stream', content });
    }
    const msg = writeCfb(outerEntries);
    const segs = await collectSegments(msgHandler, msg);
    expect(find(segs, (s) => s.loc === `${sub}__substg1.0_0C1A001F`)).toMatchObject({ text: 'Jürgen Müller', ctx: { record: `${sub}sender` } });
    expect(find(segs, (s) => s.loc === `${sub}__recip_version1.0_#00000000/__substg1.0_3001001F`).text).toBe('Eva Schmidt');
    const { output } = await rewriteWith(msgHandler, msg, MAP);
    expect(await msgHandler.verify(output, null as never)).toEqual({ ok: true, problems: [] });
    const all = (await collectSegments(msgHandler, output)).map((s) => s.text).join('\n');
    expect(all).not.toMatch(/Müller|Jürgen|helix-logistik/);
    expect(tree(output).has(`${sub}__substg1.0_0C1D0102`)).toBe(false);
    const embeddedProps = tree(output).get(`${sub}__properties_version1.0`)!;
    expect((embeddedProps.length - 24) % 16).toBe(0);
  });

  it('reads files written by the cfb library and drops its marker stream', async () => {
    const cfb = CFB.utils.cfb_new();
    const p = storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }, { tag: 0x0037001f, data: u16('Hallo Hans Weber') }], 32);
    for (const e of p) CFB.utils.cfb_add(cfb, e.path, e.content);
    const bytes = Uint8Array.from(CFB.write(cfb, { type: 'array' }) as ArrayLike<number>);
    expect(tree(bytes).has('\u0001Sh33tJ5')).toBe(true);
    const { output } = await rewriteWith(msgHandler, bytes, { Weber: 'Kurz' });
    expect(tree(output).has('\u0001Sh33tJ5')).toBe(false);
    expect(fromU16(tree(output).get('__substg1.0_0037001F')!)).toBe('Hallo Hans Kurz');
  });

  it('keeps named internet headers that the header policy keeps, as in the transport headers', async () => {
    // X-MimeOLE: a version number that looks like a phone number must not be masked here and kept there
    const guid = new Uint8Array([0x86, 0x03, 0x02, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46]);
    const name = u16('X-MimeOLE');
    const strings = new Uint8Array(4 + name.length);
    new DataView(strings.buffer).setUint32(0, name.length, true);
    strings.set(name, 4);
    const ents = new Uint8Array(8);
    new DataView(ents.buffer).setUint32(4, 1 | (3 << 1), true);
    const value = 'Produced By Microsoft MimeOLE V6.00.2900.3028';
    const msg = writeCfb([
      ...storage('', [
        { tag: 0x001a001f, data: u16('IPM.Note') },
        { tag: 0x007d001f, data: u16(`X-MimeOLE: ${value}\r\n`) },
        { tag: 0x8000001f, data: u16(value) },
      ], 32),
      { path: '__nameid_version1.0/__substg1.0_00020102', type: 'stream', content: guid },
      { path: '__nameid_version1.0/__substg1.0_00030102', type: 'stream', content: ents },
      { path: '__nameid_version1.0/__substg1.0_00040102', type: 'stream', content: strings },
    ]);
    expect((await collectSegments(msgHandler, msg)).some((s) => s.text.includes('2900'))).toBe(false);
  });

  it('drops named internet headers that the header policy drops, and names other named properties', async () => {
    const guid = new Uint8Array([0x86, 0x03, 0x02, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46]);
    const name1 = u16('x-originating-ip');
    const name2 = u16('x-custom-owner');
    const strings = new Uint8Array(4 + name1.length + 4 + name2.length + 2);
    new DataView(strings.buffer).setUint32(0, name1.length, true);
    strings.set(name1, 4);
    const off2 = (4 + name1.length + 3) & ~3;
    new DataView(strings.buffer).setUint32(off2, name2.length, true);
    strings.set(name2, off2 + 4);
    const ents = new Uint8Array(16);
    const dv = new DataView(ents.buffer);
    dv.setUint32(0, 0, true);
    dv.setUint32(4, 1 | (3 << 1) | (0 << 16), true);
    dv.setUint32(8, off2, true);
    dv.setUint32(12, 1 | (3 << 1) | (1 << 16), true);
    const msg = writeCfb([
      ...storage('', [
        { tag: 0x001a001f, data: u16('IPM.Note') },
        { tag: 0x8000001f, data: u16('[198.51.100.7]') },
        { tag: 0x8001001f, data: u16('Hans Weber') },
      ], 32),
      { path: '__nameid_version1.0/__substg1.0_00020102', type: 'stream', content: guid },
      { path: '__nameid_version1.0/__substg1.0_00030102', type: 'stream', content: ents },
      { path: '__nameid_version1.0/__substg1.0_00040102', type: 'stream', content: strings },
    ]);
    const segs = await collectSegments(msgHandler, msg);
    expect(segs.map((s) => s.text)).not.toContain('[198.51.100.7]');
    expect(find(segs, (s) => s.text === 'Hans Weber').ctx).toMatchObject({ kind: 'text', field: 'named:x-custom-owner' });
    const { output } = await rewriteWith(msgHandler, msg, {});
    const t = tree(output);
    expect(t.has('__substg1.0_8000001F')).toBe(false);
    expect(t.has('__substg1.0_8001001F')).toBe(true);
    expect(parseProps(t.get('__properties_version1.0')!, 32).entries.map((e) => e.tag)).toEqual([0x001a001f, 0x8001001f]);
  });

  it('fails OLE attachments and unknown parts; verify catches size mismatches', async () => {
    const issues: FileIssue[] = [];
    const ole = writeCfb([
      ...storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }], 32),
      ...storage('__attach_version1.0_#00000000/', [{ tag: 0x37050003, value: 6 }, { tag: 0x3701000d, value: 0xffffffff }], 8),
      { path: '__attach_version1.0_#00000000/__substg1.0_3701000D/\u0001Ole', type: 'stream', content: new Uint8Array(20) },
    ]);
    const reg = new HandlerRegistry([msgHandler]);
    await msgHandler.process(ole, reg.context('a.msg', 'scan', () => undefined, (i) => issues.push(i)));
    expect(issues).toEqual([expect.objectContaining({ level: 'fail', code: 'unsupported-attachment' })]);
    const odd = writeCfb([...storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }], 32), { path: 'Strange', type: 'stream', content: new Uint8Array(1) }]);
    await expect(msgHandler.process(odd, reg.context('a.msg', 'scan', () => undefined, () => {}))).rejects.toThrow(/No policy for part Strange/);
    // a size field that disagrees with its stream
    const entries = storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }, { tag: 0x0037001f, data: u16('abc') }], 32);
    const props = entries.find((e) => e.path === '__properties_version1.0')!;
    const ps = parseProps(props.content!, 32);
    ps.entries[1]!.value[0] = 99;
    props.content = serializeProps(ps);
    const v = await msgHandler.verify(writeCfb(entries), null as never);
    expect(v.ok).toBe(false);
    expect(v.problems[0]).toMatch(/0037001F declares 99 bytes/);
  });

  it('fails a TNEF attachment by its MIME tag, whatever its name', async () => {
    const issues: FileIssue[] = [];
    const msg = writeCfb([
      ...storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }], 32),
      ...storage('__attach_version1.0_#00000000/', [{ tag: 0x37050003, value: 1 }, { tag: 0x3707001f, data: u16('daten.dat') }, { tag: 0x370e001f, data: u16('application/ms-tnef') }, { tag: 0x37010102, data: new Uint8Array([0x78, 0x9f, 0x3e, 0x22]) }], 8),
    ]);
    const reg = new HandlerRegistry([msgHandler]);
    await msgHandler.process(msg, reg.context('a.msg', 'scan', () => undefined, (i) => issues.push(i)));
    expect(issues).toEqual([expect.objectContaining({ level: 'fail', code: 'tnef' })]);
  });

  it('finds property streams whose names are written in lower case', async () => {
    const entries = storage('', [{ tag: 0x001a001f, data: u16('IPM.Note') }, { tag: 0x0037001f, data: u16('Hallo Hans Weber') }], 32);
    for (const e of entries) e.path = e.path.replace(/__substg1\.0_([0-9A-F]{8})$/, (_m, t: string) => `__substg1.0_${t.toLowerCase()}`);
    const { output } = await rewriteWith(msgHandler, writeCfb(entries), { Weber: 'Kurz' });
    const t = tree(output);
    expect(fromU16((t.get('__substg1.0_0037001f') ?? t.get('__substg1.0_0037001F'))!)).toBe('Hallo Hans Kurz');
    expect(await msgHandler.verify(writeCfb(entries), null as never)).toEqual({ ok: true, problems: [] });
  });

  it('accepts .msg and .oft compound files only', () => {
    const head = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(msgHandler.accepts('x.msg', head)).toBe(true);
    expect(msgHandler.accepts('x.OFT', head)).toBe(true);
    expect(msgHandler.accepts('x.doc', head)).toBe(false);
    expect(msgHandler.accepts('x.msg', new Uint8Array(8))).toBe(false);
  });

  it('hands .eml attachments to the registry', async () => {
    const eml = new TextEncoder().encode('From: Hans Weber <hw@example.com>\r\nSubject: x\r\n\r\nGruss Hans Weber\r\n');
    const msg = writeMsg({ ...spec, attachments: [{ name: 'weitergeleitet.eml', mime: 'message/rfc822', bytes: eml }] });
    const reg = new HandlerRegistry([msgHandler, emlHandler]);
    const { output, issues } = await rewriteWith(msgHandler, msg, { Weber: 'Kurz' }, 'a.msg', reg);
    expect(issues).toEqual([]);
    expect(new TextDecoder().decode(tree(output).get('__attach_version1.0_#00000000/__substg1.0_37010102'))).toContain('Gruss Hans Kurz');
  });
});

describe('LZFu', () => {
  it('round-trips with a valid CRC and decodes the fixture writer’s literal stream', () => {
    const texts = [
      '',
      '{\\rtf1\\ansi\\ansicpg1252\\pard hello\\par}',
      '{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}' + 'abcabcabcabcabc'.repeat(500) + '}',
    ];
    for (const t of texts) {
      const raw = Uint8Array.from(t, (c) => c.charCodeAt(0));
      const c = compressRtf(raw);
      const d = decompressRtf(c);
      expect(d.rtf).toEqual(raw);
      expect(d.crcComputed).toBe(d.crcStored);
      expect(u32(c, 0)).toBe(c.length - 4);
    }
    const random = new Uint8Array(20000);
    let x = 7;
    for (let i = 0; i < random.length; i++) random[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
    expect(decompressRtf(compressRtf(random)).rtf).toEqual(random);
    const big = Uint8Array.from('{\\rtf1 ' + 'Gruss Hans Weber\\par '.repeat(3000) + '}', (c) => c.charCodeAt(0));
    expect(compressRtf(big).length).toBeLessThan(big.length / 4);
    // the uncompressed "MELA" form: sizes, type, no CRC
    const stored = new Uint8Array(16 + big.length);
    new DataView(stored.buffer).setUint32(0, big.length + 12, true);
    new DataView(stored.buffer).setUint32(4, big.length, true);
    new DataView(stored.buffer).setUint32(8, UNCOMPRESSED, true);
    stored.set(big, 16);
    expect(decompressRtf(stored)).toMatchObject({ type: 'MELA', rtf: big });
    // the example of [MS-OXRTFCP] 3.1.1
    const spec1 = new Uint8Array([
      0x2d, 0x00, 0x00, 0x00, 0x2b, 0x00, 0x00, 0x00, 0x4c, 0x5a, 0x46, 0x75, 0xf1, 0xc5, 0xc7, 0xa7, 0x03, 0x00, 0x0a, 0x00, 0x72, 0x63,
      0x70, 0x67, 0x31, 0x32, 0x35, 0x42, 0x32, 0x0a, 0xf3, 0x20, 0x68, 0x65, 0x6c, 0x09, 0x00, 0x20, 0x62, 0x77, 0x05, 0xb0, 0x6c, 0x64,
      0x7d, 0x0a, 0x80, 0x0f, 0xa0,
    ]);
    const d1 = decompressRtf(spec1);
    expect(String.fromCharCode(...d1.rtf)).toBe('{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n');
    expect(d1.crcComputed).toBe(d1.crcStored);
    expect(rtfCrc(new Uint8Array(0))).toBe(0);
  });
});

describe('CFB writer', () => {
  it('orders directory names as the specification does and survives many streams', () => {
    expect(['B', 'aa', 'a', 'Z', '_x'].sort(cfbNameCompare)).toEqual(['a', 'B', 'Z', 'aa', '_x']);
    const entries: CfbEntry[] = [];
    for (let k = 0; k < 300; k++) entries.push({ path: `s${k}/data`, type: 'stream', content: new Uint8Array(k * 37).fill(k & 255) });
    entries.push({ path: 'big', type: 'stream', content: new Uint8Array(3_000_000).fill(7) });
    const out = writeCfb(entries, '0b0d020000000000c000000000000046');
    const t = tree(out);
    expect(t.get('s299/data')!.length).toBe(299 * 37);
    expect(t.get('s12/data')![0]).toBe(12);
    expect(t.get('big')!.length).toBe(3_000_000);
    expect(CFB.parse(out).FileIndex[0]!.clsid).toBe('0b0d020000000000c000000000000046');
  });
});

