import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Edit, Entry, FileResult, JobOptions, MaskGroup, PreviewSegment, Question } from '@antasar/mask-core';
import { BAR, barIndex, next, type Flow } from './flow.ts';
import {
  Bar,
  copyText,
  download,
  en,
  explain,
  FilePicker,
  filesFromDrop,
  findPictures,
  Icon,
  Marked,
  mb,
  Note,
  NoPreview,
  NotCopied,
  PickButton,
  plural,
  Preview,
  Problem,
  realNamesName,
  Secret,
  Segmented,
  Spinner,
  StandIn,
  suggestPassword,
  today,
  Tree,
  useTimeLeft,
  useToast,
} from './parts.tsx';
import type { FromWorker, InputFile, Overview, Phase, RestoreInput, Summary, ToWorker } from './protocol.ts';

declare const __VERSION__: string;

type Progress = Partial<Record<Phase, { done: number; total: number; detail?: string }>>;
type Scanned = { summary: Summary; questions: Question[]; skipped: FileResult[]; usedModel: boolean };
type Doc = { path: string; outPath: string; segments: PreviewSegment[]; more: boolean };
type Text = { text: string; edits: Edit[] };
type Saved = { summary: Summary; files: FileResult[]; where: string; zip: boolean; restore?: ArrayBuffer; password?: string; run: Run };
/** What the report states about the run: settings and answers, no names. */
type Run = { settings: Settings; model: boolean; answers: { mask: number; keep: number; added: number } };
type Named = RestoreInput & { name: string };

interface Settings {
  groups: Record<MaskGroup, boolean>;
  keep: string;
  always: string;
  style: 'realistic' | 'placeholder';
  markStandIns: boolean;
  careful: boolean;
  ai: boolean;
}

const DEFAULTS: Settings = { groups: { person: true, org: true, address: true, ids: true, amount: false }, keep: '', always: '', style: 'realistic', markStandIns: true, careful: false, ai: true };

/** Each kind of data with one example: before, realistic stand-in, placeholder. */
const GROUPS: [MaskGroup, string, string, string, string][] = [
  ['person', 'People, their emails and phones', 'Max Müller', 'Jonas Becker', 'Person_001'],
  ['org', 'Companies', 'Helix Logistik GmbH', 'Corvana Logistik GmbH', 'Org_001 GmbH'],
  ['address', 'Street addresses', 'Leopoldstraße 12', 'Lindenweg 7', 'Address_001'],
  ['ids', 'Bank and ID numbers', 'DE89 3704 0044 …', '[iban]', '[iban]'],
  ['amount', 'Amounts, rounded', '2.450.000 €', '2.500.000 €', '2.500.000 €'],
];

/** Per kind in the overview: one, many, what happens when there is no example. */
const OVERVIEW: Record<string, [string, string, string]> = {
  people: ['person', 'people', 'realistic names'],
  emails: ['email address', 'email addresses', 'realistic addresses'],
  phones: ['phone number', 'phone numbers', 'replaced by a tag'],
  companies: ['company', 'companies', 'realistic names'],
  addresses: ['street address', 'street addresses', 'another street'],
  ids: ['bank or ID number', 'bank and ID numbers', 'replaced by a tag'],
  words: ['word you listed', 'words you listed', 'other words'],
};

/** The note for the AI that goes with the copy. */
const PROMPT = {
  marked:
    'Names, companies and contact details in these files are stand-ins, marked like [[Jonas Becker]]. Treat them as real. When you mention one, write it exactly as marked, brackets included. [phone], [email], [id] and [iban] stand for removed details.',
  plain: 'Names, companies and contact details in these files are stand-ins. Treat them as real and write them exactly as they appear. [phone], [id] and [iban] stand for removed details.',
};

const GUIDE: [string, string[]][] = [
  ['Jira', ['Open the issue search with your filter.', 'Export › Export Excel CSV (all fields).', 'Put the file in a folder, then drop the folder here.']],
  ['Azure DevOps', ['Open a query with the work items.', 'More actions (⋯) › Export to CSV.', 'Put the file in a folder, then drop the folder here.']],
  ['Outlook', ['Make a new folder on your desktop.', 'Drag the mails into it. Each becomes a .msg file.', 'Drop the folder here.']],
];

const SYSTEM_FILE = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|~\$[^/]*)$/i;
const canPickFolder = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
const list = (s: string) => s.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);

/** A mail or document shows best what masking does; archives and data dumps come last. */
function firstPreview(fs: InputFile[]): string {
  const rank = (p: string) => ['eml', 'msg', 'docx', 'pptx', 'txt', 'md', 'xlsx', 'csv', 'pdf', 'json'].indexOf(p.split('.').pop()!.toLowerCase()) + 1 || 99;
  return [...fs].sort((a, b) => rank(a.path) - rank(b.path))[0]?.path ?? '';
}

function jobOptions(s: Settings, basic: boolean): Partial<JobOptions> & { markStandIns: boolean } {
  return {
    groups: s.groups,
    style: s.style,
    markStandIns: s.markStandIns,
    customWords: list(s.always),
    neverMask: list(s.keep),
    detection: basic ? 'basic' : 'thorough',
    ...(s.careful ? { minMentions: 1, maxQuestions: 50, threshold: 0.2 } : {}),
  };
}

/** Marks go on realistic names only: a placeholder such as Person_001 is plainly a stand-in already. */
const marks = (s: Settings) => s.markStandIns && s.style === 'realistic';
/** A stand-in as it reads in running text: marked when marks are on. */
const shown = (s: Settings, sub: string) => (marks(s) && !sub.startsWith('[') ? `[[${sub}]]` : sub);
/** The kinds whose stand-ins get marks: names, companies, streets and the words you listed. */
const MARKED = new Set<string>(['person', 'org', 'address', 'people', 'companies', 'addresses', 'words']);

