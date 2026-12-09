import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Edit, Entry, FileResult, JobOptions, MaskGroup, PreviewSegment, Question } from '@antasar/mask-core';
import { Bar, download, en, filesFromDrop, Marked, mb, Page, PickButton, Seg, suggestPassword, Tree, useRate, useToast } from './parts.tsx';
import type { FromWorker, InputFile, Overview, Phase, RestoreInput, Summary, ToWorker } from './protocol.ts';

type Step = { done: number; total: number; detail?: string };
type Progress = Partial<Record<Phase, Step>>;
type Saved = { summary: Summary; files: FileResult[]; where: string; restore?: ArrayBuffer; run: Run };
/** What the report states about the run: settings and answers, no names. */
type Run = { settings: Settings; model: boolean; answers: { mask: number; keep: number; added: number } };
declare const __VERSION__: string;
type View = 'start' | 'setup' | 'model' | 'scan' | 'review' | 'save' | 'done' | 'restore';

interface Settings {
  groups: Record<MaskGroup, boolean>;
  keep: string;
  always: string;
  style: 'realistic' | 'placeholder';
  careful: boolean;
}

const DEFAULTS: Settings = { groups: { person: true, org: true, address: true, ids: true, amount: false }, keep: '', always: '', style: 'realistic', careful: false };

const GROUPS: [MaskGroup, string, string][] = [
  ['person', 'People', 'Names, with their emails and phone numbers'],
  ['org', 'Companies', 'The legal form stays: … Logistik GmbH'],
  ['address', 'Addresses', 'Street and number; postcode and city stay'],
  ['ids', 'Bank and ID numbers', 'IBAN, tax and staff IDs'],
  ['amount', 'Amounts', 'Rounded: 2.450.000 € becomes 2.500.000 €'],
];

/** Per kind: one, many, what happens. */
const OVERVIEW: Record<string, [string, string, string]> = {
  people: ['person', 'people', 'realistic names'],
  emails: ['email address', 'email addresses', 'matching addresses'],
  phones: ['phone number', 'phone numbers', 'removed'],
  companies: ['company', 'companies', 'realistic names'],
  addresses: ['address', 'addresses', 'other street'],
  ids: ['bank or ID number', 'bank and ID numbers', 'removed'],
  words: ['word you listed', 'words you listed', 'other words'],
};

const REASON: Record<string, string> = {
  image: 'Pictures',
  video: 'Audio and video',
  unsupported: 'Formats it cannot read',
  'too-large': 'Larger than 512 MB',
  encrypted: 'Password protected',
  macros: 'Office files with macros',
  scanned: 'Scanned pages: text in images cannot be checked',
  'zip-password': 'ZIP files with a password',
  unsafe: 'Could not be masked safely',
  error: 'Could not be read',
};

/** A mail or document shows best what masking does; archives and data dumps come last. */
const firstPreview = (fs: InputFile[]) => {
  const rank = (p: string) => ['eml', 'msg', 'docx', 'pptx', 'txt', 'md', 'xlsx', 'csv', 'pdf', 'json'].indexOf(p.split('.').pop()!.toLowerCase()) + 1 || 99;
  return [...fs].sort((a, b) => rank(a.path) - rank(b.path))[0]!.path;
};
const list = (s: string) => s.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);
const today = () => new Date().toISOString().slice(0, 10);
const canPickFolder = typeof window !== 'undefined' && 'showDirectoryPicker' in window;

function jobOptions(s: Settings, basic: boolean): Partial<JobOptions> {
  return {
    groups: s.groups,
    style: s.style,
    customWords: list(s.always),
    neverMask: list(s.keep),
    detection: basic ? 'basic' : 'thorough',
    ...(s.careful ? { minMentions: 1, maxQuestions: 50, threshold: 0.2 } : {}),
  };
}

