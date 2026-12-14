// The screen flow as one state machine: every step the page can show and every way in and out of it.
//
//   home ─files / set up first─▶ setup ─scan─▶ scan ─scanned─▶ review ─write─▶ saving ─written─▶ done
//     ◀──────────back───────────┘ ◀─cancel/back─┘ ◀────back─────┘ ◀─cancel, back (after error)─┘
//   cancel in scan stops the worker, so the scan is gone; cancel in saving stops between two files and keeps the scan.
//   home, setup, review, done ─restore / paste─▶ restore / paste ─back─▶ where it came from
//   home, setup ─how─▶ how (How it works) ─back─▶ where it came from
//   fail: the step stays and shows the error; retry, back or dismiss lead out. crash: the worker is gone, steps that
//   need its scan go to set up. reset (Start over): every step ─▶ home; undo returns to the step before it.

export type Step = 'home' | 'setup' | 'scan' | 'review' | 'saving' | 'done' | 'restore' | 'paste' | 'how';

export type FlowEvent =
  | { type: 'files' }
  /** Set up first, files later. */
  | { type: 'configure' }
  | { type: 'scan' }
  | { type: 'scanned' }
  | { type: 'write' }
  | { type: 'written' }
  | { type: 'restore' }
  | { type: 'paste' }
  /** How it works: what happens to a project, linked from home and the set up. */
  | { type: 'how' }
  | { type: 'back' }
  | { type: 'cancel' }
  | { type: 'retry' }
  | { type: 'fail'; message: string }
  | { type: 'dismiss' }
  | { type: 'crash'; message: string }
  | { type: 'reset' }
  /** Start over taken back: the flow returns to where it was. */
  | { type: 'undo'; to: Flow };

/** Steps Put names back and Paste text can be opened from, and return to. */
export type Origin = 'home' | 'setup' | 'review' | 'done';

export interface Flow {
  step: Step;
  /** What went wrong in this step; the step shows it with a way out. */
  error?: string;
  /** Where Put names back or Paste text was opened from, so Back returns there. */
  from?: Origin;
}

type Target = Step | ((f: Flow) => Step);
const aside = { restore: 'restore', paste: 'paste' } as const;

/** Allowed moves between steps. An event a step does not list changes nothing. */
export const TRANSITIONS: Record<Step, Partial<Record<FlowEvent['type'], Target>>> = {
  home: { files: 'setup', configure: 'setup', how: 'how', ...aside },
  setup: { files: 'setup', scan: 'scan', back: 'home', how: 'how', ...aside },
  // the worker is busy: cancel stops it; only after an error do retry and back apply
  scan: { scanned: 'review', cancel: 'setup', retry: 'scan', back: (f) => (f.error ? 'setup' : 'scan') },
  review: { write: 'saving', back: 'setup', ...aside },
  saving: { written: 'done', cancel: 'review', retry: 'saving', back: (f) => (f.error ? 'review' : 'saving') },
  done: aside,
  restore: { back: (f) => f.from ?? 'home', paste: 'paste' },
  // text sits where the file box is on the home page: files or set up first lead on from there too
  paste: { back: (f) => f.from ?? 'home', restore: 'restore', files: 'setup', configure: 'setup' },
  how: { back: (f) => f.from ?? 'home', restore: 'restore' },
};

/** Steps that need the worker's scan: when the worker is gone they cannot go on. */
export const NEEDS_SCAN: Step[] = ['scan', 'review', 'saving'];

const ORIGINS: Step[] = ['home', 'setup', 'review', 'done'];

export function next(f: Flow, e: FlowEvent): Flow {
  switch (e.type) {
    case 'fail':
      return { ...f, error: e.message };
    case 'dismiss':
      return f.error ? { ...f, error: undefined } : f;
    case 'crash':
      return { ...f, step: NEEDS_SCAN.includes(f.step) ? 'setup' : f.step, error: e.message };
    case 'reset':
      return { step: 'home' };
    case 'undo':
      return e.to;
  }
  const t = TRANSITIONS[f.step][e.type];
  if (!t) return f;
  const step = typeof t === 'function' ? t(f) : t;
  const from = ORIGINS.includes(f.step) ? (f.step as Origin) : f.from;
  return step === 'restore' || step === 'paste' || step === 'how' ? { step, from } : { step };
}
