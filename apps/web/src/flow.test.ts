import { describe, expect, it } from 'vitest';
import { barIndex, next, NEEDS_SCAN, TRANSITIONS, type Flow, type FlowEvent, type Step } from './flow.ts';

const STEPS = Object.keys(TRANSITIONS) as Step[];
const EVENTS: FlowEvent[] = [
  { type: 'files' },
  { type: 'scan' },
  { type: 'scanned', questions: 0 },
  { type: 'scanned', questions: 3 },
  { type: 'answered' },
  { type: 'questions' },
  { type: 'continue' },
  { type: 'write' },
  { type: 'written' },
  { type: 'restore' },
  { type: 'back' },
  { type: 'cancel' },
  { type: 'retry' },
];
const go = (f: Flow, ...events: FlowEvent[]) => events.reduce(next, f);

describe('flow', () => {
  it('walks the main path', () => {
    const f = go({ step: 'start' }, { type: 'files' }, { type: 'scan' }, { type: 'scanned', questions: 2 }, { type: 'answered' }, { type: 'continue' }, { type: 'write' }, { type: 'written' });
    expect(f.step).toBe('done');
    expect(go({ step: 'scan' }, { type: 'scanned', questions: 0 }).step).toBe('check');
  });

  it('every move lands on a known step', () => {
    for (const step of STEPS) for (const e of EVENTS) expect(STEPS).toContain(next({ step }, e).step);
  });

  it('every step except start can be left: back, cancel or reset', () => {
    for (const step of STEPS) {
      const out = EVENTS.map((e) => next({ step }, e).step).filter((s) => s !== step);
      expect(out.length, step).toBeGreaterThan(0);
      if (step !== 'start') expect(next({ step }, { type: 'reset' })).toEqual({ step: 'start' });
    }
  });

  it('busy steps can be cancelled and recover from errors', () => {
    expect(next({ step: 'scan' }, { type: 'cancel' }).step).toBe('setup');
    expect(next({ step: 'saving' }, { type: 'cancel' }).step).toBe('save'); // the scan stays
    for (const step of ['scan', 'saving'] as const) {
      expect(next({ step }, { type: 'back' }).step).toBe(step); // while it runs, only cancel leaves
      const failed = next({ step }, { type: 'fail', message: 'x' });
      expect(failed).toEqual({ step, error: 'x' });
      expect(next(failed, { type: 'retry' })).toEqual({ step });
      expect(next(failed, { type: 'back' }).error).toBeUndefined();
      expect(next(failed, { type: 'back' }).step).not.toBe(step);
      expect(next(failed, { type: 'dismiss' }).error).toBeUndefined();
    }
  });

  it('every step that needs a scan can go back to set up', () => {
    for (const step of NEEDS_SCAN) {
      expect(next({ step }, { type: 'crash', message: 'gone' })).toMatchObject({ step: 'setup', error: 'gone' });
      // back, back, … always reaches set up
      let f: Flow = { step };
      for (let i = 0; i < 5 && f.step !== 'setup'; i++) f = next(f, f.step === 'scan' || f.step === 'saving' ? { type: 'cancel' } : { type: 'back' });
      expect(f.step).toBe('setup');
    }
  });

  it('Put names back returns where it was opened', () => {
    expect(go({ step: 'done' }, { type: 'restore' }, { type: 'back' }).step).toBe('done');
    expect(go({ step: 'start' }, { type: 'restore' }, { type: 'back' }).step).toBe('start');
  });

  it('Start over can be taken back', () => {
    const before: Flow = { step: 'check' };
    expect(next(next(before, { type: 'reset' }), { type: 'undo', to: before })).toEqual(before);
  });

  it('events a step does not list change nothing', () => {
    expect(next({ step: 'start' }, { type: 'write' })).toEqual({ step: 'start' });
    expect(next({ step: 'done' }, { type: 'scan' })).toEqual({ step: 'done' });
  });

  it('places steps on the bar', () => {
    expect(barIndex('questions')).toBe(barIndex('check'));
    expect(barIndex('saving')).toBe(barIndex('save'));
    expect(barIndex('done')).toBe(5);
    expect(barIndex('restore')).toBe(-1);
  });
});
