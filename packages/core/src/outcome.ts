// What became of a file, for the app's pages too: no import that pulls in the masker.

import type { FileResult } from './job.ts';

/** Issue code of a file saved although a check flagged it (MaskJob.saveFlagged): its message says what the check found. */
export const SAVED_FLAGGED = 'saved-flagged';

/**
 * Whether the save step masks this file: every file the scan read, and one the scan flagged (a part it cannot mask,
 * such as a winmail.dat): masked, it fails the check again and is held, so the user can still save it.
 */
export const toWrite = (r: FileResult | undefined) => r?.status !== 'skipped' || r.reason === 'unsafe';

/** Issue code of a file copied into the copy as it is, not masked (MaskJob.copyUnchanged). */
export const COPIED = 'copied-unchanged';

/**
 * Why a file can't be masked though it can go into the copy as it is, when the user wants the folder complete:
 * pictures, media and formats the app can't read. Never a damaged, flagged, too large or system file, nor a recovery key.
 */
const COPYABLE: ReadonlySet<string> = new Set(['image', 'video', 'unsupported', 'encrypted', 'macros', 'scanned', 'zip-password']);

/** Whether a file left out by the scan goes into the copy unchanged when the user chose to copy such files. */
export const toCopy = (r: FileResult | undefined) => r?.status === 'skipped' && COPYABLE.has(r.reason ?? '');
