// The app: the flow between the screens, the worker that does the work, and what the screens share.

import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Entry, FileResult } from '@antasar/mask-core';
import { toCopy, toWrite } from '@antasar/mask-core/outcome';
import { Done, keyName, type Saved } from './finish.tsx';
import { forgetKey, recallKey, rememberKey } from './keystore.ts';
import { How } from './how.tsx';
import { next, TRANSITIONS, type Flow, type FlowEvent } from './flow.ts';
import { warmOffline } from './offline.ts';
import { canPickFolder, Confirm, distinctFiles, download, IN_PARTS, isSystemFile, Mark, mb, Modal, Problem, today, useFreeSpace, useOnline, useToast, Wordmark, zipFits, type Key } from './parts.tsx';
import { NO_AI, type Added, type Device, type FromWorker, type InputFile, type Overview, type Phase, type Probe, type Reply, type Summary, type ToWorker } from './protocol.ts';
import { Restore } from './restore.tsx';
import { copySize, Review, type CopyChoice } from './review.tsx';
import { DEFAULTS, jobOptions, runOn, skipRule, words, type Settings } from './settings.ts';
import { keyDate, Setup, type ModelState } from './setup.tsx';
import { Saving, Scanning } from './work.tsx';
import { HOME_TITLE, PAGES } from '../pages.ts';
import { NoAi } from './fallback.tsx';

declare const __VERSION__: string;
const SOURCE = 'https://github.com/antasar-ai/mask';
/** written by the build (licenses.ts): notices and every licence text the app ships */
const LICENCES = `${import.meta.env.BASE_URL}licenses.txt`;

/** Runs a change of screen as a view transition where the browser has them: the old screen fades into the new,
 * and the drop zone grows into the list of files. */
const transition = (change: () => void) => {
  const start = (document as Document & { startViewTransition?: (f: () => void) => unknown }).startViewTransition;
  if (!start || matchMedia('(prefers-reduced-motion: reduce)').matches) return change();
  start.call(document, () => flushSync(change));
};
/** Events that change the screen: they run as a view transition. */
const MOVES = new Set<FlowEvent['type']>(['files', 'configure', 'scan', 'scanned', 'auto-save', 'write', 'written', 'restore', 'how', 'back', 'cancel', 'reset', 'undo']);

export type Progress = Partial<Record<Phase, { done: number; total: number; detail?: string }>>;
/** Sends a request to the worker; the promise holds its answer, or fails with the worker's error, or with 'Stopped'. */
export type Call = <M extends ToWorker>(m: M) => Promise<Extract<FromWorker, { type: Reply[M['type']] }>>;
/** What every screen may use: the worker, the flow, a toast, and copying text. */
export interface Ui {
  call: Call;
  dispatch: (e: FlowEvent) => void;
  toast: (text: string) => void;
  copy: (text: string, done?: string) => void;
  /** Shows what went wrong in the step, unless the work was stopped on purpose. */
  fail: (e: unknown) => void;
}

/** The scan and what was decided since: names kept or masked in the check, names typed there. */
export interface Scan {
  summary: Summary;
  skipped: FileResult[];
  pictures: Set<string>;
  usedModel: boolean;
  device?: Device;
  warnings: FileResult[];
  blanked: number;
  overview: Overview;
  /** Every name found, once the check asks for them. */
  entries: Entry[] | null;
  answers: Record<string, 'mask' | 'keep'>;
  added: number;
  /** Counts the decisions, so a preview made before one is made again. */
  version: number;
}

/** When the system check gets no answer: the processor, sizes unknown. Masking can start, and a model the browser
 * has stored is still found when it loads. */
const UNCHECKED: Probe = { cpu: { bytes: 0, cached: false, missing: false }, gpu: { bytes: 0, cached: false, missing: true }, graphics: { ok: false, why: 'The system check did not finish.' } };

const STOPPED = 'Stopped';
/** How it works has its own address, so it can be linked to and the browser's Back button leaves it. The build ships
 * a page for it (PAGES in vite.config.ts), so the address also opens it when typed, reloaded or offline. */
