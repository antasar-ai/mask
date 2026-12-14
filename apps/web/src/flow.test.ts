import { describe, expect, it } from 'vitest';
import { next, NEEDS_SCAN, TRANSITIONS, type Flow, type FlowEvent, type Step } from './flow.ts';

const STEPS = Object.keys(TRANSITIONS) as Step[];
const EVENTS: FlowEvent[] = [
  { type: 'files' },
  { type: 'configure' },
  { type: 'scan' },
  { type: 'scanned' },
  { type: 'write' },
  { type: 'written' },
  { type: 'restore' },
  { type: 'paste' },
  { type: 'how' },
  { type: 'back' },
  { type: 'cancel' },
  { type: 'retry' },
];
const go = (f: Flow, ...events: FlowEvent[]) => events.reduce(next, f);

describe('flow', () => {
  it('walks the main path', () => {
    expect(go({ step: 'home' }, { type: 'files' }, { type: 'scan' }, { type: 'scanned' }, { type: 'write' }, { type: 'written' }).step).toBe('done');
  });

  it('sets up before any file is chosen', () => {
    expect(go({ step: 'home' }, { type: 'configure' }, { type: 'files' }).step).toBe('setup');
    expect(go({ step: 'home' }, { type: 'configure' }, { type: 'back' }).step).toBe('home');
  });

  it('every move lands on a known step', () => {
    for (const step of STEPS) for (const e of EVENTS) expect(STEPS).toContain(next({ step }, e).step);
  });

  it('every step except home can be left: back, cancel or reset', () => {
    for (const step of STEPS) {
      const out = EVENTS.map((e) => next({ step }, e).step).filter((s) => s !== step);
      expect(out.length, step).toBeGreaterThan(0);
      if (step !== 'home') expect(next({ step }, { type: 'reset' })).toEqual({ step: 'home' });
    }
  });

  it('busy steps can be cancelled and recover from errors', () => {
    expect(next({ step: 'scan' }, { type: 'cancel' }).step).toBe('setup');
    expect(next({ step: 'saving' }, { type: 'cancel' }).step).toBe('review'); // the scan stays
    for (const step of ['scan', 'saving'] as const) {
      expect(next({ step }, { type: 'back' }).step).toBe(step); // while it runs, only cancel leaves
      expect(next({ step }, { type: 'restore' }).step).toBe(step);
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
      let f: Flow = { step };
      for (let i = 0; i < 5 && f.step !== 'setup'; i++) f = next(f, f.step === 'scan' || f.step === 'saving' ? { type: 'cancel' } : { type: 'back' });
      expect(f.step).toBe('setup');
    }
  });

  it('Put names back and Paste text return where they were opened', () => {
    for (const from of ['home', 'setup', 'review', 'done'] as const) {
      expect(go({ step: from }, { type: 'restore' }, { type: 'back' }).step).toBe(from);
      expect(go({ step: from }, { type: 'paste' }, { type: 'restore' }, { type: 'back' }).step).toBe(from);
    }
  });

  it('How it works returns where it was opened', () => {
    for (const from of ['home', 'setup'] as const) expect(go({ step: from }, { type: 'how' }, { type: 'back' }).step).toBe(from);
    expect(go({ step: 'home' }, { type: 'how' }, { type: 'restore' }, { type: 'back' }).step).toBe('home');
  });

  it('Start over can be taken back', () => {
    const before: Flow = { step: 'review' };
    expect(next(next(before, { type: 'reset' }), { type: 'undo', to: before })).toEqual(before);
  });

  it('events a step does not list change nothing', () => {
    expect(next({ step: 'home' }, { type: 'write' })).toEqual({ step: 'home' });
    expect(next({ step: 'done' }, { type: 'scan' })).toEqual({ step: 'done' });
  });
});
