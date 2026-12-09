// Column headers and JSON keys that say what a value is: a staff number, a phone number, a birth
// date, a Jira or Azure DevOps user ID. The whole value is replaced by a placeholder, also when it
// is a bare number (Excel drops the leading zero of a phone number) or a short code.

export type CueType = 'id' | 'phone' | 'date' | 'iban';

const CUES: [RegExp, CueType][] = [
  [/^(?:personal ?(?:nummer|nr\.?|no\.?)|personalnr\.?|pers\.? ?nr\.?|mitarbeiter ?(?:nummer|nr\.?|id)|staff ?(?:id|no\.?|number)|employee ?(?:id|no\.?|number)|personnel ?(?:id|no\.?|number)|user ?id|benutzer ?id|login(?: ?name)?|kennung|benutzerkennung|sozialversicherungs ?(?:nummer|nr\.?)|sv ?(?:nummer|nr\.?)|rentenversicherungs ?(?:nummer|nr\.?)|steuer ?id|steuer ?identifikations ?nummer|tax ?id)$/, 'id'],
  [/^(?:telefon|telefonnummer|tel\.?|tel\.? ?nr\.?|mobil|mobilnummer|mobiltelefon|handy|handynummer|phone|phone ?number|mobile|mobile ?phone|durchwahl|fax|faxnummer)$/, 'phone'],
  [/^(?:geburtsdatum|geburtstag|geb\.? ?datum|date ?of ?birth|birth ?date|birthday|dob)$/, 'date'],
  [/^(?:iban|konto|kontonummer)$/, 'iban'],
];

function normalize(field: string): string {
  return field
    .toLowerCase()
    .replace(/[_\-:*()[\]#/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function lastKey(field: string): string {
  const keys = field.replace(/\[\]/g, '').split('.').filter(Boolean);
  return keys[keys.length - 1] ?? field;
}

/** The kind of value under a column header or JSON key, when the header says so. */
export function fieldCue(field: string | undefined): CueType | undefined {
  if (!field) return undefined;
  // a column header as written ("Pers.-Nr."), else the last key of a JSON path ("employees[].phone")
  for (const f of new Set([normalize(field), normalize(lastKey(field))])) for (const [re, type] of CUES) if (re.test(f)) return type;
  return undefined;
}

// Immediate parent keys of a user object in Jira and Azure DevOps exports.
const USER_PARENT = /^(?:assignee|reporter|creator|author|updateauthor|user|users|lead|projectlead|watchers?|participants?|members?|approvers?|requester|owner|actor|sender|recipient|mentions?|voters?|assignedto|createdby|changedby|closedby|resolvedby|activatedby|authorizedas|revisedby|modifiedby|reviewers?|identity|requestedfor|requestedby|lastchangedby)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  return /^id$/i.test(key) && UUID.test(v);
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