export function App() {
  const worker = useRef<Worker | null>(null);
  const [view, setView] = useState<View>('start');
  const [files, setFiles] = useState<InputFile[]>([]);
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [previous, setPrevious] = useState<(RestoreInput & { name: string }) | undefined>();
  const [probe, setProbe] = useState<{ gpu: boolean; cached: boolean; modelBytes: number } | null>(null);
  const [basic, setBasic] = useState(false);
  const [modelState, setModelState] = useState<'none' | 'loading' | 'ready'>('none');
  const [progress, setProgress] = useState<Progress>({});
  const [scanned, setScanned] = useState<{ summary: Summary; questions: Question[]; skipped: FileResult[]; usedModel: boolean } | null>(null);
  const [overview, setOverview] = useState<Overview>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [q, setQ] = useState(0);
  const [doc, setDoc] = useState<{ path: string; outPath: string; segments: PreviewSegment[]; more: boolean } | null>(null);
  const [mode, setMode] = useState<'before' | 'after'>('after');
  const [showEntries, setShowEntries] = useState(false);
  const [keepRestore, setKeepRestore] = useState(true);
  const [password, setPassword] = useState(suggestPassword);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [error, setError] = useState('');
  const [toast, showToast] = useToast();
  const [paste, setPaste] = useState<{ open: boolean; text: string; out?: { text: string; edits: Edit[] }; answer: string; back?: { text: string; edits: Edit[] } }>({ open: false, text: '', answer: '' });
  const [pmode, setPmode] = useState<'before' | 'after'>('after');
  const [restore, setRestore] = useState<{ file?: RestoreInput & { name: string }; text: string; out?: { text: string; edits: Edit[] } }>({ text: '' });
  const target = useRef<string>('');
  const answers = useRef({ mask: 0, keep: 0, added: 0 });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const usedModelRef = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);

  const send = (m: ToWorker) => worker.current!.postMessage(m);

  useEffect(() => {
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === 'probe') setProbe(m);
      else if (m.type === 'progress') setProgress((p) => ({ ...p, [m.phase]: m }));
      else if (m.type === 'model') setModelState(m.device === 'none' ? 'none' : 'ready');
      else if (m.type === 'scanned') {
        usedModelRef.current = m.usedModel;
        answers.current = { mask: 0, keep: 0, added: 0 };
        setScanned(m);
        setOverview(m.overview);
        setQ(0);
        setView('review');
      } else if (m.type === 'entries') {
        setEntries(m.entries);
        setOverview(m.overview);
      } else if (m.type === 'preview') setDoc(m);
      else if (m.type === 'written') {
        let where = target.current;
        if (m.zipFile) void downloadStored(m.zipFile, `masked-${today()}.zip`);
        else if (m.zip) download(new Blob([m.zip], { type: 'application/zip' }), `masked-${today()}.zip`);
        if (!where) where = `Downloads / masked-${today()}.zip`;
        setSaved({ summary: m.summary, files: m.files, where, restore: m.restore, run: { settings: settingsRef.current, model: usedModelRef.current, answers: { ...answers.current } } });
        setView('done');
      } else if (m.type === 'pasted') setPaste((p) => ({ ...p, out: { text: m.text, edits: m.edits } }));
      else if (m.type === 'unmasked') {
        setPaste((p) => (p.open && p.out ? { ...p, back: { text: m.text, edits: m.edits } } : p));
        setRestore((r) => ({ ...r, out: { text: m.text, edits: m.edits } }));
      } else if (m.type === 'unmasked-file') {
        download(new Blob([m.bytes]), m.name);
        showToast(`${en(m.count)} names put back in ${m.name}`);
      } else if (m.type === 'error') {
        setError(m.message);
        setView((v) => (v === 'scan' ? 'setup' : v === 'model' ? 'setup' : v));
      }
    };
    w.postMessage({ type: 'probe' } satisfies ToWorker);
    return () => w.terminate();
  }, []);

  const go = (v: View) => {
    setView(v);
    setError('');
    scrollTo(0, 0);
  };

  const choose = (list: InputFile[]) => {
    const real = list.filter((f) => !/(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|~\$[^/]*)$/i.test(f.path));
    if (!real.length) return;
    setFiles(real);
    go('setup');
  };

  const useModel = !!probe?.gpu && !basic;
  const needsDownload = useModel && !probe?.cached && modelState !== 'ready';

  const startScan = () => {
    setScanned(null);
    setDoc(null);
    setShowEntries(false);
    setProgress({});
    go('scan');
    send({ type: 'scan', files, options: jobOptions(settings, !useModel), previous });
  };

  const openDoc = (path: string) => send({ type: 'preview', path });
  const readable = files.filter((f) => !scanned?.skipped.some((s) => s.path === f.path));

  // the review starts with a file that has something to show
  useEffect(() => {
    if (view === 'review' && scanned && !doc && readable.length) openDoc(firstPreview(readable));
  }, [view, scanned]);

  const decide = (key: string, decision: 'mask' | 'keep') => {
    send({ type: 'decide', key, decision });
    answers.current[decision]++;
    if (doc) openDoc(doc.path);
  };
  const addName = (text: string) => {
    send({ type: 'add', text });
    answers.current.added++;
    if (doc) openDoc(doc.path);
    showToast(`${text} is masked in every file`);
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
      } catch {
        return;
      }
    } else target.current = '';
    setProgress({});
    go('save');
    setSaving(true);
    send({ type: 'write', out, restore: keepRestore, restorePassword: password || undefined });
  };
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (view !== 'save') setSaving(false);
  }, [view]);

  const questions = scanned?.questions ?? [];
  const asking = view === 'review' && q < questions.length;

  return (
    <>
      <header className="top">
        <button className="brand" onClick={() => go(view === 'done' || view === 'restore' || view === 'setup' ? 'start' : view)}>
          antasar<span>Mask</span>
        </button>
        <Steps view={view} skipModel={!needsDownload} />
        <button className="local" onClick={() => dialog.current?.showModal()}>
          <i />
          Runs locally
        </button>
      </header>
      <main>
        {error && (
          <div className="warn row between" role="alert">
            <span>{error}</span>
            <button className="link small" onClick={() => setError('')}>
              Close
            </button>
          </div>
        )}

        {view === 'start' && (
          <div className="narrow">
            <div className="hero">
              <h1>Mask names in project data before you share it</h1>
              <p className="mut">Runs in your browser. Nothing is uploaded.</p>
            </div>
            <Drop onFiles={choose} />
            <div className="links small">
              <button className="link" onClick={() => setPaste((p) => ({ ...p, open: !p.open }))}>
                Paste text instead
              </button>
              <button className="link" onClick={() => go('restore')}>
                Restore names
              </button>
            </div>
            {paste.open && (
              <div className="stack">
                <div className="composer">
                  <textarea aria-label="Text to mask" placeholder="Paste an email, notes or a table" value={paste.text} onChange={(e) => setPaste({ ...paste, text: e.target.value, out: undefined, back: undefined })} />
                  <div className="bar">
                    <span className="mut small">{useModel ? '' : 'Names from word lists and patterns'}</span>
                    <button className="pri" disabled={!paste.text.trim()} onClick={() => send({ type: 'paste', text: paste.text, options: jobOptions(settings, !useModel || needsDownload) })}>
                      Mask text
                    </button>
                  </div>
                </div>
                {paste.out && (
                  <>
                    <div className="sheet result">
                      <header>
                        <strong>Masked text</strong>
                        <div className="row tight">
                          <Seg value={pmode} options={[['before', 'Before'], ['after', 'After']]} onChange={setPmode} />
                          <button className="ghost slim" onClick={() => copy(applyAll(paste.out!.text, paste.out!.edits), showToast)}>
                            Copy
                          </button>
                        </div>
                      </header>
                      <div className="page pre">
                        <Marked {...paste.out} mode={pmode} />
                      </div>
                    </div>
                    <div className="composer">
                      <textarea aria-label="AI answer" placeholder="Then paste the AI's answer here to get the real names back" value={paste.answer} onChange={(e) => setPaste({ ...paste, answer: e.target.value })} />
                      <div className="bar">
                        <span />
                        <button className="pri" disabled={!paste.answer.trim()} onClick={() => send({ type: 'unmask', text: paste.answer })}>
                          Restore names
                        </button>
                      </div>
                    </div>
                    {paste.back && (
                      <div className="sheet result">
                        <header>
                          <strong>With real names</strong>
                          <button className="ghost slim" onClick={() => copy(applyAll(paste.back!.text, paste.back!.edits), showToast)}>
                            Copy
                          </button>
                        </header>
                        <div className="page pre">
                          <Marked {...paste.back} mode="after" />
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {view === 'setup' && (
          <>
            <div className="row between head">
              <h1>Set up</h1>
            </div>
            <div className="split">
              <Tree files={files} />
              <div className="choices">
                <div className="sheet choice">
                  <h3>
                    <b>1</b>What to mask
                  </h3>
                  <div>
                    {GROUPS.map(([g, label, hint]) => (
                      <label key={g} className="chk">
                        <input type="checkbox" checked={settings.groups[g]} onChange={(e) => setSettings({ ...settings, groups: { ...settings.groups, [g]: e.target.checked } })} />
                        <strong>{label}</strong>
                        <span className="mut small">{hint}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="sheet choice">
                  <h3>
                    <b>2</b>Your words
                  </h3>
                  <label className="field small">
                    <span>
                      <strong>Always mask</strong> <span className="mut">Project codenames, internal names</span>
                    </span>
                    <input type="text" value={settings.always} placeholder="Phoenix, Nordstern" onChange={(e) => setSettings({ ...settings, always: e.target.value })} />
                  </label>
                  <label className="field small">
                    <span>
                      <strong>Never mask</strong> <span className="mut">Your company, vendors, products</span>
                    </span>
                    <input type="text" value={settings.keep} placeholder="antasar, Siemens, Bosch" onChange={(e) => setSettings({ ...settings, keep: e.target.value })} />
                  </label>
                </div>
                <div className="sheet choice">
                  <h3>
                    <b>3</b>Names become
                  </h3>
                  <Seg
                    value={settings.style}
                    options={[
                      ['realistic', 'Realistic names'],
                      ['placeholder', 'Placeholders'],
                    ]}
                    onChange={(style) => setSettings({ ...settings, style })}
                  />
                  <span className="mut small">{settings.style === 'realistic' ? 'Max Müller becomes Jonas Becker, everywhere.' : 'Max Müller becomes Person_001, everywhere.'}</span>
                </div>
                <details className="sheet adv">
                  <summary>Advanced</summary>
                  <div className="body">
                    <label className="chk">
                      <input type="checkbox" checked={settings.careful} onChange={(e) => setSettings({ ...settings, careful: e.target.checked })} />
                      <strong>Extra careful</strong>
                      <span className="mut small">Asks about more names and masks more when unsure.</span>
                    </label>
                    <div className="field small">
                      <span>
                        <strong>Same substitutes as last time</strong> <span className="mut">Choose that job's restore file</span>
                      </span>
                      <div className="row tight">
                        <label className="button ghost slim">
                          {previous ? previous.name : 'Choose restore file'}
                          <input type="file" hidden onChange={async (e) => {
                            const f = e.target.files?.[0];
                            setPrevious(f ? { name: f.name, bytes: await f.arrayBuffer(), password: previous?.password } : undefined);
                          }} />
                        </label>
                        {previous && <input type="password" aria-label="Password of the restore file" placeholder="Password, if it has one" value={previous.password ?? ''} onChange={(e) => setPrevious({ ...previous, password: e.target.value })} />}
                      </div>
                    </div>
                    <div className="row tight small">
                      <button className="link" onClick={() => download(new Blob([JSON.stringify({ antasarMaskSettings: 1, ...settings }, null, 2)], { type: 'application/json' }), 'mask-settings.json')}>
                        Save settings
                      </button>
                      <label className="link">
                        Load settings
                        <input type="file" accept=".json" hidden onChange={async (e) => {
                          try {
                            const s = JSON.parse((await e.target.files?.[0]?.text()) ?? '{}');
                            if (!s.antasarMaskSettings) throw new Error();
                            setSettings({ ...DEFAULTS, ...s, groups: { ...DEFAULTS.groups, ...s.groups } });
                            showToast('Settings loaded');
                          } catch {
                            setError('This is not a settings file from antasar Mask.');
                          }
                        }} />
                      </label>
                    </div>
                  </div>
                </details>
                {probe && !probe.gpu && <p className="warn">This browser cannot run the AI model, so names in running text are found with word lists only. Chrome or Edge on a computer with a graphics card finds more.</p>}
                <div className="row">
                  <button className="pri" onClick={() => (needsDownload ? go('model') : startScan())}>
                    {needsDownload ? 'Continue' : 'Start scan'}
                  </button>
                  <button className="link small" onClick={() => go('start')}>
                    Choose other files
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {view === 'model' && (
          <div className="narrow">
            <h1>Download the AI model</h1>
            <p className="mut">It finds names that no list knows, in running text. Privacy Filter is an open-source model by OpenAI. It runs on this computer; nothing is sent to OpenAI or to us.</p>
            <ModelBox
              bytes={probe?.modelBytes ?? 0}
              state={modelState}
              progress={progress}
              onDownload={() => {
                setModelState('loading');
                void navigator.storage?.persist?.();
                send({ type: 'model' });
              }}
              onBasic={() => {
                setBasic(true);
                startScan();
              }}
            />
            <div className="row">
              <button className="pri" disabled={modelState !== 'ready'} onClick={startScan}>
                Start scan
              </button>
            </div>
          </div>
        )}

        {view === 'scan' && <ScanBox progress={progress} files={files.length} useModel={useModel} />}

        {view === 'review' && scanned && asking && (
          <div className="narrow">
            <div>
              <h1>Review</h1>
              <p className="mut sub-h">
                {questions.length} {questions.length === 1 ? 'question' : 'questions'} where the scan is unsure, then a preview.
              </p>
            </div>
            <Ask q={questions[q]!} n={q} total={questions.length} onAnswer={(d) => (decide(questions[q]!.key, d), setQ(q + 1))} />
            <button className="link small left" onClick={() => setQ(questions.length)}>
              Skip the questions: everything unsure is masked
            </button>
          </div>
        )}

        {view === 'review' && scanned && !asking && (
          <>
            <div className="row between head">
              <h1>Check the preview</h1>
              <button className="pri" onClick={() => go('save')}>
                Continue
              </button>
            </div>
            {!scanned.usedModel && useModel === false && probe?.gpu === false && <p className="warn">Found with word lists and patterns only: this browser cannot run the AI model. Check the preview closely.</p>}
            <div className="split">
              <div className="sheet doc">
                <header>
                  <div className="row tight grow">
                    <select aria-label="File to preview" value={doc?.path ?? ''} onChange={(e) => openDoc(e.target.value)}>
                      {readable.map((f) => (
                        <option key={f.path} value={f.path}>
                          {f.path}
                        </option>
                      ))}
                    </select>
                    <button className="ghost slim" onClick={() => openDoc(readable[Math.floor(Math.random() * readable.length)]!.path)}>
                      Random file
                    </button>
                  </div>
                  <Seg value={mode} options={[['before', 'Before'], ['after', 'After']]} onChange={setMode} />
                </header>
                <div className="page">
                  {doc && mode === 'after' && doc.outPath !== doc.path && <p className="mut small">Saved as {doc.outPath}</p>}
                  {doc ? <Page segments={doc.segments} mode={mode} /> : <p className="mut">Choose a file.</p>}
                  {doc?.more && <p className="mut small">The preview shows the beginning of the file.</p>}
                  {doc && !doc.segments.length && <p className="mut">No text in this file.</p>}
                </div>
              </div>
              <div className="sheet rules">
                <h2>What happens to your data</h2>
                {overview.map((r) => (
                  <div key={r.kind} className="rule">
                    <span>
                      <b>{en(r.count)}</b>
                      {OVERVIEW[r.kind]?.[r.count === 1 ? 0 : 1] ?? r.kind}
                    </span>
                    <span className="how mut">{settings.style === 'placeholder' && /people|companies/.test(r.kind) ? 'placeholders' : OVERVIEW[r.kind]?.[2]}</span>
                    {r.before && (
                      <span className="ex">
                        {r.before} → {r.after}
                      </span>
                    )}
                  </div>
                ))}
                {!overview.length && <p className="mut">Nothing to mask was found.</p>}
                <AddName onAdd={addName} />
                {scanned.skipped.length > 0 && <span className="small top-gap">{en(scanned.skipped.length)} files are not copied; the list follows after saving.</span>}
                <button
                  className="link small left top-gap"
                  onClick={() => {
                    if (!showEntries) send({ type: 'entries' });
                    setShowEntries(!showEntries);
                  }}
                >
                  {showEntries ? 'Hide entries' : 'See all entries'}
                </button>
              </div>
            </div>
            {showEntries && <Entries entries={entries} onDecide={decide} />}
          </>
        )}

        {view === 'save' && !saving && (
          <div className="narrow">
            <h1>Save the masked copy</h1>
            <div className="sheet form">
              <div className="field">
                <label className="row tight">
                  <input type="checkbox" checked={keepRestore} onChange={(e) => setKeepRestore(e.target.checked)} />
                  <strong>Keep a restore file</strong>
                </label>
                <span className="mut small">
                  {keepRestore
                    ? 'Lists each real name and its substitute, to put names back into AI answers later. It downloads separately. Never send it with the masked copy.'
                    : 'Without it, names cannot be put back.'}
                </span>
              </div>
              {keepRestore && (
                <div className="field">
                  <label htmlFor="pw" className="small">
                    Password for the restore file. Write it down: without it the file cannot be opened.
                  </label>
                  <div className="row tight">
                    <input id="pw" type="text" autoComplete="off" spellCheck={false} value={password} onChange={(e) => setPassword(e.target.value)} />
                    <button className="ghost" onClick={() => setPassword(suggestPassword())}>
                      Suggest one
                    </button>
                  </div>
                </div>
              )}
              <div className="row">
                {canPickFolder && (
                  <button className="pri" onClick={() => save(true)}>
                    Save to a folder
                  </button>
                )}
                <button className={canPickFolder ? 'ghost' : 'pri'} onClick={() => save(false)}>
                  Download as ZIP
                </button>
              </div>
            </div>
          </div>
        )}

        {view === 'save' && saving && <WriteBox progress={progress} />}

        {view === 'done' && saved && <Done saved={saved} password={!!password} onRestore={() => go('restore')} onAgain={() => location.reload()} />}

        {view === 'restore' && (
          <div className="narrow">
            <h1>Restore names</h1>
            <p className="mut">Put the real names back into an AI answer or a document made from the masked copy.</p>
            <div className="slots">
              <label className="slot">
                <b>Restore file</b>
                <span className="mut small">{restore.file?.name ?? (job() ? 'Optional: this session’s names are used' : 'restore-….antasar')}</span>
                <input type="file" hidden onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) setRestore({ ...restore, file: { name: f.name, bytes: await f.arrayBuffer(), password: restore.file?.password } });
                }} />
              </label>
              <label className="slot">
                <b>Document</b>
                <span className="mut small">Word, Excel, PowerPoint, text or mail: the copy downloads</span>
                <input type="file" hidden onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) send({ type: 'unmask-file', file: f, restore: restore.file });
                  e.target.value = '';
                }} />
              </label>
            </div>
            {restore.file && <input type="password" aria-label="Password of the restore file" placeholder="Password, if it has one" value={restore.file.password ?? ''} onChange={(e) => setRestore({ ...restore, file: { ...restore.file!, password: e.target.value } })} />}
            <div className="composer">
              <textarea aria-label="Text with substitutes" placeholder="Or paste the AI's answer here" value={restore.text} onChange={(e) => setRestore({ ...restore, text: e.target.value, out: undefined })} />
              <div className="bar">
                <span />
                <button className="pri" disabled={!restore.text.trim() || (!restore.file && !job())} onClick={() => send({ type: 'unmask', text: restore.text, restore: restore.file })}>
                  Restore names
                </button>
              </div>
            </div>
            {restore.out && (
              <div className="sheet result">
                <header>
                  <strong>{restore.out.edits.length ? `Real names back in ${en(restore.out.edits.length)} places` : 'No substitutes found in this text'}</strong>
                  <button className="ghost slim" onClick={() => copy(applyAll(restore.out!.text, restore.out!.edits), showToast)}>
                    Copy
                  </button>
                </header>
                <div className="page pre">
                  <Marked {...restore.out} mode="after" />
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      <dialog ref={dialog}>
        <h2>Your data stays on this computer</h2>
        <ul>
          <li>The page reads your files in this browser. No server receives them.</li>
          <li>The page is not allowed to connect anywhere except this site.</li>
          <li>The AI model downloads only when you click Download, and runs on this computer.</li>
          <li>After the download you can turn off your network. Everything keeps working.</li>
        </ul>
        <button className="pri" onClick={() => dialog.current?.close()}>
          Got it
        </button>
      </dialog>
      <div className={`toast ${toast ? 'on' : ''}`} role="status">
        {toast}
      </div>
    </>
  );

  function job() {
    return !!saved || !!scanned;
  }
}

function Steps({ view, skipModel }: { view: View; skipModel: boolean }) {
  if (view === 'restore') return <nav className="steps" />;
  const order: [View, string][] = [
    ['start', 'Add'],
    ['setup', 'Set up'],
    ['model', 'Model'],
    ['scan', 'Scan'],
    ['review', 'Review'],
    ['save', 'Save'],
  ];
  const at = view === 'done' ? order.length : order.findIndex(([v]) => v === view);
  return (
    <nav className="steps" aria-label="Steps">
      {order.map(([v, label], i) => (
        <span key={v} className={`${i === at ? 'on' : ''} ${i < at ? 'done' : ''} ${v === 'model' && skipModel ? 'off' : ''}`} aria-current={i === at ? 'step' : undefined}>
          <b>{i + 1}</b>
          {label}
        </span>
      ))}
    </nav>
  );
}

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
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M4 11h15l4 4h21v24H4z" fill="none" stroke="currentColor" strokeWidth="2.5" />
      </svg>
      <strong>Drop a folder or files here</strong>
      <span className="mut small">Exports from Jira and Azure DevOps, SharePoint files, Outlook mails. Word, Excel, PowerPoint, PDF, CSV, JSON, text.</span>
      <div className="row center">
        <PickButton folder primary label="Choose folder" onFiles={onFiles} />
        <PickButton label="Choose files" onFiles={onFiles} />
      </div>
    </div>
  );
}

function ModelBox(p: { bytes: number; state: 'none' | 'loading' | 'ready'; progress: Progress; onDownload: () => void; onBasic: () => void }) {
  const dl = p.progress.model;
  const starting = !!p.progress.prepare;
  const { rate, left } = useRate(dl ? 'model' : undefined, dl?.done ?? 0, dl?.total ?? 0);
  const total = dl?.total || p.bytes;
  return (
    <div className="sheet form">
      <div className="row between">
        <strong>Privacy Filter{total ? `, ${mb(total)}` : ''}</strong>
        <span className="mut small">Stored in this browser, downloaded once</span>
      </div>
      <Bar big done={p.state === 'ready' ? 1 : (dl?.done ?? 0)} total={p.state === 'ready' ? 1 : total} />
      {p.state === 'loading' && (
        <div className="stats">
          <div>
            <span className="big">{mb(dl?.done ?? 0)}</span>
            <span className="mut small">of {mb(total)}</span>
          </div>
          <div>
            <span className="big">{rate ? en(rate / 1e6) : '–'}</span>
            <span className="mut small">MB per second</span>
          </div>
          <div>
            <span className="big">{starting ? 'Starting' : left || '–'}</span>
            <span className="mut small">{starting ? 'on the graphics card' : 'left'}</span>
          </div>
        </div>
      )}
      {p.state === 'none' && (
        <div className="row">
          <button className="pri" onClick={p.onDownload}>
            Download {total ? mb(total) : 'the model'}
          </button>
          <button className="link small" onClick={p.onBasic}>
            Use word lists only, no download
          </button>
        </div>
      )}
      {p.state === 'ready' && (
        <div className="okline">
          <span>✓</span>
          <span>
            <strong>Model ready.</strong> You can turn off your network now. Everything keeps working.
          </span>
        </div>
      )}
    </div>
  );
}

function ScanBox({ progress, files, useModel }: { progress: Progress; files: number; useModel: boolean }) {
  const { read, detect: det } = progress;
  const readDone = !!det || (!!read && read.done >= read.total);
  const now = det ?? read;
  const { left } = useRate(det ? 'detect' : 'read', now?.done ?? 0, now?.total ?? 0);
  const tasks: { label: string; state: 'wait' | 'run' | 'ok' | 'off'; detail?: string; done?: number; total?: number }[] = [
    { label: `Read ${en(files)} files and find names in tables, headers and signatures`, state: readDone ? 'ok' : read ? 'run' : 'wait', detail: read && !readDone ? `${en(read.done)} of ${en(read.total)}` : undefined, done: read?.done, total: read?.total },
    useModel
      ? { label: 'Check unknown words with the AI model', state: det ? 'run' : readDone ? 'run' : 'wait', detail: det ? `${en(det.done)} of ${en(det.total)}` : progress.model || progress.prepare || readDone ? 'starting' : undefined, done: det?.done, total: det?.total }
      : { label: 'Check unknown words with the AI model', state: 'off', detail: 'off' },
  ];
  return (
    <div className="narrow">
      <div className="row between">
        <h1>Scanning</h1>
        <span className="mut">{left && `about ${left} left`}</span>
      </div>
      <div className="sheet tasks">
        {tasks.map((t) => (
          <div key={t.label} className={`task ${t.state}`}>
            <span className="st">{t.state === 'ok' ? '✓' : ''}</span>
            <strong>{t.label}</strong>
            <span className="mut small num">{t.detail ?? (t.state === 'wait' ? 'waiting' : '')}</span>
            {t.state === 'run' && t.total ? <Bar done={t.done ?? 0} total={t.total} /> : null}
          </div>
        ))}
      </div>
      {read?.detail && !readDone && <p className="mut small clip">{read.detail}</p>}
      <p className="mut small">Keep this tab open. You can work in other apps meanwhile.</p>
    </div>
  );
}

function Ask({ q, n, total, onAnswer }: { q: Question; n: number; total: number; onAnswer: (d: 'mask' | 'keep') => void }) {
  const isOrg = q.kind === 'org';
  return (
    <div className="sheet ask">
      <span className="small qn">
        Question {n + 1} of {total}
      </span>
      <span className="term">{q.text}</span>
      {q.contexts.slice(0, 2).map((c, i) => (
        <q key={i}>
          {c.text.slice(Math.max(0, c.at - 70), c.at).replace(/^\S*\s/, '')}
          <mark>{c.text.slice(c.at, c.at + q.text.length)}</mark>
          {c.text.slice(c.at + q.text.length, c.at + q.text.length + 70).replace(/\s\S*$/, '')}
        </q>
      ))}
      <span>
        {isOrg ? 'Is this a company?' : 'Is this a person’s name?'} <span className="mut small">{en(q.mentions)} mentions in {en(q.files)} {q.files === 1 ? 'file' : 'files'}</span>
      </span>
      <div className="row">
        <button className="pri" onClick={() => onAnswer('mask')}>
          Yes, mask
        </button>
        <button className="ghost" onClick={() => onAnswer('keep')}>
          No, keep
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

function AddName({ onAdd }: { onAdd: (text: string) => void }) {
  const [text, setText] = useState('');
  return (
    <form
      className="row tight top-gap"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) onAdd(text.trim());
        setText('');
      }}
    >
      <input type="text" aria-label="A name the scan missed" placeholder="Missed a name? Type it here" value={text} onChange={(e) => setText(e.target.value)} />
      <button className="ghost slim" disabled={!text.trim()}>
        Mask it
      </button>
    </form>
  );
}

function Entries({ entries, onDecide }: { entries: Entry[]; onDecide: (key: string, d: 'mask' | 'keep') => void }) {
  const [filter, setFilter] = useState('');
  const shown = entries.filter((e) => !filter || e.text.toLowerCase().includes(filter.toLowerCase()) || e.substitute.toLowerCase().includes(filter.toLowerCase()));
  const kind = { first: 'First name', last: 'Surname', org: 'Company' };
  return (
    <div className="sheet drawer">
      <div className="row between">
        <strong>{en(entries.length)} entries</strong>
        <input type="search" aria-label="Find an entry" placeholder="Find" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Found</th>
              <th>Type</th>
              <th>Becomes</th>
              <th className="num">Mentions</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, 300).map((e) => (
              <tr key={e.key}>
                <td>{e.text}</td>
                <td className="mut">{kind[e.kind]}</td>
                <td>{e.decision === 'keep' ? <span className="mut">kept</span> : e.substitute}</td>
                <td className="num">{en(e.mentions)}</td>
                <td>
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
      {shown.length > 300 && <p className="mut small">Showing 300 of {en(shown.length)}. Use Find to narrow down.</p>}
    </div>
  );
}

function WriteBox({ progress }: { progress: Progress }) {
  const p = progress.write;
  const { rate, left } = useRate(p ? 'write' : undefined, p?.done ?? 0, p?.total ?? 0);
  return (
    <div className="narrow">
      <h1>Saving the masked copy</h1>
      <div className="sheet form">
        <Bar big done={p?.done ?? 0} total={p?.total ?? 1} />
        <div className="stats">
          <div>
            <span className="big">{en(p?.done ?? 0)}</span>
            <span className="mut small">of {en(p?.total ?? 0)} files written and checked</span>
          </div>
          <div>
            <span className="big">{left || '–'}</span>
            <span className="mut small">left</span>
          </div>
          <div>
            <span className="big">{rate ? (rate < 10 ? rate.toFixed(1) : en(rate)) : '–'}</span>
            <span className="mut small">files per second</span>
          </div>
        </div>
        {p?.detail && <span className="small mut clip">Now: {p.detail}</span>}
      </div>
    </div>
  );
}

function Done({ saved, password, onRestore, onAgain }: { saved: Saved; password: boolean; onRestore: () => void; onAgain: () => void }) {
  const [kept, setKept] = useState(!saved.restore);
  const skipped = saved.files.filter((f) => f.status === 'skipped');
  const notes = saved.files.filter((f) => f.status === 'written' && f.issues.some((i) => i.level === 'warn'));
  const by = new Map<string, FileResult[]>();
  for (const f of skipped) by.set(f.reason ?? 'error', [...(by.get(f.reason ?? 'error') ?? []), f]);
  const restoreName = `restore-${today()}.antasar`;
  // the restore file exists only in this tab until it is saved
  useEffect(() => {
    if (kept) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [kept]);
  return (
    <div className="narrow wide">
      <h1>Done. Your masked copy is ready.</h1>
      {saved.restore && (
        <div className={`sheet pad ${kept ? '' : 'ask'}`}>
          <div className="row between">
            <span>
              <strong>{kept ? 'Restore file saved.' : 'Save the restore file now.'}</strong>{' '}
              <span className="mut small">{kept ? `Downloads / ${restoreName}, ${password ? 'with password' : 'no password'}. Keep it apart from the masked copy.` : 'It exists only in this tab. You need it to put real names back into AI answers.'}</span>
            </span>
            <button
              className={kept ? 'ghost slim' : 'pri'}
              onClick={() => {
                download(new Blob([saved.restore!], { type: 'application/octet-stream' }), restoreName);
                setKept(true);
              }}
            >
              {kept ? 'Save again' : 'Save restore file'}
            </button>
          </div>
        </div>
      )}
      <div className="stats">
        <div className="sheet stat">
          <b>{en(saved.summary.written)}</b>
          <span className="mut small">files masked and checked</span>
        </div>
        <div className="sheet stat">
          <b>{en(saved.summary.replacements)}</b>
          <span className="mut small">replacements</span>
        </div>
        <div className="sheet stat">
          <b>{en(skipped.length)}</b>
          <span className="mut small">files not copied</span>
        </div>
      </div>
      <div className="split even">
        <div className="sheet pad">
          <h3>Not copied, and why</h3>
          {!skipped.length && <span className="mut small">Every file was copied.</span>}
          <div className="list">
            {[...by].map(([reason, fs]) => (
              <details key={reason}>
                <summary className="row between small">
                  <span>{REASON[reason] ?? reason}</span>
                  <span className="num">{en(fs.length)}</span>
                </summary>
                <ul className="small mut">
                  {fs.slice(0, 100).map((f) => (
                    <li key={f.path}>
                      {f.path}
                      {f.detail && reason !== 'image' && reason !== 'video' ? `: ${f.detail.slice(0, 140)}` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
            {notes.length > 0 && (
              <details>
                <summary className="row between small">
                  <span>Copied, but look at them</span>
                  <span className="num">{en(notes.length)}</span>
                </summary>
                <ul className="small mut">
                  {notes.slice(0, 100).map((f) => (
                    <li key={f.path}>
                      {f.outPath ?? f.path}: {f.issues.filter((i) => i.level === 'warn').map((i) => i.message).join('; ').slice(0, 200)}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
        <div className="sheet pad">
          <h3>Saved</h3>
          <span className="small">{saved.where}</span>
          <h3 className="top-gap">Good to know</h3>
          <span className="mut small">Office may open these files in Protected View, because a browser wrote them. Pictures inside documents were kept without their photo details; what they show was not checked. Look at a few files before you share the copy.</span>
        </div>
      </div>
      <div className="row">
        <button className="pri" onClick={() => saveReport(saved)}>
          Save report
        </button>
        <button className="ghost" onClick={onRestore}>
          Restore names
        </button>
        <button className="ghost" onClick={onAgain}>
          Mask another folder
        </button>
      </div>
    </div>
  );
}

/**
 * The record of a run for whoever signs off the sharing: how it ran, what it masked, and every file with its
 * outcome. A CSV Excel opens (semicolons, BOM). It holds no real name and no substitute.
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
    row('Names become', st.style === 'realistic' ? 'realistic names' : 'placeholders'),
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
    const note = f.status === 'skipped' ? (REASON[f.reason ?? 'error'] ?? f.reason) : f.issues.filter((i) => i.level === 'warn').map((i) => i.message).join('; ');
    rows.push(row(f.outPath, f.status === 'written' ? 'masked and checked' : 'not copied', note, f.replacements));
  }
  download(new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv' }), `masking-report-${today()}.csv`);
}

function applyAll(text: string, edits: Edit[]): string {
  let out = '';
  let at = 0;
  for (const e of edits) (out += text.slice(at, e.start) + e.text), (at = e.end);
  return out + text.slice(at);
}

function copy(text: string, toast: (s: string) => void) {
  navigator.clipboard.writeText(text).then(
    () => toast('Copied'),
    () => toast('Copying is not allowed here'),
  );
}

/** The ZIP was written to the origin's private storage; the file there streams from disk. */
async function downloadStored(stored: string, name: string) {
  const root = await navigator.storage.getDirectory();
  download(await (await root.getFileHandle(stored)).getFile(), name);
}

export type { ReactNode };