export function App() {
  const [flow, dispatch] = useReducer(next, { step: 'start' } as Flow);
  const { step } = flow;
  const [files, setFiles] = useState<InputFile[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [previous, setPrevious] = useState<Named | undefined>();
  const [probe, setProbe] = useState<{ gpu: boolean; cached: boolean; modelBytes: number } | null>(null);
  const [modelReady, setModelReady] = useState(false);
  const [progress, setProgress] = useState<Progress>({});
  const [scanned, setScanned] = useState<Scanned | null>(null);
  const [overview, setOverview] = useState<Overview>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [q, setQ] = useState(0);
  const [answers, setAnswers] = useState<Record<string, 'mask' | 'keep'>>({});
  const [docPath, setDocPath] = useState('');
  const [doc, setDoc] = useState<Doc | null>(null);
  const [mode, setMode] = useState<'before' | 'after'>('after');
  const [showEntries, setShowEntries] = useState(false);
  const [pictures, setPictures] = useState<Set<string>>(new Set());
  const [keepRestore, setKeepRestore] = useState(true);
  const [password, setPassword] = useState(suggestPassword);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [paste, setPaste] = useState<{ open: boolean; text: string; out?: Text; answer: string; back?: Text }>({ open: false, text: '', answer: '' });
  const [pmode, setPmode] = useState<'before' | 'after'>('after');
  const [restore, setRestore] = useState<{ file?: Named; text: string; out?: Text }>({ text: '' });
  const [guide, setGuide] = useState(false);
  const [busy, setBusy] = useState<'' | 'paste' | 'unmask' | 'file'>('');
  const [toast, showToast] = useToast();
  const added = useRef(0);
  const target = useRef('');
  const lastWrite = useRef<{ out?: FileSystemDirectoryHandle; password?: string }>({});
  const ranModel = useRef(false);
  const docRef = useRef('');
  docRef.current = docPath;
  const dialog = useRef<HTMLDialogElement>(null);

  // ---- the worker: all reading, detecting and writing happens there; Cancel replaces it --------------------------
  const worker = useRef<Worker | null>(null);
  const onMessage = useRef<(m: FromWorker) => void>(() => undefined);
  const boot = () => {
    worker.current?.terminate();
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<FromWorker>) => onMessage.current(e.data);
    w.onerror = (e) => {
      e.preventDefault();
      setBusy('');
      dispatch(e.message ? { type: 'fail', message: e.message } : { type: 'crash', message: 'The page could not start its worker. Reload the page.' });
    };
    w.postMessage({ type: 'probe' } satisfies ToWorker);
    worker.current = w;
    setModelReady(false);
  };
  useEffect(() => {
    boot();
    return () => worker.current?.terminate();
  }, []);
  const send = (m: ToWorker) => worker.current!.postMessage(m);

  onMessage.current = (m) => {
    if (m.type === 'probe') setProbe(m);
    else if (m.type === 'progress') setProgress((p) => ({ ...p, [m.phase]: m }));
    else if (m.type === 'model') setModelReady(m.device !== 'none');
    else if (m.type === 'scanned') {
      setScanned(m);
      setOverview(m.overview);
      setQ(0);
      dispatch({ type: 'scanned', questions: m.questions.length });
      scrollTo(0, 0);
    } else if (m.type === 'entries') {
      setEntries(m.entries);
      setOverview(m.overview);
    } else if (m.type === 'preview') {
      if (m.path === docRef.current) setDoc(m);
    } else if (m.type === 'written') {
      const name = `masked-${today()}.zip`;
      if (m.zipFile) void downloadStored(m.zipFile, name);
      else if (m.zip) download(new Blob([m.zip], { type: 'application/zip' }), name);
      const a = Object.values(answers);
      setSaved({
        summary: m.summary,
        files: m.files,
        where: target.current || `${name}, in your downloads`,
        zip: !target.current,
        restore: m.restore,
        password: lastWrite.current.password,
        run: { settings, model: ranModel.current, answers: { mask: a.filter((x) => x === 'mask').length, keep: a.filter((x) => x === 'keep').length, added: added.current } },
      });
      dispatch({ type: 'written' });
      scrollTo(0, 0);
    } else if (m.type === 'pasted') {
      setBusy('');
      setPaste((p) => ({ ...p, out: { text: m.text, edits: m.edits }, back: undefined }));
    } else if (m.type === 'unmasked') {
      setBusy('');
      if (step === 'restore') setRestore((r) => ({ ...r, out: { text: m.text, edits: m.edits } }));
      else setPaste((p) => ({ ...p, back: { text: m.text, edits: m.edits } }));
    } else if (m.type === 'unmasked-file') {
      setBusy('');
      const name = realNamesName(m.name);
      download(new Blob([m.bytes]), name);
      showToast(m.count ? `${name} downloaded: ${plural(m.count, 'name', 'names')} put back` : `${name} downloaded. It had no stand-ins.`);
    } else if (m.type === 'error') {
      setBusy('');
      dispatch({ type: 'fail', message: m.message });
    }
  };

  // ---- what the settings mean for this browser ---------------------------------------------------------------------
  const gpu = !!probe?.gpu;
  const useModel = gpu && settings.ai;
  const cached = !!probe?.cached || modelReady;
  const skipped = useMemo(() => new Set(scanned?.skipped.map((f) => f.path)), [scanned]);
  const paths = useMemo(() => files.map((f) => f.path), [files]);
  const set = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }));

  const choose = (picked: InputFile[]) => {
    const real = picked.filter((f) => !SYSTEM_FILE.test(f.path));
    if (!real.length) return showToast('There are no files in it');
    setFiles(real);
    setPrevious(undefined);
    dispatch({ type: 'files' });
    scrollTo(0, 0);
  };

  const scan = (basic: boolean) => {
    setScanned(null);
    setDoc(null);
    setDocPath('');
    setEntries([]);
    setShowEntries(false);
    setProgress({});
    setAnswers({});
    setQ(0);
    setPictures(new Set());
    added.current = 0;
    ranModel.current = !basic;
    send({ type: 'scan', files, options: jobOptions(settings, basic), previous });
  };
  const startScan = () => (scan(!useModel), dispatch({ type: 'scan' }), scrollTo(0, 0));
  const retryScan = (basic = !useModel) => {
    if (basic) set({ ai: false });
    boot();
    scan(basic);
    dispatch({ type: 'retry' });
  };
  const cancel = () => {
    const where = step === 'saving' && target.current;
    boot();
    setProgress({});
    dispatch({ type: 'cancel' });
    if (step === 'saving') showToast(`Saving stopped. Scan again to save the copy.${where ? ` ${where} holds the files written so far.` : ''}`);
  };

  // pictures inside documents are flagged in the preview and counted when done
  useEffect(() => {
    if (!scanned) return;
    let stop = false;
    void findPictures(
      files.filter((f) => !skipped.has(f.path)),
      () => stop,
    ).then((s) => !stop && setPictures(s));
    return () => void (stop = true);
  }, [scanned]);

  const open = (path: string) => {
    setDocPath(path);
    setDoc(null);
    if (path && !skipped.has(path)) send({ type: 'preview', path });
  };
  useEffect(() => {
    if (step === 'check' && scanned && !docPath && files.length) open(firstPreview(files.filter((f) => !skipped.has(f.path))) || files[0]!.path);
  }, [step, scanned]);
  const refresh = () => docPath && !skipped.has(docPath) && send({ type: 'preview', path: docPath });

  const decide = (key: string, decision: 'mask' | 'keep') => {
    send({ type: 'decide', key, decision });
    setAnswers((a) => ({ ...a, [key]: decision }));
    refresh();
  };
  const addName = (text: string) => {
    send({ type: 'add', text });
    added.current++;
    refresh();
    showToast(`${text} is masked in every file`);
  };

  const write = () => {
    setProgress((p) => ({ ...p, write: undefined }));
    // ?writers=N sets the number of write workers (0: one thread), for timing and tests
    const writers = new URLSearchParams(location.search).get('writers');
    send({ type: 'write', out: lastWrite.current.out, restore: keepRestore, restorePassword: lastWrite.current.password, writers: writers ? Number(writers) : undefined });
  };
  const save = async (toFolder: boolean) => {
    let out: FileSystemDirectoryHandle | undefined;
    if (toFolder) {
      try {
        const parent = await (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: 'readwrite', id: 'masked' });
        // always a new folder inside the chosen one: picking the source folder can never overwrite an original
        const name = await freeFolderName(parent, `masked-${today()}`);
        out = await parent.getDirectoryHandle(name, { create: true });
        target.current = `${parent.name} / ${name}`;
      } catch (e) {
        const err = e as DOMException;
        if (err.name !== 'AbortError') dispatch({ type: 'fail', message: `${err.name}: ${err.message}` });
        return;
      }
    } else target.current = '';
    lastWrite.current = { out, password: keepRestore && password ? password : undefined };
    write();
    dispatch({ type: 'write' });
    scrollTo(0, 0);
  };
  const zipInstead = () => {
    target.current = '';
    lastWrite.current = { ...lastWrite.current, out: undefined };
    write();
    dispatch({ type: 'retry' });
  };

  /** Start over: everything back to the first screen, settings kept; Undo for a few seconds brings it back. */
  const startOver = () => {
    const wasBusy = step === 'scan' || step === 'saving';
    const snap = { flow, files, previous, scanned, overview, entries, q, answers, docPath, doc, saved, keepRestore, password, paste, restore };
    if (wasBusy) boot();
    setFiles([]);
    setPrevious(undefined);
    setScanned(null);
    setOverview([]);
    setEntries([]);
    setQ(0);
    setAnswers({});
    setDocPath('');
    setDoc(null);
    setShowEntries(false);
    setSaved(null);
    setProgress({});
    setPaste({ open: false, text: '', answer: '' });
    setRestore({ text: '' });
    setPassword(suggestPassword());
    dispatch({ type: 'reset' });
    scrollTo(0, 0);
    const lost = step === 'done' && saved?.restore ? ' The restore file is gone unless you saved it.' : '';
    showToast(`Started over.${lost}`, {
      label: 'Undo',
      run: () => {
        setFiles(snap.files);
        setPrevious(snap.previous);
        setKeepRestore(snap.keepRestore);
        setPassword(snap.password);
        setPaste(snap.paste);
        setRestore(snap.restore);
        showToast('');
        // a running scan or save was stopped: its files and settings come back, the work starts again from set up
        if (wasBusy) return dispatch({ type: 'undo', to: { step: 'setup' } });
        setScanned(snap.scanned);
        setOverview(snap.overview);
        setEntries(snap.entries);
        setQ(snap.q);
        setAnswers(snap.answers);
        setDocPath(snap.docPath);
        setDoc(snap.doc);
        setSaved(snap.saved);
        dispatch({ type: 'undo', to: snap.flow });
      },
    });
  };

  const questions = scanned?.questions ?? [];
  const session = !!scanned || !!saved;
  const pasteBasic = !useModel || !cached;
  const prompt = marks(settings) ? PROMPT.marked : PROMPT.plain;
  const copyPrompt = (text = prompt) => copyText(text, showToast, 'Prompt copied. Paste it into the AI chat with the files.');
  // the pasted text says itself whether its stand-ins carry marks
  const pastePrompt = () => copyPrompt(paste.out?.edits.some((e) => e.text.startsWith('[[')) ? PROMPT.marked : PROMPT.plain);
  const error = flow.error ? <Problem message={flow.error} actions={<button className="btn ghost sm" onClick={() => dispatch({ type: 'dismiss' })}>Close</button>} /> : null;

  // ---- screens -----------------------------------------------------------------------------------------------------

  const startView = () => (
    <div className="col">
      <div className="hero">
        <h1>Mask names before you share project files</h1>
        <p className="lead">Your files stay on this computer. The app swaps every name for a stand-in and gives you a copy to share.</p>
        <ul className="demo" aria-label="Examples">
          {[
            ['Max Müller', shown(settings, 'Jonas Becker')],
            ['anna.schmidt@helix.de', 'lea.hoffmann@corvana.de'],
            ['+49 89 123456-78', '[phone]'],
          ].map(([a, b]) => (
            <li key={a}>
              <span className="was">{a}</span>
              <Icon name="arrow" size={14} />
              <StandIn text={b!} />
            </li>
          ))}
        </ul>
      </div>
      {error}
      <Drop onFiles={choose} />
      <nav className="links">
        <button className="link" aria-expanded={paste.open} onClick={() => setPaste((p) => ({ ...p, open: !p.open }))}>
          Paste text instead
        </button>
        <button className="link" onClick={() => dispatch({ type: 'restore' })}>
          Put names back from a restore file
        </button>
        <button className="link" aria-expanded={guide} onClick={() => setGuide(!guide)}>
          How to export from Jira or Azure DevOps
        </button>
      </nav>
      {guide && (
        <div className="guide">
          {GUIDE.map(([name, steps]) => (
            <section key={name}>
              <h2>{name}</h2>
              <ol>
                {steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </section>
          ))}
        </div>
      )}
      {paste.open && pasteView()}
    </div>
  );

  const pasteView = () => (
    <div className="stack">
      <div className="composer">
        <textarea aria-label="Text to mask" placeholder="Paste an email, notes or a table" value={paste.text} onChange={(e) => setPaste({ ...paste, text: e.target.value, out: undefined, back: undefined })} />
        <div className="composer-bar">
          <span className="meta">{pasteBasic ? 'Without the AI model, names in running text can be missed.' : ''}</span>
          <button
            className="btn pri"
            disabled={!paste.text.trim() || busy === 'paste'}
            onClick={() => (setBusy('paste'), send({ type: 'paste', text: paste.text, options: jobOptions(settings, pasteBasic) }))}
          >
            {busy === 'paste' && <Spinner />}
            Mask text
          </button>
        </div>
      </div>
      {paste.out && (
        <>
          <Result
            title="Masked text"
            out={paste.out}
            mode={pmode}
            onMode={setPmode}
            onCopy={() => copyText(applied(paste.out!), showToast)}
            extra={
              <button className="btn ghost sm" onClick={pastePrompt}>
                Copy prompt for the AI
              </button>
            }
          />
          <div className="composer">
            <textarea aria-label="AI answer" placeholder="Then paste the AI's answer here to get the real names back" value={paste.answer} onChange={(e) => setPaste({ ...paste, answer: e.target.value })} />
            <div className="composer-bar">
              <span className="meta">This works while this tab stays open.</span>
              <button className="btn pri" disabled={!paste.answer.trim() || busy === 'unmask'} onClick={() => (setBusy('unmask'), send({ type: 'unmask', text: paste.answer }))}>
                {busy === 'unmask' && <Spinner />}
                Put names back
              </button>
            </div>
          </div>
          {paste.back && <Result title="With the real names" out={paste.back} mode="after" onCopy={() => copyText(applied(paste.back!), showToast)} />}
        </>
      )}
    </div>
  );

  const modelSetting = () => {
    if (!probe)
      return (
        <p className="meta row tight">
          <Spinner /> Checking this browser
        </p>
      );
    if (!probe.gpu) return <Note tone="watch">This browser can’t run the AI model, so names in running text can be missed. Chrome or Edge on a computer with a graphics card finds more.</Note>;
    return (
      <label className="opt">
        <input type="checkbox" role="switch" className="switch" checked={settings.ai} onChange={(e) => set({ ai: e.target.checked })} />
        <span>
          Use the AI model
          <span className="meta block">
            {!settings.ai ? 'Off: names in running text can be missed.' : cached ? 'Finds names in running text too. It runs on this computer.' : `Finds names in running text too. Downloads once (${mb(probe.modelBytes || 8e8)}), then runs on this computer.`}
          </span>
        </span>
      </label>
    );
  };

  const setupView = () => (
    <div className="wide">
      <div className="head">
        <h1>Choose what to mask</h1>
        <div className="head-end">
          <span className="meta">Nothing runs before you click. {useModel && !cached ? 'Then the AI model downloads and the scan starts.' : 'Then you check a few files.'}</span>
          <button className="btn pri" disabled={!probe} onClick={startScan}>
            Start scan
          </button>
        </div>
      </div>
      {error}
      <div className="split setup">
        <aside className="well side">
          <Tree files={files} />
          <button className="link sm" onClick={() => dispatch({ type: 'back' })}>
            Choose other files
          </button>
        </aside>
        <div className="settings">
          <section>
            <h2>What to mask</h2>
            <div className="opts">
              {GROUPS.map(([g, label, before, real, ph]) => (
                <label key={g} className="opt">
                  <input type="checkbox" checked={settings.groups[g]} onChange={(e) => set({ groups: { ...settings.groups, [g]: e.target.checked } })} />
                  <span>{label}</span>
                  <span className={`ex ${settings.groups[g] ? '' : 'off'}`}>
                    <span className="was">{before}</span>
                    <Icon name="arrow" size={14} />
                    {settings.groups[g] ? <StandIn text={MARKED.has(g) ? shown(settings, settings.style === 'realistic' ? real : ph) : real} /> : <span>stays</span>}
                  </span>
                </label>
              ))}
            </div>
          </section>
          <section>
            <div className="sec-head">
              <h2>Stand-ins</h2>
              <Segmented
                label="Stand-ins"
                value={settings.style}
                options={[
                  ['realistic', 'Realistic names'],
                  ['placeholder', 'Placeholders'],
                ]}
                onChange={(style) => set({ style })}
              />
            </div>
            {settings.style === 'realistic' && (
              <label className="opt">
                <input type="checkbox" checked={settings.markStandIns} onChange={(e) => set({ markStandIns: e.target.checked })} />
                <span>
                  Mark stand-ins like [[Jonas Becker]]
                  <span className="meta block">Tells the AI which names are stand-ins and makes putting names back exact.</span>
                </span>
              </label>
            )}
          </section>
          <section>
            <h2>Your words</h2>
            <div className="two">
              <label className="field">
                <span>Always mask</span>
                <input type="text" value={settings.always} placeholder="Phoenix, Nordstern" onChange={(e) => set({ always: e.target.value })} />
              </label>
              <label className="field">
                <span>Never mask</span>
                <input type="text" value={settings.keep} placeholder="SAP, Siemens, Jira" onChange={(e) => set({ keep: e.target.value })} />
              </label>
            </div>
          </section>
          <section>
            <h2>AI model</h2>
            {modelSetting()}
          </section>
          <details className="fold more">
            <summary>
              <span>More settings</span>
              <Icon name="chevron" size={14} className="caret" />
            </summary>
            <div className="fold-body">
              <label className="opt">
                <input type="checkbox" checked={settings.careful} onChange={(e) => set({ careful: e.target.checked })} />
                <span>
                  Extra careful
                  <span className="meta block">Asks about more words and masks more when unsure.</span>
                </span>
              </label>
              <div className="field">
                <span>
                  Same stand-ins as last time
                  <span className="meta block">People keep the stand-ins they got in the restore file you choose.</span>
                </span>
                <div className="row tight">
                  <label className="btn outline sm">
                    <Icon name="lock" size={14} />
                    {previous ? previous.name : 'Choose last restore file'}
                    <input
                      type="file"
                      hidden
                      aria-label="Restore file from last time"
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (f) setPrevious({ name: f.name, bytes: await f.arrayBuffer(), password: previous?.password });
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {previous && (
                    <>
                      <input type="password" className="grow" aria-label="Password of last time's restore file" placeholder="Its password, if it has one" value={previous.password ?? ''} onChange={(e) => setPrevious({ ...previous, password: e.target.value })} />
                      <button className="icon-btn" aria-label="Do not use it" onClick={() => setPrevious(undefined)}>
                        <Icon name="x" size={14} />
                      </button>
                    </>
                  )}
                </div>
              </div>
              <div className="row">
                <button className="link sm" onClick={() => download(new Blob([JSON.stringify({ antasarMaskSettings: 1, ...settings }, null, 2)], { type: 'application/json' }), 'mask-settings.json')}>
                  Save settings and word lists
                </button>
                <label className="link sm">
                  Load settings
                  <input
                    type="file"
                    accept=".json"
                    hidden
                    onChange={async (e) => {
                      try {
                        const s = JSON.parse((await e.target.files?.[0]?.text()) ?? '{}');
                        if (!s.antasarMaskSettings) throw new Error();
                        setSettings({ ...DEFAULTS, ...s, groups: { ...DEFAULTS.groups, ...s.groups } });
                        showToast('Settings loaded');
                      } catch {
                        dispatch({ type: 'fail', message: 'This is not a settings file from antasar Mask.' });
                      }
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
  );

  const scanView = () => <ScanBox files={files.length} progress={progress} model={ranModel.current} cached={cached} error={flow.error} onCancel={cancel} onRetry={() => retryScan()} onBasic={() => retryScan(true)} onBack={() => dispatch({ type: 'back' })} />;

  const questionsView = () => {
    const qq = questions[Math.min(q, questions.length - 1)]!;
    return (
      <div className="col">
        <div className="head">
          <div>
            <h1>Are these names?</h1>
            <p className="lead">The app is not sure about {plural(questions.length, 'word', 'words')}. Any you skip are masked.</p>
          </div>
        </div>
        {error}
        <Ask
          key={qq.key}
          q={qq}
          n={q}
          total={questions.length}
          chosen={answers[qq.key]}
          onAnswer={(d) => {
            decide(qq.key, d);
            if (q + 1 < questions.length) setQ(q + 1);
            else dispatch({ type: 'answered' });
          }}
        />
        <div className="row between">
          <button className="btn ghost" onClick={() => (q > 0 ? setQ(q - 1) : dispatch({ type: 'back' }))}>
            <Icon name="back" size={14} />
            {q > 0 ? 'Back' : 'Back to set up'}
          </button>
          <button className="link" onClick={() => dispatch({ type: 'answered' })}>
            Skip the rest: mask them all
          </button>
        </div>
      </div>
    );
  };

  const keptLine = () => {
    const off = [!settings.groups.amount && 'amounts', !settings.groups.person && 'people', !settings.groups.org && 'companies', !settings.groups.address && 'street addresses', !settings.groups.ids && 'bank and ID numbers'].filter(Boolean);
    return [...off, 'product names such as SAP and Jira', 'city names', ...list(settings.keep).slice(0, 6)].join(', ');
  };

  const checkView = () => (
    <div className="wide">
      <div className="head">
        <h1>Check a few files</h1>
        <div className="head-end">
          {questions.length > 0 && (
            <button className="btn ghost" onClick={() => (setQ(0), dispatch({ type: 'questions' }))}>
              Questions
            </button>
          )}
          <button className="btn outline" onClick={() => dispatch({ type: 'back' })}>
            Change settings
          </button>
          <button className="btn pri" onClick={() => (dispatch({ type: 'continue' }), scrollTo(0, 0))}>
            Continue
          </button>
        </div>
      </div>
      {error}
      <div className="split check">
        <section className="viewer">
          <div className="viewer-bar">
            <FilePicker files={paths} value={docPath} onPick={open} skipped={skipped} pictures={pictures} />
            <button className="btn ghost sm" onClick={() => open(paths[Math.floor(Math.random() * paths.length)]!)}>
              <Icon name="shuffle" size={14} />
              Random file
            </button>
            <Segmented
              label="Show"
              value={mode}
              options={[
                ['before', 'Before'],
                ['after', 'After'],
              ]}
              onChange={setMode}
            />
          </div>
          {doc && doc.outPath !== doc.path && <p className="meta renamed">File name becomes {doc.outPath.slice(doc.outPath.lastIndexOf('/') + 1)}</p>}
          <div className="viewer-body">
            {skipped.has(docPath) ? (
              <NoPreview reason={scanned?.skipped.find((f) => f.path === docPath)?.reason} />
            ) : doc ? (
              <Preview key={doc.path} path={doc.path} segments={doc.segments} mode={mode} more={doc.more} />
            ) : (
              <div className="empty">
                <Spinner />
              </div>
            )}
          </div>
        </section>
        <aside className="panel">
          {scanned && !scanned.usedModel && <Note tone="watch">The AI model was not used, so names in running text can be missed. Look closely.</Note>}
          <h2>What changes</h2>
          <div className="rules">
            {overview.map((r) => (
              <div key={r.kind} className="rule">
                <span className="count num">{en(r.count)}</span>
                <span>{OVERVIEW[r.kind]?.[r.count === 1 ? 0 : 1] ?? r.kind}</span>
                {r.before && r.after ? (
                  <span className="ex">
                    <span className="was">{r.before}</span>
                    <Icon name="arrow" size={14} />
                    <StandIn text={MARKED.has(r.kind) ? shown(settings, r.after) : r.after} />
                  </span>
                ) : (
                  <span className="ex meta">{settings.style === 'placeholder' && /people|companies|addresses|words/.test(r.kind) ? 'placeholders' : OVERVIEW[r.kind]?.[2]}</span>
                )}
              </div>
            ))}
            {!overview.length && <p className="meta">Nothing to mask was found.</p>}
          </div>
          <p className="meta">Stays as it is: {keptLine()}.</p>
          <AddName onAdd={addName} />
          {scanned && <NotCopied list={scanned.skipped} />}
          <button
            className="link sm"
            onClick={() => {
              if (!showEntries) send({ type: 'entries' });
              setShowEntries(!showEntries);
            }}
          >
            {showEntries ? 'Hide the names' : 'See all names found'}
          </button>
        </aside>
      </div>
      {showEntries && <Entries entries={entries} onDecide={decide} />}
    </div>
  );

  const saveView = () => {
    const out = files.length - (scanned?.skipped.length ?? 0);
    return (
      <div className="col">
        <div className="head">
          <h1>Save the masked copy</h1>
        </div>
        {error}
        <section className="block">
          <label className="opt">
            <input type="checkbox" checked={keepRestore} onChange={(e) => setKeepRestore(e.target.checked)} />
            <span>
              Keep a restore file
              <span className="meta block">{keepRestore ? 'With it you can put the real names back into the AI’s answer later. You save it after the copy.' : 'Without it, the real names cannot come back later.'}</span>
            </span>
          </label>
          {keepRestore && (
            <div className="field indent">
              <label htmlFor="pw">Password for the restore file</label>
              <div className="row tight">
                <input id="pw" className="grow mono" type="text" autoComplete="off" spellCheck={false} value={password} onChange={(e) => setPassword(e.target.value)} />
                <button className="btn outline" onClick={() => copyText(password, showToast, 'Password copied')} disabled={!password}>
                  <Icon name="copy" size={14} />
                  Copy
                </button>
                <button className="btn ghost" onClick={() => setPassword(suggestPassword())}>
                  New
                </button>
              </div>
              {password ? <span className="meta">Store it in your password manager. Without it the file stays locked.</span> : <Note tone="watch">Without a password, anyone with this file can read every real name.</Note>}
            </div>
          )}
        </section>
        <section className="block">
          <p>
            {plural(out, 'file goes', 'files go')} into the copy, with the same folders. Your own files are not changed.
          </p>
          {scanned && <NotCopied list={scanned.skipped} />}
          <div className="row">
            {canPickFolder && (
              <button className="btn pri" onClick={() => save(true)}>
                <Icon name="folder" size={14} />
                Save to a folder
              </button>
            )}
            <button className={`btn ${canPickFolder ? 'outline' : 'pri'}`} onClick={() => save(false)}>
              <Icon name="download" size={14} />
              Download as ZIP
            </button>
          </div>
          {canPickFolder && <span className="meta">The copy goes into a new folder, masked-{today()}, inside the folder you pick.</span>}
        </section>
        <div>
          <button className="btn ghost" onClick={() => dispatch({ type: 'back' })}>
            <Icon name="back" size={14} />
            Back to the check
          </button>
        </div>
      </div>
    );
  };

  const savingView = () => <WriteBox progress={progress} error={flow.error} folder={!!lastWrite.current.out} onCancel={cancel} onRetry={() => (write(), dispatch({ type: 'retry' }))} onBack={() => dispatch({ type: 'back' })} onZip={zipInstead} />;

  const ready = !!restore.file || session;
  const restoreView = () => (
    <div className="col">
      <div className="head">
        <div>
          <h1>Put the real names back</h1>
          <p className="lead">Use the restore file from when you masked. Then add the AI’s answer, as a file or as text.</p>
        </div>
      </div>
      {error}
      <div className="well slots">
        <label className="slot">
          <Icon name="lock" />
          <span className="slot-text">
            <strong>{restore.file?.name ?? 'Restore file'}</strong>
            <span className="meta">{restore.file ? 'Chosen' : session ? 'Not needed for files masked in this tab' : 'The file that ends in .antasar'}</span>
          </span>
          <span className="btn outline sm">{restore.file ? 'Change' : 'Choose'}</span>
          <input
            type="file"
            hidden
            aria-label="Restore file"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setRestore({ ...restore, out: undefined, file: { name: f.name, bytes: await f.arrayBuffer(), password: restore.file?.password } });
              e.target.value = '';
            }}
          />
        </label>
        {restore.file && <input type="password" aria-label="Password of the restore file" placeholder="Its password, if it has one" value={restore.file.password ?? ''} onChange={(e) => setRestore({ ...restore, file: { ...restore.file!, password: e.target.value } })} />}
      </div>
      <label className={`slot doc-slot ${ready ? '' : 'off'}`} aria-disabled={!ready}>
        {busy === 'file' ? <Spinner /> : <Icon name="file" />}
        <span className="slot-text">
          <strong>Choose a document</strong>
          <span className="meta">Word, Excel, PowerPoint, text or mail. A copy with the real names downloads.</span>
        </span>
        <input
          type="file"
          hidden
          disabled={!ready}
          aria-label="Document with stand-ins"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) (setBusy('file'), send({ type: 'unmask-file', file: f, restore: restore.file }));
            e.target.value = '';
          }}
        />
      </label>
      <div className="composer">
        <textarea aria-label="Text with stand-ins" placeholder="Or paste the AI’s answer here" value={restore.text} onChange={(e) => setRestore({ ...restore, text: e.target.value, out: undefined })} />
        <div className="composer-bar">
          <span className="meta">{ready ? '' : 'Choose the restore file first.'}</span>
          <button className="btn pri" disabled={!restore.text.trim() || !ready || busy === 'unmask'} onClick={() => (setBusy('unmask'), send({ type: 'unmask', text: restore.text, restore: restore.file }))}>
            {busy === 'unmask' && <Spinner />}
            Put names back
          </button>
        </div>
      </div>
      {restore.out && (
        <Result
          title={restore.out.edits.length ? `Real names back in ${plural(restore.out.edits.length, 'place', 'places')}` : 'No stand-ins found in this text'}
          out={restore.out}
          mode="after"
          onCopy={() => copyText(applied(restore.out!), showToast)}
        />
      )}
      <div>
        <button className="btn ghost" onClick={() => dispatch({ type: 'back' })}>
          <Icon name="back" size={14} />
          Back
        </button>
      </div>
    </div>
  );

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
                {label}
              </li>
            ))}
          </ol>
        ) : (
          <span />
        )}
        <div className="top-end">
          {step !== 'start' && !(step === 'restore' && flow.from !== 'done') && (
            <button className="btn ghost sm" onClick={startOver}>
              <Icon name="retry" size={14} />
              Start over
            </button>
          )}
          <button className="btn ghost sm" onClick={() => dialog.current?.showModal()}>
            <Icon name="shield" size={14} />
            Runs locally
          </button>
        </div>
      </header>
      <main>
        {step === 'start' && startView()}
        {step === 'setup' && setupView()}
        {step === 'scan' && scanView()}
        {step === 'questions' && questions.length > 0 && questionsView()}
        {step === 'check' && checkView()}
        {step === 'save' && saveView()}
        {step === 'saving' && savingView()}
        {step === 'done' && saved && (
          <Done saved={saved} pictures={pictures} error={error} onCopyPrompt={() => copyPrompt()} toast={showToast} onRestore={() => dispatch({ type: 'restore' })} onAgain={startOver} />
        )}
        {step === 'restore' && restoreView()}
      </main>

      <dialog ref={dialog} aria-labelledby="local-h">
        <h2 id="local-h">Your files stay on this computer</h2>
        <ul>
          <li>The page reads your files here, in this browser. No server receives them.</li>
          <li>The page is not allowed to connect anywhere except this site.</li>
          <li>The AI model downloads only when you start a scan with it, and runs on this computer.</li>
          <li>Once it is downloaded, you can turn off the network. Everything keeps working.</li>
        </ul>
        <button className="btn pri" onClick={() => dialog.current?.close()}>
          Got it
        </button>
      </dialog>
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

