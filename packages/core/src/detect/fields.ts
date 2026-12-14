// Column headers and JSON keys that make a whole value a fixed-shape placeholder: a staff number, a phone number,
// a birth date, an IBAN, a Jira or Azure DevOps user ID, replaced also when it is a bare number (Excel drops the
// leading zero of a phone number) or a short code. Whether a value is a person or a company, the model decides: it
// reads the value with its header ("Verantwortlich: Anna Schmidt").

import { UUID } from './patterns.ts';
import { anyOf, ID_HEADER_WORDS, PHONE_HEADER_WORDS } from './words.ts';

export type CueType = 'id' | 'phone' | 'date' | 'iban';
// Headers are lowercased with punctuation turned into spaces (normalize): a space in a word is optional,
// a dot too, and umlauts match their two-letter spelling.
const HEADER = { sep: ' ?', dot: String.raw`\.?`, fold: true };
const whole = (words: readonly string[]) => new RegExp(`^${anyOf(words, HEADER)}$`);

const CUES: [RegExp, CueType][] = [
  [whole(ID_HEADER_WORDS), 'id'],
  [whole(PHONE_HEADER_WORDS), 'phone'],
  [whole(['geburtsdatum', 'geburtstag', 'geb. datum', 'date of birth', 'birth date', 'birthday', 'dob']), 'date'],
  [whole(['iban', 'konto', 'kontonummer']), 'iban'],
];

// Keys above a user object in Jira and Azure DevOps exports: fields.assignee.displayName, System.AssignedTo.uniqueName
const USER_KEYS = ['assignee', 'reporter', 'creator', 'author', 'owner', 'user', 'lead', 'watcher', 'participant', 'member', 'requester', 'approver', 'reviewer', 'sender', 'recipient', 'assignedto', 'createdby', 'changedby', 'modifiedby', 'closedby', 'resolvedby', 'activatedby'];
// the key right above an ID that is a user's
const USER_PARENT = new RegExp(`^${anyOf([...USER_KEYS, 'users', 'watchers', 'participants', 'members', 'approvers', 'reviewers', 'updateauthor', 'projectlead', 'actor', 'mention', 'mentions', 'voter', 'voters', 'identity', 'authorizedas', 'revisedby', 'requestedfor', 'requestedby', 'lastchangedby'])}$`, 'i');
const USER_UUID = new RegExp(`^${UUID}$`, 'i');

const normalize = (field: string) =>
  field
    .toLowerCase()
    .replace(/[_\-:*()[\]#/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const first = <T>(rules: [RegExp, T][], header: string) => rules.find(([re]) => re.test(header))?.[1];

/**
 * The cue a column header or JSON key gives its value. A header is read as written ("Pers.-Nr."), a JSON path also
 * by its last key ("employees[].phone").
 */
export function readField(field: string | undefined): { cue?: CueType } {
  if (!field) return {};
  const header = normalize(field);
  if (!/[.[]/.test(field)) return { cue: first(CUES, header) };
  const keys = field.replace(/\[\]/g, '').split('.').filter(Boolean);
  const last = keys[keys.length - 1];
  return { cue: first(CUES, header) ?? first(CUES, last === undefined ? '' : normalize(last)) };
}

/** A Jira or Azure DevOps user identifier by its JSON key: accountId, descriptor, a user's key or name. */
export function trackerIdField(field: string | undefined, value: string): boolean {
  if (!field || (!field.includes('.') && !/^(?:accountId|descriptor|uniqueName)$/i.test(field))) return false;
  const v = value.trim();
  if (!v || /\s/.test(v) || v.includes('@') || /^\[\w+\]$/.test(v)) return false;
  const keys = field.replace(/\[\]/g, '').split('.').filter(Boolean);
  const key = keys[keys.length - 1] ?? '';
  // "System.AssignedTo" is one ADO field name split by the path: take the last part
  const parent = keys[keys.length - 2] ?? '';
  if (/^(?:accountId|descriptor|uniqueName|userKey)$/i.test(key)) return true;
  if (!USER_PARENT.test(parent)) return false;
  if (/^(?:key|name)$/i.test(key)) return true;
  return /^id$/i.test(key) && USER_UUID.test(v);
}

/** The value has the shape the cue promises; a placeholder or a note ("intern", "–") stays. */
export function cueValue(type: CueType, value: string): boolean {
  const v = value.trim();
  if (!v || /^\[\w+\]$/.test(v)) return false;
  if (type === 'id') return /[\p{L}\p{N}]/u.test(v) && v.length <= 60;
  const digits = v.replace(/\D/g, '').length;
  if (type === 'phone') return digits >= 5 && v.length <= 40;
  if (type === 'date') return digits >= 4 && v.length <= 30;
  return digits >= 5 && v.length <= 40;
}
