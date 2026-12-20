import { describe, expect, it } from 'vitest';
import { domainLabels, findPatterns, RESERVED_DOMAIN, splitEmail, validIban } from './patterns.ts';

/** "type text" of every hit, with a * for hits found by a cue word. */
const found = (text: string) => findPatterns(text).map((h) => `${h.type}${h.cued ? '*' : ''} ${h.text}`);

describe('phone numbers', () => {
  it('finds North American numbers by their shape, but not three space-separated counts', () => {
    expect(found('Call (212) 555-0147 or 212-555-0148, +1 212 555 0149')).toEqual(['phone (212) 555-0147', 'phone 212-555-0148', 'phone +1 212 555 0149']);
    expect(found('Stückzahlen 300 400 5000')).toEqual([]);
    expect(found('Phone: 212 555 0147').map((h) => h.replace('*', ''))).toEqual(['phone 212 555 0147']);
  });

  it('leave a number inside a reference code, unless a phone cue precedes it', () => {
    expect(found('Beleg BL-2025-0731-418 liegt vor')).toEqual([]);
    expect(found('Ticket INV#0731 418')).toEqual([]);
    expect(found('Tel/030 1234567').map((h) => h.replace('*', ''))).toEqual(['phone 030 1234567']);
  });

  it('pass over long digit runs quickly, and still find a phone next to them', () => {
    const ids = ('0' + '1'.repeat(40) + 'x ').repeat(1000);
    const t = performance.now();
    const hits = findPatterns(`${ids}Tel. 089 1234567`);
    expect(performance.now() - t).toBeLessThan(200);
    expect(hits.map((h) => `${h.type} ${h.text}`)).toEqual(['phone 089 1234567']);
  });

  it.each([
    ['+49 89 123456-78', 'phone +49 89 123456-78'],
    ['0049 (0)89 1234567', 'phone 0049 (0)89 1234567'],
    ['ruf an: 089/1234567', 'phone 089/1234567'],
    ['(089) 12 34 56 7', 'phone (089) 12 34 56 7'],
    ['0171 2345678', 'phone 0171 2345678'],
    ['01712345678', 'phone 01712345678'],
    ['Tel.: 0891234567', 'phone* 0891234567'],
    ['Mobil 0171-2345678', 'phone* 0171-2345678'],
  ])('finds %s', (text, hit) => {
    expect(found(text)).toEqual([hit]);
  });

  it.each([
    ['dates', 'am 03.05.2026 um 14 Uhr'],
    ['a date glued to a number', 'LK_16-06-2026_02'],
    ['an ISO date in a log', '2026-05-03 14:22'],
    ['an amount', 'Budget 1.187.400'],
    ['too few digits', '089 123'],
    ['too many digits', '+49 89 1234 5678 9012 345'],
    ['no leading 0 or +', 'Ticket 4711 0815 42'],
    ['a short number without a cue or separator', '0891234'],
    ['digits inside a word', 'Version0891234567'],
  ])('leaves %s alone', (_what, text) => {
    expect(found(text).filter((h) => h.startsWith('phone'))).toEqual([]);
  });
});

describe('emails', () => {
  it('finds addresses with umlauts and subdomains, and not their neighbours', () => {
    expect(found('an anna.müller@mail.helix-logistik.de, cc: x@y.io.')).toEqual(['email anna.müller@mail.helix-logistik.de', 'email x@y.io']);
    expect(found('user@host')).toEqual([]);
    expect(found('a@b.c')).toEqual([]);
  });

  it('splits an address and knows the reserved domains', () => {
    expect(splitEmail('Anna.M@Helix.DE')).toEqual({ local: 'Anna.M', domain: 'helix.de' });
    for (const d of ['example.com', 'x.example', 'mail.test', 'a.invalid', 'localhost', 'example.org']) expect(RESERVED_DOMAIN.test(d), d).toBe(true);
    for (const d of ['example.de', 'examples.com', 'testing.de', 'mylocalhost.de']) expect(RESERVED_DOMAIN.test(d), d).toBe(false);
  });
});