const applied = (t: Text) => {
  let out = '';
  let at = 0;
  for (const e of t.edits) (out += t.text.slice(at, e.start) + e.text), (at = e.end);
  return out + t.text.slice(at);
};

function Drop({ onFiles }: { onFiles: (f: InputFile[]) => void }) {
  const [over, setOver] = useState(false);
  return (
    <div
      className={`drop ${over ? 'over' : ''}`}
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={async (e) => {
        e.preventDefault();
        setOver(false);
        onFiles(await filesFromDrop(e.dataTransfer));
      }}
    >
      <Icon name="upload" size={24} />
      <strong>Drop a folder or files here</strong>
      <span className="meta">Jira and Azure DevOps exports, Outlook mails, Word, Excel, PowerPoint, PDF, CSV and text</span>
      <div className="row center">
        <PickButton folder primary label="Choose folder" onFiles={onFiles} />
        <PickButton label="Choose files" onFiles={onFiles} />
      </div>
    </div>
  );
}

function Result({ title, out, mode, onMode, onCopy, extra }: { title: string; out: Text; mode: 'before' | 'after'; onMode?: (m: 'before' | 'after') => void; onCopy: () => void; extra?: React.ReactNode }) {
  return (
    <section className="result">
      <header>
        <strong>{title}</strong>
        <div className="row tight">
          {onMode && (
            <Segmented
              label="Show"
              value={mode}
              options={[
                ['before', 'Before'],
                ['after', 'After'],
              ]}
              onChange={onMode}
            />
          )}
          {extra}
          <button className="btn outline sm" onClick={onCopy}>
            <Icon name="copy" size={14} />
            Copy
          </button>
        </div>
      </header>
      <div className="result-text">
        <Marked {...out} mode={mode} />
      </div>
    </section>
  );
}

