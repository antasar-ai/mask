// Personal data with a fixed shape: emails, phone numbers, IBANs, tax and staff IDs, secrets.

import { anyOf, ID_NEAR_WORDS, ID_TEXT_WORDS, PHONE_TEXT_WORDS } from './words.ts';

export type PatternType = 'email' | 'phone' | 'iban' | 'id' | 'secret';

export interface PatternHit {
  type: PatternType;
  start: number;
  end: number;
  text: string;
  /** Found by a cue word before it (Tel., Personalnummer, Passwort:), not by its shape alone. */
  cued?: boolean;
}

/** An original link can carry a sharing token, email or encoded path. */
export const SHARE_LINK = /https?:\/\/(?:[\w.-]+\.sharepoint\.(?:com|de|us|cn)|1drv\.ms|onedrive\.live\.com)\/[^\s<>"\]]+/gi;

export const EMAIL_RE = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{M}\p{N}._%+-]+(?:['’][\p{L}\p{M}\p{N}._%+-]+)*@(?:[\p{L}\p{N}-]+\.)+[A-Za-z]{2,24}(?![\p{L}\p{N}-])/gu;

// +49 89 123456-78, 0049 (0)89 1234567, 089/1234567, 0171 2345678, +41 44 123 45 67, (089) 12 34 56
// a number never starts 000: zero-padded IDs (0000012345) are no phone
const PHONE_RE = /(?<![\p{L}\p{N}+])(?:(?:\+|00(?=[1-9]))\d{1,3}[\s.\-/]*(?:\(0\)[\s.\-/]*)?|\(?0(?=[1-9]))\d{1,5}\)?(?:[\s.\-/]*\d{1,8}){1,5}(?![\p{L}\p{N}])/gu;
// a cue word right before a value; a dot is optional, a space may be a hyphen or several spaces
const CUE = { sep: String.raw`[-\s]*`, dot: String.raw`\.?` };
const PHONE_CUE = new RegExp(String.raw`${anyOf(PHONE_TEXT_WORDS, CUE)}\.?\s*[:.]?\s*$`, 'i');

const IBAN_RE = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[ \u00a0\u202f\t]?[A-Z0-9]{4}){2,7}(?:[ \u00a0\u202f\t]?[A-Z0-9]{1,3})?(?![A-Z0-9])/gi;

const ID_RULES: { re: RegExp; cue?: RegExp }[] = [
  // VAT IDs
  { re: /(?<![A-Z0-9])(?:DE\s?\d{9}|ATU\s?\d{8}|CHE[-\s]?\d{3}\.\d{3}\.\d{3})(?![0-9])/g },
  // German tax ID, social security number, staff and customer numbers: only after a cue word
  {
    // spaces and tabs only: "Personalnummer 004711\n6) Projektstart" ends at the line
    re: /(?<![\p{L}\p{N}])[A-Z]{0,3}[- \t]?\d[\d \t/-]{3,16}\d[A-Z]?(?![\p{L}\p{N}])/gu,
    cue: new RegExp(String.raw`${anyOf(ID_TEXT_WORDS, CUE)}\s*[:#.]?\s*$`, 'i'),
  },
  // card numbers, checked below (isCard): not a millisecond timestamp, a barcode or an ERP number
  { re: /(?<![\p{L}\p{N}])(?:\d[ -]?){12,18}\d(?![\p{L}\p{N}])/gu },
];

const LOOSE_ID_CUE = new RegExp(anyOf(ID_NEAR_WORDS, CUE), 'i');

// a whole cue word: "Spin: 2026" holds no PIN
const SECRET_RE = /(?<![\p{L}])(?:passwor[dt]|kennwort|pwd|pin|api[-_ ]?key|token|secret|zugangsdaten)\s*[:=]\s*(\S{4,})/giu;

/** Jira mentions: [~accountid:557058:f581…], [~jdoe]. */
export const JIRA_MENTION_RE = /\[~(?:accountid:)?([^\]\s]{2,80})\]/dgi;

