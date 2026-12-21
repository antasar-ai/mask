import { describe, expect, it } from 'vitest';
import { expired, KEEP_DAYS } from './keystore.ts';

describe('a recovery key kept in the browser', () => {
  const day = 864e5;
  const now = Date.UTC(2026, 11, 21);
  it('stays for the days the done page states', () => expect(expired({ saved: now - (KEEP_DAYS - 1) * day }, now)).toBe(false));
  it('is past its time after them', () => expect(expired({ saved: now - (KEEP_DAYS + 1) * day }, now)).toBe(true));
});