function ScanBox(p: { files: number; progress: Progress; model: boolean; cached: boolean; error?: string; onCancel: () => void; onRetry: () => void; onBasic: () => void; onBack: () => void }) {
  const { model: dl, prepare, read, detect: det } = p.progress;
  const readDone = !!read && read.done >= read.total;
  const modelDone = !!prepare || !!det;
  const phase = dl && !modelDone ? 'model' : !readDone ? 'read' : 'detect';
  const now = phase === 'model' ? dl : phase === 'read' ? read : det;
  const left = useTimeLeft(phase, now?.done ?? 0, now?.total ?? 0);
  type Task = { label: string; state: 'wait' | 'run' | 'ok'; detail?: string; done?: number; total?: number };
  const tasks: Task[] = [];
  if (p.model && (dl || !p.cached)) tasks.push({ label: 'Download the AI model, once', state: modelDone ? 'ok' : dl ? 'run' : 'wait', detail: dl && !modelDone ? `${mb(dl.done)} of ${mb(dl.total)}` : undefined, done: dl?.done, total: dl?.total });
  tasks.push({ label: `Read ${plural(p.files, 'file', 'files')}`, state: readDone ? 'ok' : read ? 'run' : 'wait', detail: read && !readDone ? `${en(read.done)} of ${en(read.total)}` : undefined, done: read?.done, total: read?.total });
  tasks.push(
    p.model
      ? { label: 'Find names in running text with the AI model', state: det && det.done >= det.total && det.total > 0 ? 'ok' : det || (readDone && modelDone) ? 'run' : 'wait', detail: det ? `${en(det.done)} of ${en(det.total)}` : readDone && !modelDone ? 'waiting for the model' : undefined, done: det?.done, total: det?.total }
      : { label: 'Find names with word lists and patterns', state: readDone ? 'run' : 'wait' },
  );
  return (
    <div className="col">
      <div className="head">
        <h1>Scanning {plural(p.files, 'file', 'files')}</h1>
        <span className="meta">{p.error ? '' : left}</span>
      </div>
      {phase === 'model' && !p.error && (
        <p className="meta">
          Download too slow?{' '}
          <button className="link sm" onClick={p.onBasic}>
            Scan without the AI model
          </button>
        </p>
      )}
      <ol className="tasks well">
        {tasks.map((t) => (
          <li key={t.label} className={`task ${t.state}`}>
            <span className="st">{t.state === 'ok' ? <Icon name="check" size={14} /> : t.state === 'run' && !p.error ? <Spinner /> : null}</span>
            <span>{t.label}</span>
            <span className="meta num">{t.detail ?? (t.state === 'wait' ? 'waiting' : '')}</span>
            {t.state === 'run' && t.total ? <Bar done={t.done ?? 0} total={t.total} /> : null}
          </li>
        ))}
      </ol>
      {!p.model && !p.error && <p className="meta">Without the AI model, names in running text can be missed. The check after the scan shows you each file.</p>}
      {p.error ? (
        <Problem
          message={p.error}
          actions={
            <>
              <button className="btn pri sm" onClick={p.onRetry}>
                <Icon name="retry" size={14} />
                Try again
              </button>
              {p.model && (
                <button className="btn outline sm" onClick={p.onBasic}>
                  Scan without the AI model
                </button>
              )}
              <button className="btn ghost sm" onClick={p.onBack}>
                Back to set up
              </button>
            </>
          }
        />
      ) : (
        <div className="row between">
          <button className="btn outline" onClick={p.onCancel}>
            Cancel
          </button>
          <span className="meta">Keep this tab open. You can use other apps meanwhile.</span>
        </div>
      )}
    </div>
  );
}

