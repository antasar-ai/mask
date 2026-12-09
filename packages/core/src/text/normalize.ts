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

/** Lowercase that keeps the string length, so offsets stay valid (İ and a few others stay as they are). */
export function lowerKeepLength(s: string): string {
  const low = s.toLowerCase();
  if (low.length === s.length) return low;
  let out = '';
  for (const ch of s) {
    const l = ch.toLowerCase();
    out += l.length === ch.length ? l : ch;
  }
  return out;
}

/** Key for grouping: lowercase, umlauts folded, diacritics removed. */
export function nameKey(s: string): string {
  return stripDiacritics(foldUmlauts(s.trim())).toLowerCase().replace(/\s+/g, ' ');
}

const WORD = /[\p{L}\p{N}]/u;
export function isWordChar(c: string | undefined): boolean {
  return c !== undefined && WORD.test(c);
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
