// Ground truth written next to every generated corpus. The leak checker reads it; nothing in core may.

export type PlantedType = 'person' | 'email' | 'phone' | 'org' | 'address' | 'iban' | 'id' | 'custom';

export type PlantedWhere =
  | 'structured' // table cell, CSV/JSON field, attendee list, signature block
  | 'free' // running text
  | 'header' // mail headers (From, To, Cc)
  | 'metadata' // document properties, sheet names, PDF Info dict
  | 'comment' // comment or note text
  | 'author' // comment, tracked-change or annotation author
  | 'filename' // file, folder or attachment name
  | 'hidden-part'; // Word header/footer, speaker notes, custom properties, deleted text

/**
 * How a person was written. Lets the report show recall for hard spellings.
 * full "Max Müller", title "Dr. Claudia Brenner", first "Max", last "Müller", salutation "Frau Brenner",
 * genitive "Müllers", lower "max müller", upper "MÜLLER", translit "Mueller", initials "MM",
 * last-first "Müller, Max", mention "@Max", username "mmueller".
 */
export type PersonForm =
  | 'full'
  | 'title'
  | 'first'
  | 'last'
  | 'salutation'
  | 'genitive'
  | 'lower'
  | 'upper'
  | 'translit'
  | 'initials'
  | 'last-first'
  | 'mention'
  | 'username';

export interface TruthPerson {
  id: string;
  first: string;
  last: string;
  title?: string;
  gender: 'm' | 'f' | 'u';
  email: string;
  phone: string;
  /** National digits of the phone, e.g. "08912345678". */
  phoneDigits: string;
  username: string;
  org: string;
}

export interface TruthOrg {
  id: string;
  name: string;
  distinctive: string[];
  domain: string;
}

export interface TruthAddress {
  id: string;
  street: string;
  number: string;
  plz: string;
  city: string;
}

export interface Planted {
  /** Entity id (person, org or address id), or the value itself for IBANs, ids and custom words. */
  entity: string;
  type: PlantedType;
  /** The exact string written into the file. */
  value: string;
  where: PlantedWhere;
  /** Person spelling, see PersonForm. */
  form?: PersonForm;
}

export interface TruthFile {
  /** Path relative to the corpus root, with "/" separators. */
  path: string;
  format: string;
  lang: 'de' | 'en';
  planted: Planted[];
  /** Strings that must survive masking: cities, vendor names, ordinary nouns, dates, ticket keys. */
  keep: string[];
}

export interface GroundTruth {
  version: 1;
  seed: number;
  scale: number;
  generatedBy: string;
  people: TruthPerson[];
  orgs: TruthOrg[];
  addresses: TruthAddress[];
  ibans: string[];
  codenames: string[];
  files: TruthFile[];
  notes: string[];
}