function Ask({ q, n, total, chosen, onAnswer }: { q: Question; n: number; total: number; chosen?: 'mask' | 'keep'; onAnswer: (d: 'mask' | 'keep') => void }) {
  return (
    <div className="ask">
      <div className="row between">
        <span className="meta num">
          {n + 1} of {total}
        </span>
        <span className="meta">
          {plural(q.mentions, 'time', 'times')} in {plural(q.files, 'file', 'files')}
        </span>
      </div>
      <span className="term">{q.text}</span>
      {q.contexts.slice(0, 2).map((c, i) => (
        <blockquote key={i}>
          …{c.text.slice(Math.max(0, c.at - 70), c.at).replace(/^\S*\s/, '')}
          <mark className="point">{c.text.slice(c.at, c.at + q.text.length)}</mark>
          {c.text.slice(c.at + q.text.length, c.at + q.text.length + 70).replace(/\s\S*$/, '')}…
        </blockquote>
      ))}
      <p className="ask-q">{q.kind === 'org' ? 'Is this a company?' : 'Is this a person’s name?'}</p>
      <div className="row">
        <button className="btn pri" autoFocus onClick={() => onAnswer('mask')}>
          {chosen === 'mask' && <Icon name="check" size={14} />}
          Mask it
        </button>
        <button className="btn outline" onClick={() => onAnswer('keep')}>
          {chosen === 'keep' && <Icon name="check" size={14} />}
          Keep it
        </button>
      </div>
    </div>
  );
}

