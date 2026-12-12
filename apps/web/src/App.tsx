// The app: the flow between the screens, the worker that does the work, and what the screens share.

import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { Entry, FileResult, Question } from '@antasar/mask-core';
import { Check, Questions } from './check.tsx';
import { Done, Save, Saving, type Saved } from './finish.tsx';
import { BAR, barIndex, next, type Flow, type FlowEvent } from './flow.ts';
import { distinctFiles, download, Icon, isSystemFile, Problem, suggestPassword, today, useToast, type Key } from './parts.tsx';
import { picked } from './tree.tsx';
import type { Added, Device, FromWorker, InputFile, Overview, Phase, Probe, Reply, Summary, ToWorker } from './protocol.ts';
import { Restore } from './restore.tsx';
import { DEFAULTS, jobOptions, runOn, type Settings } from './settings.ts';
import { Scanning, Setup } from './setup.tsx';
import { Start } from './start.tsx';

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

/** The scan and what was decided since: answers to the questions, names typed in the check. */
export interface Scan {
  summary: Summary;
  questions: Question[];
  skipped: FileResult[];
  pictures: Set<string>;
  usedModel: boolean;
  modelError?: string;
  /** Where the model ran, and why not on the graphics card when the processor took over. */
  device?: Device;
  gpuError?: string;
  overview: Overview;
  /** Every name found, once the check asks for them. */
  entries: Entry[] | null;
  answers: Record<string, 'mask' | 'keep'>;
  added: number;
  /** Counts the decisions, so a preview made before one is made again. */
  version: number;
}

