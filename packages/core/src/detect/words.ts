// Word lists that more than one detector reads, and the builder that turns a list into a regex alternation.

export interface WordOptions {
  /** What a space in a word stands for; default one or more spaces. */
  sep?: string;
  /** What a dot in a word stands for; default a dot. */
  dot?: string;
  /** ä, ö, ü and ß also match ae, oe, ue and ss. */
  fold?: boolean;
}

const FOLD: Record<string, string> = { ä: '(?:ä|ae)', ö: '(?:ö|oe)', ü: '(?:ü|ue)', ß: '(?:ß|ss)' };

/**
 * The words as one non-capturing alternation, longest first, so that "best regards" is tried before "best".
 * Words hold letters, spaces, dots, colons and hyphens; a leading ^ or trailing $ anchors that word only.
 */
export function anyOf(words: readonly string[], o: WordOptions = {}): string {
  const sep = o.sep ?? String.raw`\s+`;
  const dot = o.dot ?? String.raw`\.`;
  const one = (w: string) =>
    w
      .replace(/\./g, dot)
      .replace(/ /g, sep)
      .replace(/[äöüß]/g, (c) => (o.fold ? FOLD[c]! : c));
  return `(?:${[...new Set(words)].sort((a, b) => b.length - a.length).map(one).join('|')})`;
}

// ---- IDs and phone numbers: a cue word before the value in text, or the whole column header --------------
// A space stands for a separator, a dot is optional.

/** Staff, social security and tax numbers, in text and as a header. */
const ID_WORDS = ['personal nummer', 'personal nr.', 'pers. nr.', 'mitarbeiter nummer', 'mitarbeiter nr.', 'mitarbeiter id', 'employee id', 'employee no.', 'employee number', 'staff id', 'staff no.', 'staff number', 'personnel id', 'personnel no.', 'personnel number', 'sozialversicherungs nummer', 'sozialversicherungs nr.', 'sv nr.', 'steuer id'];
/** Before a number in text: also customer, contract and identity document numbers. */
export const ID_TEXT_WORDS = [...ID_WORDS, 'steuer id nr.', 'steuernummer', 'idnr', 'identifikationsnummer', 'rentenversicherungsnummer', 'kunden nummer', 'kunden nr.', 'customer id', 'customer no.', 'customer number', 'ausweis nummer', 'ausweis nr.', 'pass nummer', 'pass nr.', 'pass no.', 'passport nummer', 'passport nr.', 'passport no.', 'führerschein nummer', 'führerschein nr.', 'krankenversicherten nummer', 'krankenversicherten nr.', 'vertragsnummer'];
/** A few words back in text, before a code-like value: the start of a cue word is enough. */
export const ID_NEAR_WORDS = [...ID_TEXT_WORDS, 'sozialversicherungs', 'ausweis', 'passport', 'reisepass', 'führerschein', 'krankenversicherten', 'versicherungsnummer'];
/** As a column header: also logins and user IDs. */
export const ID_HEADER_WORDS = [...ID_WORDS, 'personal no.', 'user id', 'benutzer id', 'login', 'login name', 'kennung', 'benutzerkennung', 'sv nummer', 'rentenversicherungs nummer', 'rentenversicherungs nr.', 'steuer identifikations nummer', 'tax id'];

const PHONE_WORDS = ['tel.', 'telefon', 'mobil', 'mobile', 'handy', 'phone', 'fax', 'durchwahl'];
/** Right before a number in text, also as a signature's one-letter label: "T: ", "M ". */
export const PHONE_TEXT_WORDS = [...PHONE_WORDS, 'fon', 'cell', 'rufnummer', 'whatsapp', 't', 'm', 'f'];
export const PHONE_HEADER_WORDS = [...PHONE_WORDS, 'telefonnummer', 'tel. nr.', 'mobilnummer', 'mobiltelefon', 'handynummer', 'phone number', 'mobile phone', 'faxnummer'];

// ---- streets ---------------------------------------------------------------------------------------------

/** The last word of a street: Hauptstraße, Konrad-Adenauer-Straße, Alte Landstraße, Limmatquai, Rossauer Lände. */
export const STREET_WORDS = ['straße', 'strasse', 'str.', 'weg', 'allee', 'platz', 'gasse', 'ring', 'damm', 'ufer', 'chaussee', 'steig', 'pfad', 'markt', 'graben', 'wall', 'stieg', 'promenade', 'landstraße', 'landstrasse', 'quai', 'kai', 'gürtel', 'lände', 'zeile', 'steg', 'halde'];
/** Street words only as a word of their own (Brandenburger Tor 1): glued, they end Monitor and Bahnhof. */
export const STREET_ALONE = ['tor', 'hof', 'brücke'];
/** A preposition and a noun: Am Graben 16, In der Au 3a. */
export const STREET_PREPOSITIONS = ['Am', 'An der', 'An den', 'Auf der', 'Auf dem', 'Im', 'In der', 'In den', 'Unter den', 'Zum', 'Zur', 'Hinter der', 'Hinter dem', 'Vor dem', 'Bei der'];

export const capitalise = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

// ---- titles, greetings and closings ----------------------------------------------------------------------

export const MALE_TITLES = ['Herr', 'Herrn', 'Hr.', 'Mr', 'Mr.'];
export const FEMALE_TITLES = ['Frau', 'Fr.', 'Mrs', 'Mrs.', 'Ms', 'Ms.', 'Miss'];
/** Before a name: Herrn Weber, Dr. Anna Berg. */
export const TITLES = [...MALE_TITLES, ...FEMALE_TITLES, 'Dr.', 'Prof.'];
/** Before a name: Hallo Anna, Liebe Frau Berg, Thank you Jonas. */
export const GREETINGS = ['Hallo', 'Hi', 'Hey', 'Moin', 'Servus', 'Grüezi', 'Gruezi', 'Liebe', 'Lieber', 'Liebes', 'Dear', 'Hello', 'Guten Morgen', 'Guten Tag', 'Guten Abend', 'Danke', 'Thanks', 'Thank you'];
const GRUESSE = ['grüße', 'grüsse', 'gruesse'];
/** The noun of a closing; a word before it starts a phrase, not a name: "Best regards", "Koch Grüße". */
export const REGARDS = [...GRUESSE, 'regards'];
/** Before Grüße: Viele Grüße, Mit freundlichen Grüßen. */
const GRUESSE_BEFORE = ['viele', 'beste', 'liebe', 'freundliche', 'herzliche', 'schöne', 'sonnige', 'mit freundlichen', 'mit besten', 'freundlichen'];
/** A closing line, before the name that signs it. */
export const CLOSINGS = [...REGARDS, 'gruß', 'gruss', 'vg', 'lg', 'bg', 'mfg', 'best regards', 'kind regards', 'warm regards', 'best', 'cheers', 'thanks', 'danke', 'thx', 'ciao', 'bis bald'];
export const CLOSING = String.raw`(?:${anyOf(GRUESSE_BEFORE)}\s+${anyOf(GRUESSE)}n?|${anyOf(CLOSINGS)})`;
