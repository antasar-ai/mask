// What became of a file, for the app's pages too: no import that pulls in the masker.

import type { FileResult } from './job.ts';

/** Issue code of a file saved although a check flagged it (MaskJob.saveFlagged): its message says what the check found. */
export const SAVED_FLAGGED = 'saved-flagged';

/**
 * Whether the save step masks this file: every file the scan read, and one the scan flagged (a part it cannot mask,
 * such as a winmail.dat): masked, it fails the check again and is held, so the user can still save it.
 */
export const toWrite = (r: FileResult | undefined) => r?.status !== 'skipped' || r.reason === 'unsafe';