export const HOW = '/how-it-works';
export const stopped = (e: unknown) => e instanceof Error && e.message === STOPPED;
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App() {
  const [flow, send] = useReducer(next, { step: location.pathname === HOW ? 'how' : 'home' } as Flow);
  const dispatch = (e: FlowEvent) => (MOVES.has(e.type) ? transition(() => send(e)) : send(e));
  const { step } = flow;
  /** The step as of the last render, for the worker's handlers, which outlive renders. */
  const stepNow = useRef(step);
  stepNow.current = step;
  const online = useOnline();
  /** Keep the screen on during long work; the switch on the work screens turns it off. */
  const [awake, setAwake] = useState(true);
  const [all, setFiles] = useState<InputFile[]>([]);
  /** Files the user unticked in the set up: they stay out of the scan and the copy. */
  const [unpicked, setUnpicked] = useState<Set<string>>(() => new Set());
  // ?ai=off masks without the AI model: for the end-to-end tests, which must pass where models/ is missing
  const [settings, setSettings] = useState<Settings>(() => (import.meta.env.MODE === 'e2e' && new URLSearchParams(location.search).get('ai') === 'off' ? { ...DEFAULTS, ai: false } : DEFAULTS));
  // files the user's own rules leave out: not scanned, not in the copy
  const ruled = useMemo(() => {
    const rules = settings.skipOn ? words(settings.skip) : [];
    if (!rules.length) return new Set<string>();
    const match = skipRule(rules);
    return new Set(all.filter((f) => match(f.path)).map((f) => f.path));
  }, [all, settings.skip, settings.skipOn]);
  const files = useMemo(() => (unpicked.size || ruled.size ? all.filter((f) => !unpicked.has(f.path) && !ruled.has(f.path)) : all), [all, unpicked, ruled]);
  const free = useFreeSpace();
  const [previous, setPrevious] = useState<Key>();
  /** The latest recovery key, kept in this browser: the next batch can continue on it. */
  const [kept, setKept] = useState<Key>();
  /** The next run continues on the kept key unless the user takes the tick off; a key file chosen in the set up comes first. */
  const [useKept, setUseKept] = useState(true);
  const runKey = previous ?? (useKept ? kept : undefined);
  useEffect(() => void recallKey().then((k) => k && setKept({ name: k.name, bytes: k.bytes, state: 'ok', created: new Date(k.saved).toISOString() })), []);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [progress, setProgress] = useState<Progress>({});
  const [scan, setScan] = useState<Scan | null>(null);
  /** Whether the save makes a recovery key. */
  const [keep, setKeep] = useState(true);
  const [choice, setChoice] = useState<CopyChoice>({ folder: canPickFolder, dropPics: false, saveFlagged: false, copyRest: false });
  const [model, setModel] = useState<ModelState>({ state: 'idle' });
  const [about, setAbout] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [copyBox, setCopyBox] = useState('');
  const [toast, showToast] = useToast();
  /** The folder the copy is saved to: made when the write starts, removed when it does not finish. */
  const dest = useRef<FileSystemDirectoryHandle>(undefined);
  /** Files the user chose to keep out of the copy: those with pictures nobody checked. */
  const leaveOut = useRef<string[]>([]);
  /** Whether files that fail a check after masking go into the copy: chosen in the set up, changed on the review. */
  const saveFlagged = useRef(false);
  /** Whether files the app can't mask go into the copy as they are: chosen in the set up, changed on the review. */
  const copyRest = useRef(false);
  /** The masked ZIP in the private storage: it stays until new files, a new save or Start over, so a slow download can finish.
   * Its Web Lock is held until then: no tab's clean-up deletes it meanwhile. */
  const zip = useRef<{ name: string; release: () => void }>(undefined);
  /** Counts saves; Cancel moves it on, so the answer of a save that finished anyway is dropped. */
  const saveRun = useRef(0);

  // ---- the worker: all reading, detecting and writing happens there; Cancel during a scan replaces it ----------------
  const worker = useRef<Worker | null>(null);
  const pending = useRef(new Map<number, [(m: FromWorker) => void, (e: Error) => void]>());
  const seq = useRef(0);
  const [run, setRun] = useState<{ id: number; state: 'running' | 'pausing' | 'paused' }>();
  const probed = useRef(false);
  const call: Call = (m) =>
    new Promise((resolve, reject) => {
      const id = ++seq.current;
      if (m.type === 'scan' || m.type === 'write') setRun({ id, state: 'running' });
      pending.current.set(id, [resolve as (m: FromWorker) => void, reject]);
      worker.current!.postMessage({ ...m, id });
    });
  const boot = () => {
    worker.current?.terminate();
    setRun(undefined);
    for (const [, reject] of pending.current.values()) reject(new Error(STOPPED));
    // a model fetched ahead is gone with its worker; what it downloaded stays in the browser
    setModel({ state: 'idle' });
    pending.current.clear();
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    /** Whether this worker ever answered: one that never did failed to load. */
    let started = false;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      started = true;
      const m = e.data;
      const p = m.id !== undefined && pending.current.get(m.id);
      if (m.type === 'paused') setRun((r) => r?.id === m.run && r.state === 'pausing' ? { ...r, state: 'paused' } : r);
      if (p) {
        setRun((r) => r?.id === m.id ? undefined : r);
        pending.current.delete(m.id!);
        return m.type === 'error' ? p[1](new Error(m.message)) : p[0](m);
      }
      if (m.type === 'progress') setProgress((x) => ({ ...x, [m.phase]: m }));
      else if (m.type === 'error') dispatch({ type: 'fail', message: m.message });
    };
    w.onerror = (e) => {
      e.preventDefault();
      if (e.message) return dispatch({ type: 'fail', message: e.message });
      // never answered: its code did not load (a new version of the site, or the connection dropped); a reload fetches it
      if (!started) return dispatch({ type: 'crash', message: 'The page could not start. Reload it.' });
      // stopped mid-way, most likely out of memory: a fresh worker takes over, so trying again works
      const working = stepNow.current === 'scan' || stepNow.current === 'saving';
      boot();
      dispatch({ type: 'crash', message: working ? `The browser stopped the masking, most likely for lack of memory. Close other tabs and try again, or ${IN_PARTS}.` : 'The background process stopped. Try again.' });
    };
    worker.current = w;
    // the computer does not change when the worker is replaced: one system check is enough. Without an answer in
    // time, masking starts all the same: a check that hangs must not hold the Start button
    if (!probed.current) {
      const late = setTimeout(() => setProbe((p) => p ?? UNCHECKED), 20_000);
      call({ type: 'probe' })
        .then(
          (p) => ((probed.current = true), setProbe(p)),
          (e) => stopped(e) || setProbe((p) => p ?? UNCHECKED),
        )
        .finally(() => clearTimeout(late));
    }
  };
  useEffect(() => {
    boot();
    return () => worker.current?.terminate();
  }, []);

  const copy = (text: string, done = 'Copied') => navigator.clipboard.writeText(text).then(() => showToast(done), () => setCopyBox(text));
  const fail = (e: unknown) => void (stopped(e) || dispatch({ type: 'fail', message: message(e) }));
  const ui: Ui = { call, dispatch, toast: showToast, copy, fail };

  // ---- every step: focus on its title, back to the top, old toasts gone --------------------------------------------
  useEffect(() => {
    document.querySelector<HTMLElement>('main h1')?.focus({ preventScroll: true });
    scrollTo(0, 0);
    if (toast && !toast.action && Date.now() - toast.at > 500) showToast('');
  }, [step]);

  // ---- How it works at /how-it-works: opening it adds a history entry, leaving it takes that entry back ------------
  const pushed = useRef(false);
  const current = useRef(step);
  current.current = step;
  useEffect(() => {
    const at = location.pathname === HOW;
    if (step === 'how' && !at) {
      history.pushState(null, '', HOW + location.search);
      pushed.current = true;
    } else if (step !== 'how' && at) {
      if (pushed.current) history.back();
      else history.replaceState(null, '', '/' + location.search);
      pushed.current = false;
    }
  }, [step]);
  useEffect(() => {
    document.title = step === 'how' ? PAGES[HOW.slice(1)]!.title : HOME_TITLE;
  }, [step]);
  useEffect(() => {
    // the browser's Back and Forward buttons
    const moved = () => {
      const at = location.pathname === HOW;
      if (!at && current.current === 'how') (pushed.current = false), dispatch({ type: 'back' });
      else if (at && current.current !== 'how') {
        // Forward into How it works: only from the screens that link to it; elsewhere the address goes back to the app's
        if (TRANSITIONS[current.current].how) dispatch({ type: 'how' });
        else history.replaceState(null, '', '/' + location.search);
      }
    };
    addEventListener('popstate', moved);
    return () => removeEventListener('popstate', moved);
  }, []);

  // a drop next to the drop zone must not open the file in the tab; leaving with work in hand asks first
  useEffect(() => {
    const stay = (e: DragEvent) => e.preventDefault();
    addEventListener('dragover', stay);
    addEventListener('drop', stay);
    return () => (removeEventListener('dragover', stay), removeEventListener('drop', stay));
  }, []);
  // a scan can run for hours: closing the tab by mistake would lose it
  const unsaved = ['scan', 'review', 'saving'].includes(step) || (step === 'done' && !!saved?.restore && !saved.keySaved);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [unsaved]);

  // past the home page the user means to mask: the app's remaining files go into the browser, for working offline
  const begun = step !== 'home';
  useEffect(() => void (begun && warmOffline()), [begun]);

  // ---- files and scan ------------------------------------------------------------------------------------------
  const device = runOn(settings, probe);
  const useModel = !!device;

  const choose = async (picked: Promise<InputFile[]>) => {
    let list: InputFile[];
    try {
      list = distinctFiles((await picked).filter((f) => !isSystemFile(f.path)));
    } catch (e) {
      return dispatch({ type: 'fail', message: `The folder could not be read. ${message(e)}` });
    }
    if (!list.length) return showToast('The folder has no files.');
    showToast(''); // new work: an earlier Start over can no longer be undone
    dropZip();
    transition(() => {
      setFiles(list);
      setUnpicked(new Set());
      setScan(null);
      setSaved(null);
      send({ type: 'files' });
    });
  };
  /** Choose other files: the drop zone comes back, the settings stay. */
  const clear = () =>
    transition(() => {
      setFiles([]);
      setUnpicked(new Set());
      setScan(null);
    });

  /** Downloads and starts the AI model ahead of the scan, so the scan finds it ready. */
  const fetchModel = () => {
    if (!device) return;
    setModel({ state: 'loading' });
    setProgress((p) => ({ ...p, model: undefined, prepare: undefined }));
    call({ type: 'model', device }).then(
      (r) => (setModel({ state: 'idle' }), setProbe((p) => p && { ...p, [r.device]: { ...p[r.device], cached: true } })),
      (e) => stopped(e) || setModel({ state: 'failed', error: message(e) }),
    );
  };

  // A model the browser has stored starts while the user looks over the set up, so Start finds it running (reading
  // 343 to 454 MB and starting it takes seconds). Nothing downloads here, and a start that fails is the scan's to report
  const stored = step === 'setup' && !!device && !!probe?.[device].cached;
  useEffect(() => {
    if (stored) call({ type: 'model', device: device! }).catch(() => undefined);
  }, [stored, device]);

  /** Deletes the stored AI model to free space; the worker that held it starts fresh and the check runs again.
   * After a save the worker stays: it holds the names for Restore while the tab is open, and the model goes with the tab. */
  const removeModel = async (restart = true) => {
    await caches.delete('transformers-cache').catch(() => false);
    if (restart) {
      probed.current = false;
      boot();
    } else setProbe((p) => p && { ...p, cpu: { ...p.cpu, cached: false }, gpu: { ...p.gpu, cached: false } });
    showToast('AI model removed');
  };
  const storedModel = probe ? (probe.cpu.cached ? probe.cpu.bytes : 0) + (probe.gpu.cached ? probe.gpu.bytes : 0) : 0;

  const startScan = async (output?: FileSystemDirectoryHandle, key = runKey) => {
    dest.current = output;
    showToast('');
    setScan(null);
    setProgress({});
    try {
      if (settings.ai && !device) throw new Error(NO_AI + 'No model is available on this device.');
      const r = await call({ type: 'scan', files, options: jobOptions(settings), device, previous: key && { bytes: key.bytes } });
      const completed: Scan = { ...r, pictures: new Set(r.pictures), entries: null, answers: {}, added: 0, version: 0 };
      setScan(completed);
      setChoice({ folder: canPickFolder, parent: output, dropPics: settings.dropPictures, saveFlagged: settings.saveFlagged, copyRest: settings.copyRest });
      // the system check runs once: a model that ran is in the browser now
      if (r.device) setProbe((p) => p && { ...p, [r.device!]: { ...p[r.device!], cached: true } });
      const leave = settings.dropPictures ? r.pictures : [];
      if (output && files.length > r.skipped.length + leave.length) {
        leaveOut.current = leave;
        saveFlagged.current = settings.saveFlagged;
        copyRest.current = settings.copyRest;
        dispatch({ type: 'auto-save' });
        void write(completed);
      } else dispatch({ type: 'scanned' });
    } catch (e) {
      fail(e);
    }
  };
  const togglePause = () => {
    if (!run || run.state === 'pausing') return;
    const pause = run.state === 'running';
    setRun({ ...run, state: pause ? 'pausing' : 'running' });
    void call({ type: pause ? 'pause' : 'resume', run: run.id }).catch(fail);
  };
  const retryScan = () => {
    boot();
    void startScan(dest.current);
    dispatch({ type: 'retry' });
  };
  const cancel = () => {
    setProgress({});
    dispatch({ type: 'cancel' });
    if (step !== 'saving') return boot();
    saveRun.current++;
    // a save stops between two files: the scan stays, the folder or ZIP made so far goes
    call({ type: 'stop' }).catch(() => undefined);
    showToast('Saving stopped. Nothing was saved.', undefined, 5000);
  };

  // ---- the check: answers and added names change the copy ------------------------------------------------------
  /** A decision or an added name changes the copy (version counts them); the list of names alone does not. */
  const update = (r: { entries: Entry[]; overview: Overview }, change?: (s: Scan) => Partial<Scan>) =>
    setScan((s) => s && { ...s, ...change?.(s), entries: r.entries, overview: r.overview, version: change ? s.version + 1 : s.version });
  const decide = (key: string, decision: 'mask' | 'keep') => {
    setScan((s) => s && { ...s, answers: { ...s.answers, [key]: decision } });
    call({ type: 'decide', key, decision }).then((r) => update(r, () => ({})), fail);
  };
  const addNames = async (texts: string[]): Promise<Added[]> => {
    const r = await call({ type: 'add', texts });
    update(r, (s) => ({ added: s.added + r.added.filter((a) => a.count || a.partial).length }));
    return r.added;
  };
  const showNames = () => call({ type: 'entries' }).then((r) => update(r), fail);

  // ---- saving --------------------------------------------------------------------------------------------------
  /** Deletes the ZIP of this tab; with a name, only if it is still that one: a later save has its own. */
  const dropZip = (only?: string) => {
    const z = zip.current;
    if (!z || (only && z.name !== only)) return;
    zip.current = undefined;
    z.release();
    call({ type: 'forget', name: z.name }).catch(() => undefined);
  };
  const write = async (completed = scan) => {
    const run = ++saveRun.current;
    dropZip();
    setProgress((p) => ({ ...p, write: undefined }));
    const parent = dest.current;
    let d: FileSystemDirectoryHandle | undefined;
    // ?writers=N sets the number of write workers (0: one thread), for timing and tests
    const writers = import.meta.env.MODE === 'e2e' && new URLSearchParams(location.search).get('writers');
    const zipFile = parent ? undefined : `masked-${crypto.randomUUID()}.zip`;
    try {
      if (zipFile) {
        const held = hold(zipFile);
        zip.current = { name: zipFile, release: () => void held.then((release) => release()) };
        await held;
      }
      if (parent) {
        // Reserve a fresh directory for every attempt, including retries. Serialize
        // name selection across tabs so two long jobs never share an output.
        const release = await hold('masked-folder-create');
        try {
          const name = await freeFolderName(parent, `masked-${today()}`);
          if (run !== saveRun.current) return;
          d = await parent.getDirectoryHandle(name, { create: true });
        } finally {
          release();
        }
      }
      if (run !== saveRun.current) {
        if (d) await parent!.removeEntry(d.name).catch(() => undefined);
        return;
      }
      const r = await call({ type: 'write', out: d, zip: zipFile, restore: keep, writers: writers ? Number(writers) : undefined, leaveOut: leaveOut.current, saveFlagged: saveFlagged.current, copyRest: copyRest.current });
      const name = `masked-${today()}.zip`;
      if (run !== saveRun.current) {
        // cancelled while the last steps ran: nothing is saved after all
        dropZip(zipFile);
        if (d) await parent!.removeEntry(d.name, { recursive: true }).catch(() => undefined);
        return;
      }
      if (!r.summary.written) {
        // subfolders can exist without files when a destination rejected every name
        if (d) await parent!.removeEntry(d.name, { recursive: true }).catch(() => undefined);
        if (zipFile) dropZip(zipFile);
      } else if (r.zipFile) {
        const root = await navigator.storage.getDirectory();
        download(await (await root.getFileHandle(r.zipFile)).getFile(), name);
      } else if (r.zip) download(r.zip, name);
      const a = Object.values(completed?.answers ?? {});
      // the key stays in this browser too: the next batch continues on it without the file being looked for
      const key = r.summary.written && r.restore ? { name: keyName(), bytes: r.restore, saved: Date.now() } : undefined;
      const keptNow = !!key && (await rememberKey(key));
      if (key && keptNow) setKept({ name: key.name, bytes: key.bytes, state: 'ok', created: new Date(key.saved).toISOString() });
      setSaved({
        summary: r.summary,
        files: r.files,
        where: !r.summary.written ? 'No files saved' : d ? `${parent!.name} / ${d.name}` : `${name}, in your downloads`,
        zip: !d,
        restore: r.summary.written ? r.restore : undefined,
        keySaved: false,
        kept: keptNow,
        // a file the scan flagged is masked and checked again on saving: it counts as planned
        // and so does a file copied as it is, when the user chose to copy them
        planned: files.length - (completed?.skipped.filter((f) => !toWrite(f) && !(copyRest.current && toCopy(f))).length ?? 0) - leaveOut.current.length,
        run: { settings, model: !!completed?.usedModel, device: completed?.device, answers: { mask: a.filter((x) => x === 'mask').length, keep: a.filter((x) => x === 'keep').length, added: completed?.added ?? 0 } },
      });
      dispatch({ type: 'written' });
    } catch (e) {
      if (zipFile) dropZip(zipFile);
      if (d) await parent!.removeEntry(d.name, { recursive: true }).catch(() => undefined);
      // a save that was cancelled or replaced has nothing left to say
      if (run === saveRun.current) fail(e);
    }
  };
  const save = async (toFolder: boolean, chosen: FileSystemDirectoryHandle | undefined, leave: string[], flagged: boolean, rest: boolean) => {
    dest.current = undefined;
    leaveOut.current = leave;
    saveFlagged.current = flagged;
    copyRest.current = rest;
    if (toFolder) {
      try {
        // the folder chosen on the page, else one chosen now
        const parent = chosen ?? (await (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: 'readwrite', id: 'masked' }));
        // always a new folder inside the chosen one: picking the source folder can never overwrite an original
        dest.current = parent;
      } catch (e) {
        if ((e as DOMException).name !== 'AbortError') fail(e);
        return;
      }
    }
    dispatch({ type: 'write' });
    void write();
  };
  const zipInstead = () => {
    dest.current = undefined;
    dispatch({ type: 'retry' });
    void write();
  };

  /** Removes the recovery key this browser kept; a downloaded file is the user's own. */
  const forget = () => {
    setKept(undefined);
    setUseKept(true);
    setSaved((s) => s && { ...s, kept: false });
    // said once it is gone: a reload right after must not find it
    void forgetKey().then(() => showToast('Saved replacements forgotten'));
  };

  /** A run with new replacements replaces the kept key with its own: asked first, with keeping them one click away. */
  const [askReplace, setAskReplace] = useState<{ output?: FileSystemDirectoryHandle }>();
  const scanFromSetup = (output?: FileSystemDirectoryHandle, sure = false, key = runKey) => {
    if (kept && !key && !sure) return setAskReplace({ output });
    setAskReplace(undefined);
    dispatch({ type: 'scan' });
    void startScan(output, key);
  };
  const reuseKept = () => {
    setUseKept(true);
    scanFromSetup(askReplace?.output, true, kept);
  };

  /** Start over: everything back to the first screen, settings kept; Undo for a few seconds brings it back. */
  const [askOver, setAskOver] = useState(false);
  const startOver = (sure = false) => {
    if (step === 'done' && saved?.restore && !saved.keySaved && !sure) return setAskOver(true);
    setAskOver(false);
    const busy = step === 'scan' || step === 'saving';
    const snap = { flow, all, unpicked, previous, useKept, scan, saved, keep };
    if (busy) boot();
    dropZip();
    setFiles([]);
    setUnpicked(new Set());
    setPrevious(undefined);
    setUseKept(true);
    setScan(null);
    setSaved(null);
    setProgress({});
    setKeep(true);
    dispatch({ type: 'reset' });
    showToast('Started over', {
      label: 'Undo',
      run: () => {
        showToast('');
        setFiles(snap.all);
        setUnpicked(snap.unpicked);
        setPrevious(snap.previous);
        setUseKept(snap.useKept);
        setKeep(snap.keep);
        // a running scan or save was stopped: its files and settings come back, the work starts again from set up
        if (busy) return dispatch({ type: 'undo', to: { step: 'setup' } });
        setScan(snap.scan);
        setSaved(snap.saved);
        dispatch({ type: 'undo', to: snap.flow });
      },
    });
  };

  // ---- screens -------------------------------------------------------------------------------------------------
  const error = flow.error ? <Problem message={flow.error} onClose={() => dispatch({ type: 'dismiss' })} /> : null;
  let screen: ReactNode = null;
  const setup = (home: boolean, error: ReactNode) => <Setup ui={ui} home={home} files={all} unpicked={unpicked} ruled={ruled} setUnpicked={setUnpicked} settings={settings} setSettings={setSettings} probe={probe} model={model} progress={progress} previous={previous} setPrevious={setPrevious} kept={kept} useKept={useKept} setUseKept={setUseKept} onForget={forget} error={error} onFiles={choose} onClear={clear} onModel={fetchModel} onRemoveModel={() => void removeModel()} onScan={(output) => scanFromSetup(output)} />;
  if (step === 'home' || step === 'setup') screen = setup(step === 'home', error);
  // the set up the scan started from stays behind the message
  else if (step === 'scan' && flow.error?.startsWith(NO_AI)) screen = <NoAi error={flow.error.slice(NO_AI.length)} behind={setup(false, null)} onRetry={retryScan} onBack={() => (boot(), dispatch({ type: 'back' }))} />;
  else if (step === 'scan') screen = <Scanning autoSave={!!dest.current} files={files.length} progress={progress} model={useModel} device={device} cached={!!device && !!probe?.[device].cached} error={flow.error} awake={awake} onAwake={setAwake} pause={run?.state} onPause={togglePause} onCancel={cancel} onRetry={retryScan} onBack={() => (boot(), dispatch({ type: 'back' }))} />;
  else if (step === 'review' && scan) screen = <Review ui={ui} files={files} scan={scan} settings={settings} keep={keep} setKeep={setKeep} choice={choice} setChoice={setChoice} error={error} onDecide={decide} onAdd={addNames} onNames={showNames} onSave={save} />;
  else if (step === 'saving') screen = <Saving files={files.length} progress={progress} error={flow.error} folder={!!dest.current} zipOk={!scan || zipFits(copySize(files, scan.skipped), free)} awake={awake} onAwake={setAwake} pause={run?.state} onPause={togglePause} onCancel={cancel} onRetry={() => (dispatch({ type: 'retry' }), void write())} onBack={() => dispatch({ type: 'back' })} onZip={zipInstead} />;
  else if (step === 'done' && saved) screen = <Done ui={ui} saved={saved} pictures={scan?.pictures ?? new Set()} error={error} storedModel={storedModel} onRemoveModel={() => void removeModel(false)} onKeySaved={() => setSaved({ ...saved, keySaved: true })} onForget={forget} onAgain={() => startOver()} />;
  else if (step === 'restore') screen = <Restore ui={ui} session={!!scan || !!saved} kept={kept} error={error} />;
  else if (step === 'how') screen = <How ui={ui} />;

  const busy = step === 'scan' || step === 'saving';
  return (
    <>
      <header className="top">
        <button className="brand" aria-label="Antasar, start over" title={step === 'home' ? undefined : 'Start over'} onClick={() => step !== 'home' && startOver()}>
          <Wordmark />
        </button>
        <nav className="row">
          {!online && (
            <span className="offline" role="status" title="No internet connection. Everything here runs on this device, so masking keeps working.">
              <i aria-hidden="true" />
              Offline
            </span>
          )}
          {!busy && step !== 'restore' && (
            <button className="link" onClick={() => dispatch({ type: 'restore' })}>
              Restore
            </button>
          )}
          <button className="link" onClick={() => setAbout(true)}>
            How it works
          </button>
        </nav>
      </header>
      <main className={step}>{screen}</main>
      <footer className="page-foot">
        <Mark />
        <nav>
          <a href="https://antasar.com">antasar.com</a>
          <a href={SOURCE}>Source code</a>
          <a href={LICENCES}>Licences</a>
          <a href="https://antasar.com/legal">Imprint</a>
        </nav>
      </footer>

      {about && (
        <Modal title="How Antasar Mask works" wide onClose={() => setAbout(false)}>
          <strong>Privacy on your device</strong>
          <ul className="plain">
            <li>Files are processed directly in your browser and never leave your device.</li>
            <li>This page is locked down so it can only talk to itself, never to outside servers.</li>
            <li>The AI model downloads once{device && probe?.[device].bytes ? ` (${mb(probe[device].bytes)})` : ''} and runs locally on your hardware.</li>
            <li>After that first load, it works with the internet off. Try it: turn off Wi-Fi, then mask a folder.</li>
          </ul>
          <strong>What it handles</strong>
          <ul className="plain">
            <li>Word, Excel, PowerPoint, PDF, Outlook (.msg/.eml), CSV, Jira and Azure DevOps JSON, Markdown, XML, HTML, and ZIP archives.</li>
            <li>Consistent replacements across every file in a folder, plus an optional local recovery key to restore real names in AI answers.</li>
          </ul>
          <strong>Limitations</strong>
          <ul className="plain">
            <li>Files over 512 MB, password-protected files, and macro-enabled Office files are excluded.</li>
            <li>Scanned PDFs (page images without selectable text), standalone images, audio, and video are excluded.</li>
            <li>There is no OCR. By default common embedded images are blanked and files with remaining detected pictures are excluded.</li>
            <li>Saving directly to a folder requires Chrome or Edge. Firefox and Safari download a ZIP instead.</li>
          </ul>
          <strong>Source code</strong>
          <ul className="plain">
            <li>Built on the bardsai EU PII model, Transformers.js, ONNX Runtime, PDFium, pdf-lib and React.</li>
            <li>
              <a href={SOURCE} target="_blank" rel="noreferrer">Source code</a> (FSL-1.1-ALv2) ·{' '}
              <a href={LICENCES} target="_blank" rel="noreferrer">Licences and notices</a>
            </li>
          </ul>
          <p className="meta">Antasar Mask {__VERSION__}</p>
        </Modal>
      )}
      {copyBox && <CopyBox text={copyBox} onClose={() => setCopyBox('')} />}
      {askOver && <Confirm title="Start over?" text="You haven’t downloaded the recovery key yet. Without it, real names can’t be restored." yes="Start over" no="Go back" onYes={() => startOver(true)} onClose={() => setAskOver(false)} />}
      {askReplace && kept && (
        <Confirm
          title="Start with new replacements?"
          text={`The replacements from ${keyDate(kept)} are then only in your downloaded recovery key.`}
          yes="Start with new"
          no={`Keep ${keyDate(kept)} replacements`}
          onYes={() => scanFromSetup(askReplace.output, true)}
          onNo={reuseKept}
          onClose={() => setAskReplace(undefined)}
        />
      )}
      <div className={`toast ${toast ? 'on' : ''}`} role="status">
        {toast?.text}
        {toast?.action && (
          <button className="toast-act" onClick={toast.action.run}>
            {toast.action.label}
          </button>
        )}
      </div>
    </>
  );
}

/** Where the browser does not allow copying: the text, selected, to copy by hand. */
function CopyBox({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <Modal title="Copy this text" onClose={onClose}>
      <p className="meta">Clipboard access blocked. Copy manually with Ctrl+C (⌘C on Mac).</p>
      <textarea readOnly autoFocus value={text} rows={6} onFocus={(e) => e.target.select()} />
    </Modal>
  );
}

/** Takes the Web Lock of this name and keeps it; the promise holds the function that lets it go. */
function hold(name: string): Promise<() => void> {
  if (!navigator.locks) return Promise.resolve(() => undefined);
  return new Promise((held) => {
    navigator.locks.request(name, () => new Promise<void>((release) => held(release))).catch(() => held(() => undefined));
  });
}

/** masked-2026-12-09, or masked-2026-12-09 (2) when that exists. */
async function freeFolderName(parent: FileSystemDirectoryHandle, base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} (${n})`;
    try {
      await parent.getDirectoryHandle(name);
    } catch (e) {
      if ((e as DOMException).name === 'NotFoundError') return name;
      // A file can occupy this name too. A permission failure does not mean it is free.
      if ((e as DOMException).name !== 'TypeMismatchError') throw e;
    }
  }
}

