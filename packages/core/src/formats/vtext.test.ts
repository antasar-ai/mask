import { describe, expect, it } from 'vitest';
import { collectSegments, rewriteWith } from '../testing.ts';
import { fromUtf8, utf8 } from './encoding.ts';
import { fold, vtextHandler } from './vtext.ts';

const ics = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'ORGANIZER;CN="Mustermann, Max":mailto:max@example.com',
  'ATTENDEE;ROLE=REQ-PARTICIPANT;CN=Erika Musterfrau:mailto:erika@example.com',
  'SUMMARY:Abstimmung mit Max Mustermann',
  'DESCRIPTION:Hallo Erika\\, bitte Unterlagen mitbringen.\\nGruß Max Mustermann',
  '  und weitere Zeilen',
  'LOCATION:Raum 3\; Berlin',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nN:Müller;Jürgen;;Dr.;\r\nFN:Dr. Jürgen Müller\r\nEMAIL;TYPE=work:juergen@example.com\r\nTEL:+49 30 1234567\r\nADR;TYPE=work:;;Hauptstr. 1;Berlin;;10115;DE\r\nEND:VCARD\r\n';

describe('ics/vcf handler', () => {
  it('reads iCalendar properties and parameters', async () => {
    const segs = await collectSegments(vtextHandler, utf8(ics), 'a.ics');
    expect(segs.find((s) => s.text === 'Mustermann, Max')!.ctx).toMatchObject({ kind: 'mail-header', field: 'ORGANIZER' });
    expect(segs.find((s) => s.text === 'erika@example.com')!.ctx.field).toBe('ATTENDEE');
    expect(segs.find((s) => s.ctx.kind === 'subject')!.text).toBe('Abstimmung mit Max Mustermann');
    expect(segs.find((s) => s.ctx.field === 'DESCRIPTION')!.text).toBe('Hallo Erika, bitte Unterlagen mitbringen.\nGruß Max Mustermann und weitere Zeilen');
    expect(segs.find((s) => s.ctx.field === 'LOCATION')!.text).toBe('Raum 3; Berlin');
    expect(new Set(segs.map((s) => s.loc)).size).toBe(segs.length);
  });

  it('rewrites with escaping and folding, keeps other lines', async () => {
    const long = 'Mustermann-Langname-mit-sehr-vielen-Zeichen-damit-die-Zeile-gefaltet-wird';
    const { output } = await rewriteWith(vtextHandler, utf8(ics), { Max: 'Ben', Erika: 'A;B', Mustermann: long }, 'a.ics');
    const out = fromUtf8(output);
    expect(out).toContain('VERSION:2.0\r\nBEGIN:VEVENT\r\n');
    expect(out).toContain(`ORGANIZER;CN="${long.slice(0, 54)}`);
    expect(out).toContain('CN="A;B Musterfrau":mailto:erika@example.com');
    for (const line of out.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    const segs = await collectSegments(vtextHandler, output, 'a.ics');
    expect(segs.find((s) => s.ctx.field === 'DESCRIPTION')!.text).toBe(`Hallo A;B, bitte Unterlagen mitbringen.\nGruß Ben ${long} und weitere Zeilen`);
    expect(segs.find((s) => s.ctx.field === 'ORGANIZER' && s.loc.includes(';CN'))!.text).toBe(`${long}, Ben`);
    expect((await vtextHandler.verify(output, {} as never)).ok).toBe(true);
  });

  it('reads vCard structured values and keeps identity', async () => {
    const input = utf8(vcf);
    const segs = await collectSegments(vtextHandler, input, 'a.vcf');
    expect(segs.filter((s) => s.ctx.field === 'N').map((s) => s.text)).toEqual(['Müller', 'Jürgen', 'Dr.']);
    expect(segs.filter((s) => s.ctx.field === 'ADR').map((s) => s.text)).toEqual(['Hauptstr. 1', 'Berlin', '10115', 'DE']);
    expect(segs.find((s) => s.ctx.field === 'TEL')!.text).toBe('+49 30 1234567');
    expect((await rewriteWith(vtextHandler, input, { Nobody: 'x' }, 'a.vcf')).output).toBe(input);
    const { output } = await rewriteWith(vtextHandler, input, { Müller: 'Meier', Hauptstr: 'Weg' }, 'a.vcf');
    expect(fromUtf8(output)).toBe(vcf.replace(/Müller/g, 'Meier').replace('Hauptstr', 'Weg'));
  });

  it('folds without splitting characters', () => {
    const f = fold(`DESCRIPTION:${'ü'.repeat(60)}`, '\r\n');
    for (const l of f.split('\r\n')) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
    expect(f.replace(/\r\n /g, '')).toBe(`DESCRIPTION:${'ü'.repeat(60)}`);
  });
});