export const UUID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
// Jira and Azure DevOps user identifiers. Group 1 is the identifier; the markup around it stays.
// need: what a text must contain for the pattern to match at all, checked first because most texts have none of it
const TRACKER_IDS: { re: RegExp; need: (text: string) => boolean }[] = [
  { re: JIRA_MENTION_RE, need: (t) => t.includes('[~') },
  // Jira Cloud account IDs: 557058:f58131cb-…, also inside avatar URLs and "date;accountId;text" comment cells
  { re: new RegExp(String.raw`(?<![\p{L}\p{N}])([0-9a-f]{6}:${UUID})(?![\p{L}\p{N}])`, 'dgiu'), need: (t) => t.includes(':') && t.includes('-') },
  // Jira Server / Data Center user keys
  { re: /(?<![\p{L}\p{N}])(JIRAUSER\d+)(?![\p{L}\p{N}])/dgu, need: (t) => t.includes('JIRAUSER') },
  // user IDs in URLs: ?accountId=…, ?ownerId=jdoe, ?username=jdoe
  { re: /[?&](?:accountId|ownerId|username|userKey|userId)=([^&\s"'<>#]{2,80})/dgi, need: (t) => t.includes('=') && (t.includes('?') || t.includes('&')) },
  // Azure DevOps subject descriptors and identity URLs: aad.MDAw…, /MemberAvatars/aad.…, /Identities/<guid>
  { re: /(?<![\p{L}\p{N}])((?:aad|aadgp|msa|vssgp|svc|s2s|bnd|imp)\.[A-Za-z0-9_-]{16,})/dgu, need: (t) => /(?:aad|aadgp|msa|vssgp|svc|s2s|bnd|imp)\./.test(t) },
  { re: /\/(?:Identities|MemberAvatars)\/([^/?\s"'<>#]{8,})/dgi, need: (t) => /\/(?:identities|memberavatars)\//i.test(t) },
  // Azure DevOps mentions in HTML: data-vss-mention="version:2.0,<guid>"
  { re: new RegExp(String.raw`data-vss-mention=["']?version:[\d.]+,(${UUID})`, 'dgi'), need: (t) => /data-vss-mention/i.test(t) },
];

export function findPatterns(text: string): PatternHit[] {
  const hits: PatternHit[] = [];
  // every pattern needs an @, a digit, or : or = (secrets): most segments have none of them
  const at = text.includes('@');
  const digit = /\d/.test(text);
  const secret = text.includes(':') || text.includes('=');
  const tracker = secret || /[~/.]|JIRAUSER/.test(text);
  if (!at && !digit && !tracker) return hits;
  if (at) for (const m of text.matchAll(EMAIL_RE)) hits.push({ type: 'email', start: m.index, end: m.index + m[0].length, text: m[0] });
  if (digit) findNumbers(text, hits);
  if (secret) {
    for (const m of text.matchAll(SECRET_RE)) {
      const v = secretValue(m[1]!);
      if (!v) continue;
      const start = m.index + m[0].length - m[1]!.length;
      hits.push({ type: 'secret', start, end: start + v.length, text: v, cued: true });
    }
  }
  if (tracker) {
    for (const { re, need } of TRACKER_IDS) {
      if (!need(text)) continue;
      for (const m of text.matchAll(re)) {
        const [start, end] = m.indices![1]!;
        // an ID that is already a placeholder stays: [~[id]] after masking
        if (/[[\]]/.test(m[1]!)) continue;
        hits.push({ type: 'id', start, end, text: m[1]! });
      }
    }
  }
  return resolveOverlaps(hits);
}

function findNumbers(text: string, hits: PatternHit[]) {
  for (const m of text.matchAll(IBAN_RE)) {
    // A following word can look like one more alphanumeric group. Test complete
    // groups from the right, accepting only a valid checksum.
    let candidate = m[0];
    while (candidate.length >= 15) {
      if (validIban(candidate)) {
        hits.push({ type: 'iban', start: m.index, end: m.index + candidate.length, text: candidate });
        break;
      }
      const shorter = candidate.replace(/\s+\S+$/, '');
      if (candidate === shorter) break;
      candidate = shorter;
    }
  }
  // North American area codes, including a number with no country prefix. Three space-separated numbers
  // (Stückzahlen 300 400 5000) are a phone only with a country code, brackets, matching - or . separators, or a cue.
  for (const m of text.matchAll(/(?<![\p{L}\p{N}+])(\+?1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?|[2-9]\d{2}([ .-]))[2-9]\d{2}([ .-])\d{4}(?![\p{L}\p{N}])/gu)) {
    const shaped = m[1] || !m[2] || (m[2] === m[3] && m[2] !== ' ');
    if (!shaped && !PHONE_CUE.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
    hits.push({ type: 'phone', start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  // a run of 18 digits or more is never part of a phone (15 at most, after 00); hidden from the pattern, whose
  // nested groups would otherwise try every split of the run before giving up
  const phoneText = text.replace(/\d{18,}/g, (run) => 'x'.repeat(run.length)).replace(/[\r\n]/g, '|');
  for (const m of phoneText.matchAll(PHONE_RE)) {
    const s = text.slice(m.index, m.index + m[0].length).trim();
    const start = m.index + m[0].indexOf(s);
    const before = text.slice(Math.max(0, start - 24), start);
    // 0731-418 of BL-2025-0731-418 or INV#0731 418: part of a code, unless a phone cue precedes it (Tel/030 …)
    if (/[\p{L}\p{N}][-#/_]$/u.test(before) && !PHONE_CUE.test(before.slice(0, -1))) continue;
    if (isPhone(s, before)) hits.push({ type: 'phone', start, end: start + s.length, text: s, cued: PHONE_CUE.test(before) || undefined });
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
      if (rule === ID_RULES[2] && !isCard(s)) continue;
      hits.push({ type: 'id', start, end: start + s.length, text: s, cued: !!rule.cue || undefined });
    }
  }
}

/** What follows "Passwort:" is a secret only if it looks like one: a digit, a symbol or a capital inside.
 * "siehe Keepass", "folgt separat", "wird nachgereicht" are words. Trailing punctuation is the sentence's. */
function secretValue(raw: string): string | undefined {
  const v = raw.replace(/[.,;:)]+$/, '');
  if (v.length < 4 || /^\[\w+\]/.test(v)) return undefined; // [secret]: already masked
  return /\d/.test(v) || /[^\p{L}\p{N}-]/u.test(v) || (/.\p{Lu}/u.test(v) && /\p{Ll}/u.test(v)) ? v : undefined;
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
  // a date inside, or starting just before: "03-05-2026 03" in a file name, "LK_16-06-2026_02", "2026-05-03 14" in a log
  if (!/^\+/.test(s) && /(?:^|\D)(?:\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}|(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2})(?:\D|$)/.test(before.slice(-6) + s)) return false;
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) return false; // amount like 1.187.400
  const international = /^(\+|00[1-9])/.test(s);
  const national = /^\(?0[1-9]/.test(s);
  if (!international && !national) return false;
  if (PHONE_CUE.test(before)) return true;
  // 0815 4711 0815: blocks of four digits are a code, unless a cue says phone
  if (/^0\d{3}(?: \d{4}){2,}$/.test(s)) return false;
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

/** Issuer prefixes and lengths: Visa, Mastercard, Amex, Discover, JCB, Diners Club, Maestro. */
const CARD = /^(?:4\d{15}(?:\d{3})?|(?:5[1-5]\d\d|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)\d{12}|3[47]\d{13}|(?:6011|64[4-9]\d|65\d\d)\d{12,15}|35(?:2[89]|[3-8]\d)\d{12,15}|3(?:0[0-5]|[68]\d)\d{11,16}|(?:5[06-8]|6\d)\d{14,17})$/;

/** A payment card number: an issuer's prefix and length, and the Luhn check digit. */
function isCard(raw: string): boolean {
  const d = raw.replace(/\D/g, '');
  if (!CARD.test(d)) return false;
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

/** The labels before the public suffix: helix.de → [helix], mail.helix-logistik.co.uk → [mail, helix-logistik]. */
export function domainLabels(domain: string): string[] {
  const labels = domain.split('.');
  return labels.slice(0, labels.length > 2 && /^(?:co|com|org|net|gv|ac)$/.test(labels.at(-2)!) ? -2 : -1);
}

export function splitEmail(email: string): { local: string; domain: string } {
  const at = email.lastIndexOf('@');
  return { local: email.slice(0, at), domain: email.slice(at + 1).toLowerCase() };
}

/** Domains reserved for examples (RFC 2606): nobody's company; .example is what the masker writes. */
export const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;
