// A stand-in for the model in the benchmark: it marks exactly the people, companies and postal addresses planted in a
// generated corpus, as a perfect model would. What leaks then is the masker's part.

import type { NerModel } from '@antasar/mask-core';
import type { GroundTruth } from './truth.ts';

/** People as the model marks them (not initials or logins: fixed shapes and stand-ins cover those). */
const MARKED_FORMS = new Set(['full', 'title', 'first', 'last', 'salutation', 'genitive', 'lower', 'upper', 'translit', 'last-first', 'mention']);

/** An email address: the model marks it as one, never the names inside it. */
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

/**
 * --oracle: marks the planted people, companies and addresses as written in the corpus, as whole words: in "@Poppy:"
 * and "1on1-Langer-Ulfert" and "Statusbericht_KW14_Klinke" too, never inside an email address or a login (m.mueller).
 * Streets are the model's to find (no rule looks for them), so the addresses are marked as the model marks them.
 */
export function oracle(truth: GroundTruth): NerModel {
  const people = new Set<string>();
  const orgs = new Set<string>();
  const addresses = new Set<string>();
  for (const f of truth.files) {
    for (const p of f.planted) {
      if (p.type === 'person' && MARKED_FORMS.has(p.form ?? 'full')) people.add(p.value.replace(/^@/, ''));
      else if (p.type === 'org') orgs.add(p.value);
      else if (p.type === 'address') addresses.add(p.value);
    }
  }
  for (const o of truth.orgs) orgs.add(o.name);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = (xs: Set<string>) => new RegExp(`(?<![\\p{L}\\p{N}.])(?<![\\p{L}\\p{N}._-]@)(?:${[...xs].sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\p{L}\\p{N}]|[@.][\\p{L}\\p{N}])`, 'gu');
  const find: [RegExp, 'person' | 'org' | 'address'][] = [[re(people), 'person'], [re(orgs), 'org'], ...(addresses.size ? [[re(addresses), 'address'] as [RegExp, 'address']] : [])];
  return {
    id: 'oracle',
    async detect(texts) {
      return texts.map((t) => {
        const emails = [...t.matchAll(EMAIL_RE)].map((m) => [m.index, m.index + m[0].length] as const);
        const spans = find
          .flatMap(([r, label]) => [...t.matchAll(r)].map((m) => ({ start: m.index, end: m.index + m[0].length, label, score: 0.95 })))
          .filter((s) => !emails.some(([a, b]) => s.start < b && a < s.end));
        // a company name holds a person's name at most by chance: the longer span wins
        spans.sort((a, b) => a.start - b.start || b.end - a.end);
        return spans.filter((s, i) => !spans.slice(0, i).some((o) => o.start <= s.start && s.end <= o.end));
      });
    },
  };
}
