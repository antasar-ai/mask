// Spelling variants of names: Müller, Mueller, Muller, MÜLLER.

const FOLD: Record<string, string> = {
  ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ẞ: 'SS',
};

/** German transliteration: Müller → Mueller, Weiß → Weiss. */
export function foldUmlauts(s: string): string {
  return s.replace(/[äöüßÄÖÜẞ]/g, (c) => FOLD[c] ?? c);
}

// Letters that Unicode does not decompose into a base letter plus a mark.
const LATIN: Record<string, string> = {
  ß: 'ss', ı: 'i', đ: 'd', Đ: 'D', ł: 'l', Ł: 'L', ø: 'o', Ø: 'O', æ: 'ae', Æ: 'Ae', œ: 'oe', Œ: 'Oe', þ: 'th', Þ: 'Th', ð: 'd', Ð: 'D',
};

/** Removes diacritics: Müller → Muller, Yılmaz → Yilmaz, Đorđević → Dordevic, Øystein → Oystein. */
export function stripDiacritics(s: string): string {
  return s
    .replace(/[ßıđĐłŁøØæÆœŒþÞðÐ]/g, (c) => LATIN[c] ?? c)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
}

/**
 * The spelling of systems that drop what is not ASCII: Øystein → ystein, Çakır → Cakr, Łukasik → ukasik.
 * German umlauts and ß are transliterated first, as German systems do.
 */
export function dropSpecial(s: string): string {
  return foldUmlauts(s).normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^\x00-\x7F]/g, '');
}

/** All spellings a name may appear in, including itself. */
export function spellings(s: string): string[] {
  // Kılınç in capitals is KILINÇ, which lowercases to "kilinç": the dotless i alone is folded too
  const out = new Set([s, foldUmlauts(s), stripDiacritics(s), s.replace(/ı/g, 'i')]);
  const dropped = dropSpecial(s);
  if (dropped.length >= 4 && /\p{L}/u.test(dropped)) out.add(dropped);
  return [...out];
}

/**
 * A copy that does not share memory with the string it was cut from. V8 keeps the whole parent alive
 * behind a slice, and a regex match is a slice of its cell, the cell of its file: a word kept for the
 * whole job would otherwise keep its file in memory.
 */
export function own(s: string): string {
  return (' ' + s).slice(1);
}

/** Keys already made: the scan asks for the same few thousand words millions of times. */
const KEYS = new Map<string, string>();

/** Key for grouping: lowercase, umlauts folded, diacritics removed. */
export function nameKey(s: string): string {
  let k = KEYS.get(s);
  if (k !== undefined) return k;
  // plain ASCII has no umlaut and nothing to decompose: the folding below would change nothing
  k = /[^\x00-\x7F]/.test(s) ? stripDiacritics(foldUmlauts(s.trim())).toLowerCase().replace(/\s+/g, ' ') : s.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s.length <= 64) {
    if (KEYS.size >= 100_000) KEYS.clear();
    // copies, key and value: toLowerCase and replace give back the word itself when nothing changes
    k = own(k);
    KEYS.set(own(s), k);
  }
  return k;
}

export function isCapitalized(s: string): boolean {
  const c = s[0];
  return c !== undefined && c !== c.toLowerCase() && c === c.toUpperCase();
}

export function isAllCaps(s: string): boolean {
  return /\p{L}/u.test(s) && s === s.toUpperCase() && s !== s.toLowerCase();
}

/** Applies the case shape of `like` to `s`: ALL CAPS, lowercase, or as is. */
export function matchCase(s: string, like: string): string {
  if (like.length > 1 && isAllCaps(like)) return s.toUpperCase();
  if (like === like.toLowerCase() && like !== like.toUpperCase()) return s.toLowerCase();
  return s;
}
