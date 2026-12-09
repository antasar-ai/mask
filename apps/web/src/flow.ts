// The screen flow as one state machine: every step the page can show and every way in and out of it.
//
//   start ─files─▶ setup ─scan─▶ scan ─scanned─▶ questions ─answered─▶ check ─continue─▶ save ─write─▶ saving ─written─▶ done
//     ◀────back────┘ ◀─cancel/back─┘ ◀───back────────┘ ◀──back (settings)──┘ ◀────back────┘ ◀─back (after error)─┘
//                    ◀──────────────────── cancel: stopping the worker loses the scan ────────────────────┘
//   start, done ─restore─▶ restore ─back─▶ where it came from
//   fail: the step stays and shows the error; retry, back or dismiss lead out. crash: the worker is gone, steps that
//   need its scan go to set up. reset (Start over): every step ─▶ start; undo returns to the step before it.

export type Step = 'start' | 'setup' | 'scan' | 'questions' | 'check' | 'save' | 'saving' | 'done' | 'restore';

export type FlowEvent =
  | { type: 'files' }
  | { type: 'scan' }
  | { type: 'scanned'; questions: number }
  | { type: 'answered' }
  | { type: 'questions' }
  | { type: 'continue' }
  | { type: 'write' }
  | { type: 'written' }
  | { type: 'restore' }
  | { type: 'back' }
  | { type: 'cancel' }
  | { type: 'retry' }
  | { type: 'fail'; message: string }
  | { type: 'dismiss' }
  | { type: 'crash'; message: string }
  | { type: 'reset' }
  /** Start over taken back: the flow returns to where it was. */
  | { type: 'undo'; to: Flow };

export interface Flow {
  step: Step;
  /** What went wrong in this step; the step shows it with a way out. */
  error?: string;
  /** Where Put names back was opened from, so Back returns there. */
  from?: 'start' | 'done';
}

type Target = Step | ((f: Flow, e: FlowEvent) => Step);

/** Allowed moves between steps. An event a step does not list changes nothing. */
export const TRANSITIONS: Record<Step, Partial<Record<FlowEvent['type'], Target>>> = {
  start: { files: 'setup', restore: 'restore' },
  setup: { scan: 'scan', back: 'start' },
  // the worker is busy: cancel stops it; only after an error do retry and back apply
  scan: { scanned: (_, e) => (e.type === 'scanned' && e.questions > 0 ? 'questions' : 'check'), cancel: 'setup', retry: 'scan', back: (f) => (f.error ? 'setup' : 'scan') },
  questions: { answered: 'check', back: 'setup' },
  check: { continue: 'save', questions: 'questions', back: 'setup' },
  save: { write: 'saving', back: 'check' },
  // stopping the worker loses the scan, so cancel leads to set up; after an error the scan is still there
  saving: { written: 'done', cancel: 'setup', retry: 'saving', back: (f) => (f.error ? 'save' : 'saving') },
  done: { restore: 'restore' },
  restore: { back: (f) => f.from ?? 'start' },
};

/** Steps that need the worker's scan: when the worker is gone they cannot go on. */
export const NEEDS_SCAN: Step[] = ['scan', 'questions', 'check', 'save', 'saving'];

export function next(f: Flow, e: FlowEvent): Flow {
  switch (e.type) {
    case 'fail':
      return { ...f, error: e.message };
    case 'dismiss':
      return { ...f, error: undefined };
    case 'crash':
      return { ...f, step: NEEDS_SCAN.includes(f.step) ? 'setup' : f.step, error: e.message };
    case 'reset':
      return { step: 'start' };
    case 'undo':
      return e.to;
  }
  const t = TRANSITIONS[f.step][e.type];
  if (!t) return f;
  const step = typeof t === 'function' ? t(f, e) : t;
  return { step, from: step === 'restore' ? (f.step === 'done' ? 'done' : 'start') : f.from };
}

/** The step bar: names and the flow steps each one covers. Put names back is off the bar. */
export const BAR: [string, Step[]][] = [
  ['Files', ['start']],
  ['Set up', ['setup']],
  ['Scan', ['scan']],
  ['Check', ['questions', 'check']],
  ['Save', ['save', 'saving']],
];

/** Position on the bar; done is past the last step, Put names back is -1. */
export function barIndex(step: Step): number {
  if (step === 'done') return BAR.length;
  return BAR.findIndex(([, steps]) => steps.includes(step));
}
