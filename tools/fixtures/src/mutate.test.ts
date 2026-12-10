// The quick mutation subset (node tools/fixtures/src/mutate.ts --quick runs the same). Known defects are listed
// below: the test fails only on a failure group none of them explains, and prints the ones that no longer occur,
// so a fix shows up as a line to delete here.

import { expect, it } from 'vitest';
import { defaultOptionSets, failureKeys, formatResult, loadEnv, runAll } from './mutate.ts';

/** `${operator} ${invariant} ${signature}` of a known defect. */
const KNOWN: [RegExp, string][] = [
  [/^\S+ (restore|answer) spelling, case or brackets/, 'cosmetic: umlaut spelling, case, genitive s, marks across a line break'],
];

it('quick mutation subset: no failure beyond the known defects', { timeout: 120_000 }, async () => {
  const result = await runAll(loadEnv(), { quick: true, modes: ['basic', 'silent', 'oracle'], optionSets: defaultOptionSets(), shrink: false });
  const keys = failureKeys(result);
  const unexpected = keys.filter((k) => !KNOWN.some(([re]) => re.test(k)));
  const stale = KNOWN.filter(([re]) => !keys.some((k) => re.test(k))).map(([, why]) => why);
  if (stale.length) console.log(`known defects that no longer occur (delete them from KNOWN):\n  ${stale.join('\n  ')}`);
  if (unexpected.length) console.log(formatResult(result));
  expect(unexpected).toEqual([]);
});