const STOPPED = 'Stopped';
export const stopped = (e: unknown) => e instanceof Error && e.message === STOPPED;
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App() {
  const [flow, dispatch] = useReducer(next, { step: 'start' } as Flow);
  const { step } = flow;
  const [all, setFiles] = useState<InputFile[]>([]);
  /** Files the user unticked in the set up: they stay out of the scan and the copy. */
  const [unpicked, setUnpicked] = useState<Set<string>>(() => new Set());
  const files = useMemo(() => (unpicked.size ? all.filter((f) => !unpicked.has(f.path)) : all), [all, unpicked]);
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [previous, setPrevious] = useState<Key>();
  const [probe, setProbe] = useState<Probe | null>(null);
  const [progress, setProgress] = useState<Progress>({});
  const [scan, setScan] = useState<Scan | null>(null);
  const [keep, setKeep] = useState({ on: true, password: suggestPassword() });
  const [saved, setSaved] = useState<Saved | null>(null);
  const [copyBox, setCopyBox] = useState('');
  const [toast, showToast] = useToast();
  /** The folder the copy is saved to: made when the write starts, removed when it does not finish. */
  const dest = useRef<{ parent: FileSystemDirectoryHandle; name: string }>(undefined);
  /** The masked ZIP in the private storage: it stays until new files, a new save or Start over, so a slow download can finish.
   * Its Web Lock is held until then: no tab's clean-up deletes it meanwhile. */
  const zip = useRef<{ name: string; release: () => void }>(undefined);
  /** Counts saves; Cancel moves it on, so the answer of a save that finished anyway is dropped. */
  const saveRun = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);

  // ---- the worker: all reading, detecting and writing happens there; Cancel during a scan replaces it ----------------
  const worker = useRef<Worker | null>(null);
  const pending = useRef(new Map<number, [(m: FromWorker) => void, (e: Error) => void]>());
  const seq = useRef(0);
  const probed = useRef(false);
  const call: Call = (m) =>
    new Promise((resolve, reject) => {
      const id = ++seq.current;
      pending.current.set(id, [resolve as (m: FromWorker) => void, reject]);
      worker.current!.postMessage({ ...m, id });
    });
  const boot = () => {
    worker.current?.terminate();
    for (const [, reject] of pending.current.values()) reject(new Error(STOPPED));
    pending.current.clear();
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      const p = m.id !== undefined && pending.current.get(m.id);
      if (p) {
        pending.current.delete(m.id!);
        return m.type === 'error' ? p[1](new Error(m.message)) : p[0](m);
      }
      if (m.type === 'progress') setProgress((x) => ({ ...x, [m.phase]: m }));
      else if (m.type === 'error') dispatch({ type: 'fail', message: m.message });
    };
    w.onerror = (e) => {
      e.preventDefault();
      dispatch(e.message ? { type: 'fail', message: e.message } : { type: 'crash', message: 'The page could not start its worker. Reload the page.' });
    };
    worker.current = w;
    // the computer does not change when the worker is replaced: one system check is enough
    if (!probed.current) call({ type: 'probe' }).then((p) => ((probed.current = true), setProbe(p)), () => undefined);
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

  // a drop next to the drop zone must not open the file in the tab; leaving with work in hand asks first
  useEffect(() => {
    const stay = (e: DragEvent) => e.preventDefault();
    addEventListener('dragover', stay);
    addEventListener('drop', stay);
    return () => (removeEventListener('dragover', stay), removeEventListener('drop', stay));
  }, []);
  const unsaved = ['questions', 'check', 'save', 'saving'].includes(step) || (step === 'done' && !!saved?.restore && !saved.keySaved);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [unsaved]);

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
    if (!list.length) return showToast('There are no files in it.');
    showToast(''); // new work: an earlier Start over can no longer be undone
    dropZip();
    setFiles(list);
    setUnpicked(new Set());
    setPrevious(undefined);
    setScan(null);
    setSaved(null);
    dispatch({ type: 'files' });
  };

  const startScan = async (basic = !useModel) => {
    showToast('');
    setScan(null);
    setProgress({});
    try {
      const r = await call({ type: 'scan', files, options: jobOptions(settings, basic), device: device ?? 'cpu', previous: previous && { bytes: previous.bytes, password: previous.password } });
      setScan({ ...r, pictures: new Set(r.pictures), entries: null, answers: {}, added: 0, version: 0 });
      // the system check runs once: a model that ran is in the browser now
      if (r.device) setProbe((p) => p && { ...p, [r.device!]: { ...p[r.device!], cached: true } });
      dispatch({ type: 'scanned', questions: r.questions.length });
    } catch (e) {
      fail(e);
    }
  };
  const retryScan = (basic = !useModel) => {
    if (basic) setSettings((s) => ({ ...s, ai: false }));
    boot();
    void startScan(basic);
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
  const write = async () => {
    const run = ++saveRun.current;
    dropZip();
    setProgress((p) => ({ ...p, write: undefined }));
    const d = dest.current;
    // ?writers=N sets the number of write workers (0: one thread), for timing and tests
    const writers = new URLSearchParams(location.search).get('writers');
    const password = keep.on && keep.password ? keep.password : undefined;
    const zipFile = d ? undefined : `masked-${Date.now()}.zip`;
    try {
      if (zipFile) {
        const held = hold(zipFile);
        zip.current = { name: zipFile, release: () => void held.then((release) => release()) };
        await held;
      }
      const out = d && (await d.parent.getDirectoryHandle(d.name, { create: true }));
      const r = await call({ type: 'write', out, zip: zipFile, restore: keep.on, restorePassword: password, writers: writers ? Number(writers) : undefined });
      const name = `masked-${today()}.zip`;
      if (run !== saveRun.current) {
        // cancelled while the last steps ran: nothing is saved after all
        dropZip(zipFile);
        if (d) await d.parent.removeEntry(d.name, { recursive: true }).catch(() => undefined);
        return;
      }
      if (r.zipFile) {
        const root = await navigator.storage.getDirectory();
        download(await (await root.getFileHandle(r.zipFile)).getFile(), name);
      } else if (r.zip) download(r.zip, name);
      const a = Object.values(scan?.answers ?? {});
      setSaved({
        summary: r.summary,
        files: r.files,
        where: d ? `${d.parent.name} / ${d.name}` : `${name}, in your downloads`,
        zip: !d,
        restore: r.restore,
        password,
        keySaved: false,
        planned: files.length - (scan?.skipped.length ?? 0),
        run: { settings, model: !!scan?.usedModel, device: scan?.device, answers: { mask: a.filter((x) => x === 'mask').length, keep: a.filter((x) => x === 'keep').length, added: scan?.added ?? 0 } },
      });
      dispatch({ type: 'written' });
    } catch (e) {
      if (zipFile) dropZip(zipFile);
      if (d) await d.parent.removeEntry(d.name, { recursive: true }).catch(() => undefined);
      // a save that was cancelled or replaced has nothing left to say
      if (run === saveRun.current) fail(e);
    }
  };
  const save = async (toFolder: boolean) => {
    dest.current = undefined;
    if (toFolder) {
      try {
        const parent = await (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: 'readwrite', id: 'masked' });
        // always a new folder inside the chosen one: picking the source folder can never overwrite an original
        dest.current = { parent, name: await freeFolderName(parent, `masked-${today()}`) };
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

  /** Start over: everything back to the first screen, settings kept; Undo for a few seconds brings it back. */
  const startOver = () => {
    if (step === 'done' && saved?.restore && !saved.keySaved && !confirm('The key file is not saved. Without it, the real names cannot come back. Start over anyway?')) return;
    const busy = step === 'scan' || step === 'saving';
    const snap = { flow, all, unpicked, previous, scan, saved, keep };
    if (busy) boot();
    dropZip();
    setFiles([]);
    setUnpicked(new Set());
    setPrevious(undefined);
    setScan(null);
    setSaved(null);
    setProgress({});
    setKeep({ on: true, password: suggestPassword() });
    dispatch({ type: 'reset' });
    showToast('Started over.', {
      label: 'Undo',
      run: () => {
        showToast('');
        setFiles(snap.all);
        setUnpicked(snap.unpicked);
        setPrevious(snap.previous);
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
  const restoreAfter = step === 'restore' && flow.from === 'done';
  let screen: ReactNode = null;
  if (step === 'start') screen = <Start ui={ui} settings={settings} probe={probe} progress={progress} error={error} onFiles={choose} />;
  else if (step === 'setup') screen = <Setup ui={ui} files={all} unpicked={unpicked} setUnpicked={setUnpicked} settings={settings} setSettings={setSettings} probe={probe} previous={previous} setPrevious={setPrevious} error={error} onScan={() => (dispatch({ type: 'scan' }), void startScan())} />;
  else if (step === 'scan') screen = <Scanning files={picked(all, unpicked).length} progress={progress} model={useModel} device={device} cached={!!device && !!probe?.[device].cached} error={flow.error} onCancel={cancel} onRetry={() => retryScan()} onBasic={() => retryScan(true)} onBack={() => (boot(), dispatch({ type: 'back' }))} />;
  else if (step === 'questions' && scan?.questions.length) screen = <Questions scan={scan} error={error} onAnswer={decide} onDone={() => dispatch({ type: 'answered' })} onBack={() => dispatch({ type: 'back' })} />;
  else if (step === 'check' && scan) screen = <Check ui={ui} files={files} scan={scan} settings={settings} error={error} onDecide={decide} onAdd={addNames} onNames={showNames} />;
  else if (step === 'save' && scan) screen = <Save files={files.length} scan={scan} keep={keep} setKeep={setKeep} copy={copy} error={error} onSave={save} onBack={() => dispatch({ type: 'back' })} />;
  else if (step === 'saving') screen = <Saving progress={progress} error={flow.error} folder={!!dest.current} onCancel={cancel} onRetry={() => (dispatch({ type: 'retry' }), void write())} onBack={() => dispatch({ type: 'back' })} onZip={zipInstead} />;
  else if (step === 'done' && saved) screen = <Done ui={ui} saved={saved} pictures={scan?.pictures ?? new Set()} error={error} onKeySaved={() => setSaved({ ...saved, keySaved: true })} onAgain={startOver} />;
  else if (step === 'restore') screen = <Restore ui={ui} session={!!scan || !!saved} error={error} />;

  const at = barIndex(step);
  return (
    <>
      <header className="top">
        <span className="brand">
          antasar <span>Mask</span>
        </span>
        {at >= 0 ? (
          <ol className="steps" aria-label="Steps">
            {BAR.map(([label], i) => (
              <li key={label} className={i === at ? 'on' : i < at ? 'done' : ''} aria-current={i === at ? 'step' : undefined}>
                <span className="dot">{i < at ? <Icon name="check" size={14} /> : i + 1}</span>
                <span className="step-name">{label}</span>
                {i === at && <span className="of meta">{i + 1} of {BAR.length}</span>}
              </li>
            ))}
          </ol>
        ) : (
          <span />
        )}
        <div className="top-end">
          {step !== 'start' && !(step === 'restore' && !restoreAfter) && (
            <button className="btn ghost sm" aria-label="Start over" title="Start over" onClick={startOver}>
              <Icon name="retry" size={14} />
              <span>Start over</span>
            </button>
          )}
          <button className="btn ghost sm" aria-label="Runs locally" title="Your files stay on this computer" onClick={() => dialog.current?.showModal()}>
            <Icon name="shield" size={14} />
            <span>Runs locally</span>
          </button>
        </div>
      </header>
      <main className={step}>{screen}</main>

      <dialog ref={dialog} aria-labelledby="local-h">
        <h2 id="local-h">Your files stay on this computer</h2>
        <ul>
          <li>The page reads your files here, in this browser. No server receives them.</li>
          <li>The browser lets the page connect to this site only.</li>
          <li>The AI model downloads from this site once{device && probe?.[device].bytes ? ` (${Math.round(probe[device].bytes / 1e6)} MB)` : ''} and runs on this computer.</li>
          <li>After that you can switch off the network. Everything keeps working.</li>
        </ul>
        <button className="btn pri" onClick={() => dialog.current?.close()}>
          Got it
        </button>
      </dialog>
      {copyBox && <CopyBox text={copyBox} onClose={() => setCopyBox('')} />}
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
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    ref.current?.querySelector('textarea')?.select();
  }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="copy-h">
      <h2 id="copy-h">Copy this text</h2>
      <p className="meta">The browser does not let the page copy. The text is selected: press Ctrl+C, or ⌘C on a Mac.</p>
      <textarea readOnly value={text} rows={6} onFocus={(e) => e.target.select()} />
      <button className="btn pri" onClick={() => ref.current?.close()}>
        Done
      </button>
    </dialog>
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
    } catch {
      return name;
    }
  }
}

