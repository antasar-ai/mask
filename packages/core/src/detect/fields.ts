// Column headers, JSON keys and document properties that say what a value is. Some name a person or a company
// ("Verantwortlich", "fields.assignee.displayName", "Kunde"); others a staff number, a phone number, a birth date,
// an IBAN or a Jira or Azure DevOps user ID, whose whole value is replaced by a placeholder, also when it is a
// bare number (Excel drops the leading zero of a phone number) or a short code.

import { UUID } from './patterns.ts';
import { anyOf, ID_HEADER_WORDS, PHONE_HEADER_WORDS } from './words.ts';

export type CueType = 'id' | 'phone' | 'date' | 'iban';
export type FieldClass = 'person' | 'first' | 'last' | 'org' | 'address' | 'initials';

// Headers are lowercased with punctuation turned into spaces (normalize): a space in a word is optional,
// a dot too, and umlauts match their two-letter spelling.
const HEADER = { sep: ' ?', dot: String.raw`\.?`, fold: true };
const whole = (words: readonly string[]) => new RegExp(`^${anyOf(words, HEADER)}$`);
const within = (words: readonly string[]) => new RegExp(anyOf(words, HEADER));

const CUES: [RegExp, CueType][] = [
  [whole(ID_HEADER_WORDS), 'id'],
  [whole(PHONE_HEADER_WORDS), 'phone'],
  [whole(['geburtsdatum', 'geburtstag', 'geb. datum', 'date of birth', 'birth date', 'birthday', 'dob']), 'date'],
  [whole(['iban', 'konto', 'kontonummer']), 'iban'],
];

const FIRST = ['vorname', 'first name', 'given name'];
const LAST = ['nachname', 'last name', 'family name', 'surname'];
const CLASSES: [RegExp, FieldClass][] = [
  [whole(['kürzel', 'kurzzeichen', 'handzeichen', 'initial', 'initials', 'initialen', 'namenskürzel']), 'initials'],
  [whole(FIRST), 'first'],
  [whole(LAST), 'last'],
  [within(['kunde', 'customer', 'client', 'lieferant', 'supplier', 'vendor', 'firma', 'company', 'unternehmen', 'organisation', 'organization', 'auftraggeber', 'auftragnehmer', 'dienstleister', 'hersteller', 'manufacturer', 'partnerfirma', 'account name']), 'org'],
  [within(['straße', 'street', 'adresse', 'address', 'anschrift']), 'address'],
  [
    within([
      'assignee', 'reporter', 'creator', 'owner', 'author', 'autor', 'verantwortlich', 'bearbeiter', 'zuständig', 'ansprechpartner', 'ansprechperson',
      'kontakt', 'contact', 'mitarbeiter', 'employee', 'projektleit', 'project manager', 'projektmanager', 'teamleit', 'sponsor', 'teilnehmer',
      'attendee', 'participant', 'assigned to', 'zugewiesen', 'erstellt von', 'created by', 'geändert von', 'modified by', 'changed by',
      'updated by', 'requester', 'antragsteller', 'approver', 'genehmig', 'freigabe durch', 'ressource', 'resource', 'team member',
      'display name', 'full name', 'stakeholder', 'manager', 'product owner', 'scrum master', 'watcher', 'beobachter', 'empfänger',
      'absender', 'sender', 'recipient', 'unterzeichner', 'signatory', 'user name', 'benutzer', '^name$', '^person', '^lead', 'lead$', '^pm$',
      '^po$', '^user$', '^von$', '^an$', '^from$', '^to$', '^cc$', '^bcc$', '^who$', '^wer$',
    ]),
    'person',
  ],
];

// Keys above a user object in Jira and Azure DevOps exports: fields.assignee.displayName, System.AssignedTo.uniqueName
const USER_KEYS = ['assignee', 'reporter', 'creator', 'author', 'owner', 'user', 'lead', 'watcher', 'participant', 'member', 'requester', 'approver', 'reviewer', 'sender', 'recipient', 'assignedto', 'createdby', 'changedby', 'modifiedby', 'closedby', 'resolvedby', 'activatedby'];
// a key that contains one holds a person's name: comments[].author.name
const PERSON_PATH = new RegExp(anyOf([...USER_KEYS, 'people', 'person', 'contact', 'manager', 'attendee', 'organizer', 'editor', '^from$', '^to$', '^cc$', '^bcc$']), 'i');
// the key right above an ID that is a user's
const USER_PARENT = new RegExp(`^${anyOf([...USER_KEYS, 'users', 'watchers', 'participants', 'members', 'approvers', 'reviewers', 'updateauthor', 'projectlead', 'actor', 'mention', 'mentions', 'voter', 'voters', 'identity', 'authorizedas', 'revisedby', 'requestedfor', 'requestedby', 'lastchangedby'])}$`, 'i');
// a name key: the person's only below a person key (status.name, components[].name are names of things)
const NAME_KEY = /^(?:displayname|name|fullname|full_name|title)$/i;
const USER_UUID = new RegExp(`^${UUID}$`, 'i');

/** Document properties that hold a person or a company. */
export const PERSON_META = new RegExp(`^${anyOf(['dc:creator', 'cp:lastmodifiedby', 'creator', 'lastmodifiedby', 'last author', 'author', 'manager', 'meta:initial-creator', 'dc:contributor', 'from', 'sender'], { sep: ' ?' })}$`, 'i');
export const ORG_META = new RegExp(`^${anyOf(['company', 'organization', 'organisation', 'firma'])}$`, 'i');

const normalize = (field: string) =>
  field
    .toLowerCase()
    .replace(/[_\-:*()[\]#/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const first = <T>(rules: [RegExp, T][], header: string) => rules.find(([re]) => re.test(header))?.[1];

/**
 * What a column header or JSON key says about its value: the class of name it holds, and the cue that makes the
 * whole value a placeholder. A header is read as written ("Pers.-Nr."), a JSON path also by its last key
 * ("employees[].phone", "fields.assignee.displayName").
 */
export function readField(field: string | undefined): { cls?: FieldClass; cue?: CueType } {
  if (!field) return {};
  const header = normalize(field);
  if (!/[.[]/.test(field)) return { cls: first(CLASSES, header), cue: first(CUES, header) };
  const keys = field.replace(/\[\]/g, '').split('.').filter(Boolean);
  const last = keys[keys.length - 1];
  const key = last === undefined ? '' : normalize(last);
  const cue = first(CUES, header) ?? first(CUES, key);
  const cls = first(CLASSES, key);
  if (cls !== 'first' && cls !== 'last' && last !== undefined && NAME_KEY.test(last)) return { cue, cls: PERSON_PATH.test(keys[keys.length - 2] ?? '') ? 'person' : undefined };
  return { cue, cls };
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