function AddName({ onAdd }: { onAdd: (text: string) => void }) {
  const [text, setText] = useState('');
  return (
    <form
      className="row tight"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) onAdd(text.trim());
        setText('');
      }}
    >
      <input type="text" className="grow" aria-label="A name the scan missed" placeholder="Missed a name? Type it here" value={text} onChange={(e) => setText(e.target.value)} />
      <button className="btn outline" disabled={!text.trim()}>
        Mask it
      </button>
    </form>
  );
}

function Entries({ entries, onDecide }: { entries: Entry[]; onDecide: (key: string, d: 'mask' | 'keep') => void }) {
  const [filter, setFilter] = useState('');
  const f = filter.toLowerCase();
  const rows = entries.filter((e) => !f || e.text.toLowerCase().includes(f) || e.substitute.toLowerCase().includes(f));
  const kind = { first: 'First name', last: 'Surname', org: 'Company' };
  return (
    <section className="names">
      <div className="row between">
        <h2>{plural(entries.length, 'name', 'names')}</h2>
        <label className="search">
          <Icon name="search" size={14} />
          <input type="search" aria-label="Find a name" placeholder="Find" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
      </div>
      <div className="grid tall">
        <table>
          <thead>
            <tr>
              <th>Found</th>
              <th>Kind</th>
              <th>Becomes</th>
              <th className="num">Mentions</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 300).map((e) => (
              <tr key={e.key}>
                <td>{e.text}</td>
                <td className="meta">{kind[e.kind]}</td>
                <td>{e.decision === 'keep' ? <span className="meta">stays</span> : <StandIn text={e.substitute} />}</td>
                <td className="num">{en(e.mentions)}</td>
                <td className="end">
                  <select aria-label={`${e.text}: mask or keep`} value={e.decision === 'keep' ? 'keep' : 'mask'} onChange={(ev) => onDecide(e.key, ev.target.value as 'mask' | 'keep')}>
                    <option value="mask">Mask</option>
                    <option value="keep">Keep</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 300 && <p className="meta">The list shows 300 of {en(rows.length)}. Type to find the others.</p>}
    </section>
  );
}