describe('IBANs', () => {
  it('finds a valid IBAN, grouped or not, and checks the checksum', () => {
    expect(found('IBAN DE89 3704 0044 0532 0130 00 bitte')).toEqual(['iban DE89 3704 0044 0532 0130 00']);
    expect(found('DE89370400440532013000')).toEqual(['iban DE89370400440532013000']);
    expect(found('DE88 3704 0044 0532 0130 00').filter((h) => h.startsWith('iban'))).toEqual([]);
  });

  it('validIban takes lower case and spaces, and refuses lengths outside 15 to 34', () => {
    expect(validIban('de89 3704 0044 0532 0130 00')).toBe(true);
    expect(validIban('GB82WEST12345698765432')).toBe(true);
    expect(validIban('GB82WEST12345698765433')).toBe(false);
    expect(validIban('NO9386011117947')).toBe(true); // 15, the shortest
    expect(validIban('NO938601111794')).toBe(false);
    expect(validIban(`DE89${'0'.repeat(31)}`)).toBe(false);
  });
});

describe('IDs', () => {
  it('finds VAT IDs by their shape alone', () => {
    expect(found('USt-IdNr. DE123456789')).toEqual(['id DE123456789']);
    expect(found('UID ATU12345678')).toEqual(['id ATU12345678']);
    expect(found('CHE-123.456.789 MWST')).toEqual(['id CHE-123.456.789']);
  });

  it('finds tax, social security and staff numbers only after a cue word', () => {
    expect(found('Steuer-ID: 12 345 678 901')).toEqual(['id* 12 345 678 901']);
    expect(found('Personalnummer 004711')).toEqual(['id* 004711']);
    // the value ends at the line: the list item below stays
    expect(found('Personalnummer 004711\n6) Projektstart')).toEqual(['id* 004711']);
    expect(found('Kundennr.: KD-48213')).toEqual(['id* KD-48213']);
    // a cue a few words back takes a code-like value only
    expect(found('Die Personalnummer von Alina Rother lautet PN-556849.')).toEqual(['id* PN-556849']);
    expect(found('Die Personalnummer von Alina Rother lautet 12-34.')).toEqual([]);
    expect(found('Raum 004711')).toEqual([]);
  });

  it('finds card numbers that pass the Luhn check only', () => {
    expect(found('Karte 4111 1111 1111 1111')).toEqual(['id 4111 1111 1111 1111']);
    expect(found('Karte 4111 1111 1111 1112')).toEqual([]);
  });

  it('finds Jira and Azure DevOps user identifiers, and keeps the markup around them', () => {
    expect(found('[~accountid:557058:f58131cb-b67d-43c7-b30d-6b58d40bd077] fragt')).toEqual(['id 557058:f58131cb-b67d-43c7-b30d-6b58d40bd077']);
    expect(found('Danke [~jdoe]!')).toEqual(['id jdoe']);
    expect(found('assignee JIRAUSER10400')).toEqual(['id JIRAUSER10400']);
    expect(found('https://x.atlassian.net/secure/ViewProfile.jspa?username=jdoe&a=1')).toEqual(['id jdoe']);
    expect(found('descriptor aad.MDAwMDAwMDAtMDAwMC04ODg4')).toEqual(['id aad.MDAwMDAwMDAtMDAwMC04ODg4']);
    expect(found('/_apis/Identities/9f0c3c1e-0000-4000-8000-000000000001')).toEqual(['id 9f0c3c1e-0000-4000-8000-000000000001']);
    expect(found('<a data-vss-mention="version:2.0,9f0c3c1e-0000-4000-8000-000000000001">@Anna</a>')).toEqual(['id 9f0c3c1e-0000-4000-8000-000000000001']);
    // already masked
    expect(found('[~[id]]')).toEqual([]);
  });
});

describe('secrets', () => {
  it('takes what follows a cue word when it looks like a secret', () => {
    expect(found('Passwort: Sommer2026!')).toEqual(['secret* Sommer2026!']);
    expect(found('api_key=sk-abc123XYZ.')).toEqual(['secret* sk-abc123XYZ']);
    expect(found('Kennwort: GeHeim')).toEqual(['secret* GeHeim']);
  });

  it('leaves words, short values and placeholders', () => {
    expect(found('Passwort: siehe Keepass')).toEqual([]);
    expect(found('Passwort: abc')).toEqual([]);
    expect(found('Passwort: geheim')).toEqual([]);
    expect(found('Passwort: [secret]')).toEqual([]);
  });
});

