// Personal data with a fixed shape: emails, phone numbers, IBANs, tax and staff IDs, secrets.

export type PatternType = 'email' | 'phone' | 'iban' | 'id' | 'secret';

export interface PatternHit {
  type: PatternType;
  start: number;
  end: number;
  text: string;
}

export const EMAIL_RE = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+[A-Za-z]{2,24}(?![\p{L}\p{N}-])/gu;

// +49 89 123456-78, 0049 (0)89 1234567, 089/1234567, 0171 2345678, +41 44 123 45 67, (089) 12 34 56
const PHONE_RE = /(?<![\p{L}\p{N}+])(?:(?:\+|00)\d{1,3}[\s.\-/]*(?:\(0\)[\s.\-/]*)?|\(?0)\d{1,5}\)?(?:[\s.\-/]*\d{1,8}){1,5}(?![\p{L}\p{N}])/gu;
const PHONE_CUE = /(?:tel|telefon|fon|phone|mobil|mobile|handy|fax|cell|durchwahl|rufnummer|whatsapp|t|m|f)\.?\s*[:.]?\s*$/i;

const IBAN_RE = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?(?![A-Z0-9])/g;

const ID_RULES: { re: RegExp; cue?: RegExp }[] = [
  // VAT IDs
  { re: /(?<![A-Z0-9])(?:DE\s?\d{9}|ATU\s?\d{8}|CHE[-\s]?\d{3}\.\d{3}\.\d{3})(?![0-9])/g },
  // German tax ID, social security number, staff and customer numbers: only after a cue word
  {
    re: /(?<![\p{L}\p{N}])[A-Z]{0,3}[-\s]?\d[\d\s/-]{3,16}\d[A-Z]?(?![\p{L}\p{N}])/gu,
    cue: /(?:steuer-?id(?:-?nr)?|steuernummer|idnr|identifikationsnummer|sozialversicherungs(?:nummer|-?nr)|sv-?nr|rentenversicherungsnummer|personal-?(?:nummer|nr)|pers\.?-?nr|mitarbeiter-?(?:nummer|nr|id)|employee\s*(?:id|no|number)|staff\s*(?:id|no)|kunden-?(?:nummer|nr)|customer\s*(?:id|no|number)|ausweis-?(?:nummer|nr)|pass(?:port)?-?(?:nummer|nr|no)|führerschein-?(?:nummer|nr)|krankenversicherten-?(?:nummer|nr)|vertragsnummer)\s*[:#.]?\s*$/i,
  },
  // card numbers, checked with Luhn below
  { re: /(?<![\p{N}])(?:\d[ -]?){12,18}\d(?![\p{N}])/gu },
];

const LOOSE_ID_CUE = /(?:steuer-?id|steuernummer|sozialversicherungs|sv-?nr|personal-?(?:nummer|nr)|pers\.?-?nr|mitarbeiter-?(?:nummer|nr|id)|employee\s*(?:id|no|number)|staff\s*(?:id|no|number)|personnel\s*(?:id|no|number)|kunden-?(?:nummer|nr)|customer\s*(?:id|no|number)|ausweis|passport|reisepass|führerschein|krankenversicherten|versicherungsnummer)/i;

const SECRET_RE = /(?:passwor[dt]|kennwort|pwd|pin|api[-_ ]?key|token|secret|zugangsdaten)\s*[:=]\s*(\S{4,})/gi;

export function findPatterns(text: string): PatternHit[] {
  const hits: PatternHit[] = [];
  // every pattern needs an @, a digit, or : or = (secrets): most segments have none of them
  const at = text.includes('@');
  const digit = /\d/.test(text);
  const secret = text.includes(':') || text.includes('=');
  if (!at && !digit && !secret) return hits;
  if (at) for (const m of text.matchAll(EMAIL_RE)) hits.push({ type: 'email', start: m.index, end: m.index + m[0].length, text: m[0] });
  if (digit) findNumbers(text, hits);
  if (secret) {
    for (const m of text.matchAll(SECRET_RE)) {
      const v = m[1]!;
      const start = m.index + m[0].length - v.length;
      hits.push({ type: 'secret', start, end: start + v.length, text: v });
    }
  }
  return resolveOverlaps(hits);
}

function findNumbers(text: string, hits: PatternHit[]) {
  for (const m of text.matchAll(IBAN_RE)) {
    if (validIban(m[0])) hits.push({ type: 'iban', start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  for (const m of text.matchAll(PHONE_RE)) {
    const s = m[0].trim();
    const start = m.index + m[0].indexOf(s);
    if (isPhone(s, text.slice(Math.max(0, start - 24), start))) hits.push({ type: 'phone', start, end: start + s.length, text: s });
  }
  for (const rule of ID_RULES) {
    for (const m of text.matchAll(rule.re)) {
      const s = m[0].trim();
      const start = m.index + m[0].indexOf(s);
      if (rule.cue && !rule.cue.test(text.slice(Math.max(0, start - 40), start))) {
        // "Personalnummer von Alina Rother lautet PN-556849": cue a few words back, code-like value
        const near = text.slice(Math.max(0, start - 80), start);
        if (!(LOOSE_ID_CUE.test(near) && /^(?:[A-Z]{1,4}[-\s]?\d{4,}|\d{6,})$/.test(s))) continue;
      }
      if (rule === ID_RULES[2] && !luhn(s)) continue;
      hits.push({ type: 'id', start, end: start + s.length, text: s });
    }
  }
}

function resolveOverlaps(hits: PatternHit[]): PatternHit[] {
  const prio: Record<PatternType, number> = { email: 0, iban: 1, secret: 2, id: 3, phone: 4 };
  hits.sort((a, b) => a.start - b.start || prio[a.type] - prio[b.type] || b.end - a.end);
  const out: PatternHit[] = [];
  for (const h of hits) {
    const last = out[out.length - 1];
    if (last && h.start < last.end) continue;
    out.push(h);
  }
  return out;
}

const DATE_LIKE = /^(?:\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}[./-]\d{1,2}[./-]\d{1,2})$/;

function isPhone(s: string, before: string): boolean {
  const digits = s.replace(/\D/g, '').replace(/^00/, '');
  if (digits.length < 7 || digits.length > 15) return false;
  if (DATE_LIKE.test(s)) return false;
  // a date inside: "03-05-2026 03" in a file name, "2026-05-03 14" in a log line
  if (!/^\+/.test(s) && /(?:^|\D)(?:\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}|(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2})(?:\D|$)/.test(s)) return false;
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) return false; // amount like 1.187.400
  const international = /^(\+|00)/.test(s);
  const national = /^\(?0\d/.test(s);
  if (!international && !national) return false;
  if (PHONE_CUE.test(before)) return true;
  // Without a cue word require a phone-like shape: a separator after the area code, or a long run of digits.
  if (international) return true;
  return /^\(?0\d{1,5}\)?[\s/\-]/.test(s) || digits.length >= 10;
}

export function validIban(raw: string): boolean {
  const s = raw.replace(/\s+/g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const re = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of re) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

function luhn(raw: string): boolean {
  const d = raw.replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

export function splitEmail(email: string): { local: string; domain: string } {
  const at = email.lastIndexOf('@');
  return { local: email.slice(0, at), domain: email.slice(at + 1).toLowerCase() };
}