function WriteBox(p: { progress: Progress; error?: string; folder: boolean; onCancel: () => void; onRetry: () => void; onBack: () => void; onZip: () => void }) {
  const w = p.progress.write;
  const left = useTimeLeft(w ? 'write' : undefined, w?.done ?? 0, w?.total ?? 0);
  return (
    <div className="col">
      <div className="head">
        <h1>Saving the masked copy</h1>
        <span className="meta">{p.error ? '' : left}</span>
      </div>
      <div className="well writing">
        <Bar done={w?.done ?? 0} total={w?.total ?? 1} />
        <div className="row between">
          <span>{w ? `${en(w.done)} of ${plural(w.total, 'file', 'files')} written and checked` : 'Starting'}</span>
          {!p.error && <Spinner />}
        </div>
        {w?.detail && !p.error && <span className="meta clip">{w.detail}</span>}
      </div>
      {p.error ? (
        <Problem
          message={p.error}
          actions={
            <>
              <button className="btn pri sm" onClick={p.onRetry}>
                <Icon name="retry" size={14} />
                Try again
              </button>
              {p.folder && (
                <button className="btn outline sm" onClick={p.onZip}>
                  Download as ZIP instead
                </button>
              )}
              <button className="btn ghost sm" onClick={p.onBack}>
                Back
              </button>
            </>
          }
        />
      ) : (
        <div className="row between">
          <button className="btn outline" onClick={p.onCancel}>
            Cancel
          </button>
          <span className="meta">Every file is opened again after writing and checked for names.</span>
        </div>
      )}
    </div>
  );
}