describe('overlaps', () => {
  it('keeps one hit per place: email before IBAN before secret before ID before phone, then the longest', () => {
    expect(found('Tel. +49 89 1234567 oder Mail max@firma.de')).toEqual(['phone* +49 89 1234567', 'email max@firma.de']);
    const hits = findPatterns('pwd=+491711234567');
    expect(hits.map((h) => h.type)).toEqual(['secret']);
  });

  it('returns nothing quickly for text without @, digits, : or =', () => {
    expect(findPatterns('Ein ganz normaler Satz ohne Daten')).toEqual([]);
  });
});

describe('Jira and Azure DevOps user identifiers', () => {
  const ids = (text: string) => findPatterns(text).filter((h) => h.type === 'id').map((h) => h.text);
  it('finds every form, in any case where the pattern allows it', () => {
    const guid = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
    expect(ids('bitte [~jdoe] und [~ACCOUNTID:557058:f58131cb-b67d-43c7-b30d-6b58d40bd077] prüfen')).toEqual(['jdoe', '557058:f58131cb-b67d-43c7-b30d-6b58d40bd077']);
    expect(ids('Kommentar;557058:f58131cb-b67d-43c7-b30d-6b58d40bd077;ok')).toEqual(['557058:f58131cb-b67d-43c7-b30d-6b58d40bd077']);
    expect(ids('gesehen von JIRAUSER10101.')).toEqual(['JIRAUSER10101']);
    expect(ids('https://x.atlassian.net/secure/ViewProfile.jspa?NAME=x&userKey=jdoe')).toEqual(['jdoe']);
    for (const d of ['aad', 'aadgp', 'msa', 'vssgp', 'svc', 's2s', 'bnd', 'imp']) expect(ids(`Deskriptor ${d}.MDAwMDAwMDAtMDAwMC04ODg4`)).toEqual([`${d}.MDAwMDAwMDAtMDAwMC04ODg4`]);
    expect(ids(`https://dev.azure.com/org/_apis/IDENTITIES/${guid}`)).toEqual([guid]);
    expect(ids(`<a DATA-VSS-MENTION="version:2.0,${guid}">@Anna</a>`)).toEqual([guid]);
  });
});

describe('enterprise numbers that are no phone, card or secret', () => {
  it('reads no zero-padded ID as a phone, and still finds 0049 and national numbers', () => {
    expect(found('Kostenstelle 0000012345, Auftrag 000047110815')).toEqual([]);
    expect(found('Tel. 0000012345')).toEqual([]);
    expect(found('0049 89 1234567').map((h) => h.replace('*', ''))).toEqual(['phone 0049 89 1234567']);
    expect(found('Artikel 0815 4711 0815')).toEqual([]);
    expect(found('Tel. 0815 4711 0815').map((h) => h.replace('*', ''))).toEqual(['phone 0815 4711 0815']);
  });

  it('takes a payment card only with an issuer prefix and length, and whole', () => {
    expect(found('Karte 4111 1111 1111 1111')).toEqual(['id 4111 1111 1111 1111']);
    expect(found('Amex 3782 822463 10005')).toEqual(['id 3782 822463 10005']);
    // a millisecond timestamp, an EAN-13 barcode and an ERP number pass Luhn by chance, not by issuer
    expect(found('ts=1734608400000')).toEqual([]);
    expect(found('EAN 4006381333931')).toEqual([]);
    expect(found('Beleg 1000000000000009')).toEqual([]);
    expect(found('X4111111111111111')).toEqual([]);
  });

  it('reads a secret cue only as a whole word', () => {
    expect(found('Spin: 2026x, Pinguin: abc123')).toEqual([]);
    expect(found('PIN: 4711x')).toEqual(['secret* 4711x']);
  });

  it('splits a domain before its public suffix, also a two-part one', () => {
    expect(domainLabels('helix.de')).toEqual(['helix']);
    expect(domainLabels('mail.helix-logistik.co.uk')).toEqual(['mail', 'helix-logistik']);
    expect(domainLabels('wien.gv.at')).toEqual(['wien']);
    expect(domainLabels('helix.com.au')).toEqual(['helix']);
  });
});