function Done({ saved, pictures, error, onCopyPrompt, toast, onRestore, onAgain }: { saved: Saved; pictures: Set<string>; error: React.ReactNode; onCopyPrompt: () => void; toast: (s: string) => void; onRestore: () => void; onAgain: () => void }) {
  const [kept, setKept] = useState(!saved.restore);
  const written = saved.files.filter((f) => f.status === 'written');
  const skipped = saved.files.filter((f) => f.status === 'skipped');
  const look = written.filter((f) => f.issues.some((i) => i.level === 'warn'));
  const pics = written.filter((f) => pictures.has(f.path) || f.issues.some((i) => /not-checked/.test(i.code))).length;
  const restoreName = `restore-${today()}.antasar`;
  // the restore file exists only in this tab until it is saved
  useEffect(() => {
    if (kept) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [kept]);
  const keep = () => {
    download(new Blob([saved.restore!], { type: 'application/octet-stream' }), restoreName);
    setKept(true);
  };
  const pw = saved.password ? (
    <div className="pw-line">
      <span className="meta">Password</span>
      <Secret value={saved.password} onCopy={() => copyText(saved.password!, toast, 'Password copied')} />
    </div>
  ) : (
    <Note tone="watch">No password: anyone with this file can read every real name.</Note>
  );
  return (
    <div className="col">
      <div className="head">
        <h1>Your masked copy is ready</h1>
      </div>
      {error}
      <div className="where">
        <Icon name={saved.zip ? 'archive' : 'folder'} />
        <div>
          <strong>{saved.where}</strong>
          <span className="meta block">{plural(written.length, 'file', 'files')}, each opened again after writing and checked for names.</span>
        </div>
      </div>
      {saved.restore &&
        (kept ? (
          <div className="card well">
            <Icon name="lock" />
            <div className="card-body">
              <h2>Restore file saved</h2>
              <span className="meta">{restoreName}, in your downloads. Keep it apart from the copy.</span>
              {pw}
            </div>
            <button className="btn ghost sm" onClick={keep}>
              Save again
            </button>
          </div>
        ) : (
          <div className="card raise">
            <Icon name="lock" />
            <div className="card-body">
              <h2>Save the restore file now</h2>
              <span>It exists only in this tab. You need it to put the real names back. Keep it apart from the copy: it holds every real name.</span>
              {pw}
            </div>
            <button className="btn pri" onClick={keep}>
              <Icon name="download" size={14} />
              Save restore file
            </button>
          </div>
        ))}
      <section className="next">
        <h2>What now</h2>
        <ol>
          <li>Open a few files in the copy and look them over.</li>
          <li>
            <span>Share the copy. Give the AI this note with it.</span>
            <button className="btn outline sm" onClick={onCopyPrompt}>
              <Icon name="copy" size={14} />
              Copy prompt for the AI
            </button>
          </li>
          <li>
            <span>When the AI answers, put the real names back.</span>
            <button className="btn outline sm" onClick={onRestore}>
              Put names back
            </button>
          </li>
        </ol>
      </section>
      <div className="facts">
        <NotCopied list={skipped} />
        {pics > 0 && (
          <p className="fact">
            <Icon name="image" size={14} />
            {plural(pics, 'file has', 'files have')} pictures. What they show was not checked.
          </p>
        )}
        {look.length > 0 && (
          <details className="fold">
            <summary>
              <Icon name="warn" size={14} />
              <span>{plural(look.length, 'file was', 'files were')} copied with a note</span>
              <Icon name="chevron" size={14} className="caret" />
            </summary>
            <div className="fold-body">
              <ul>
                {look.slice(0, 100).map((f) => (
                  <li key={f.path}>
                    {f.outPath ?? f.path}: {f.issues.filter((i) => i.level === 'warn').map((i) => i.message).join('; ').slice(0, 200)}
                  </li>
                ))}
              </ul>
            </div>
          </details>
        )}
        <p className="fact meta">Office may open the files in Protected View, because a browser wrote them.</p>
      </div>
      <div className="row">
        <button className="btn outline" onClick={() => saveReport(saved)}>
          <Icon name="download" size={14} />
          Save report
        </button>
        <button className="btn ghost" onClick={onAgain}>
          Mask another folder
        </button>
      </div>
    </div>
  );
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

/**
 * The record of a run for whoever signs off the sharing: how it ran, what it masked, and every file with its
 * outcome. A CSV Excel opens (semicolons, BOM). It holds no real name and no stand-in.
 */
function saveReport(saved: Saved) {
  const cell = (s: string | number | undefined) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const row = (...cells: (string | number | undefined)[]) => cells.map(cell).join(';');
  const { settings: st, model, answers: a } = saved.run;
  const groups = GROUPS.filter(([g]) => st.groups[g]).map(([, label]) => label.charAt(0).toLowerCase() + label.slice(1));
  const skipped = saved.files.filter((f) => f.status === 'skipped').length;
  const rows = [
    row('antasar Mask report'),
    row('Created', new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'),
    row('Version', __VERSION__),
    row('Detection', model ? 'AI model (Privacy Filter, on this computer), word lists and patterns' : 'Word lists and patterns only, without the AI model'),
    row('Masked', groups.join(', ')),
    row('Stand-ins', `${st.style === 'realistic' ? 'realistic names' : 'placeholders'}${st.markStandIns ? ', marked [[ ]]' : ''}`),
    row('Always mask', `${list(st.always).length} words`),
    row('Never mask', `${list(st.keep).length} words`),
    row('Extra careful', st.careful ? 'yes' : 'no'),
    row('Answers in the review', `${a.mask} masked, ${a.keep} kept, ${a.added} added`),
    row('Files', `${saved.files.length} read, ${saved.summary.written} masked and checked, ${skipped} not copied`),
    row('Replacements', saved.summary.replacements),
    row('Not checked', 'What pictures inside documents show (their photo details are removed); scanned PDF pages are not copied'),
    '',
    // masked file names only: an original name can hold a person's name
    row('File (masked name)', 'Status', 'Reason or note', 'Replacements'),
  ];
  for (const f of [...saved.files].sort((a, b) => (a.outPath ?? a.path).localeCompare(b.outPath ?? b.path))) {
    const note = f.status === 'skipped' ? explain(f.reason ?? 'error').text : f.issues.filter((i) => i.level === 'warn').map((i) => i.message).join('; ');
    rows.push(row(f.outPath, f.status === 'written' ? 'masked and checked' : 'not copied', note, f.replacements));
  }
  download(new Blob(['﻿' + rows.join('\r\n')], { type: 'text/csv' }), `masking-report-${today()}.csv`);
}

/** The ZIP was written to the origin's private storage; the file there streams from disk. */
async function downloadStored(stored: string, name: string) {
  const root = await navigator.storage.getDirectory();
  download(await (await root.getFileHandle(stored)).getFile(), name);
}
