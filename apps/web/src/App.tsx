import { useEffect, useRef, useState } from 'react';
import type { FileResult, Question } from '@antasar/mask-core';
import type { Device, FromWorker, InputFile, Phase, Summary, ToWorker } from './protocol.ts';

type Screen = 'choose' | 'working' | 'check' | 'save' | 'done' | 'paste' | 'unmask';

const PHASE_LABEL: Record<Phase, string> = {
  data: 'Loading word lists',
  model: 'Downloading the name model (once)',
  prepare: 'Starting the name model',
  read: 'Reading files',
  detect: 'Finding names',
  write: 'Writing the masked copy',
};

const REASON: Record<string, string> = {
  image: 'Pictures are not checked',
  video: 'Audio and video are not checked',
  unsupported: 'Format not supported',
  'too-large': 'Too large',
  encrypted: 'Password protected',
  macros: 'Contains macros',
  scanned: 'Scanned PDF without text',
  unsafe: 'Could not be masked safely',
  error: 'Could not be read',
};

const canPickFolder = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
// ?device=wasm or ?device=webgpu forces where the model runs (for testing)
const device = (new URLSearchParams(location.search).get('device') ?? 'auto') as Device;
const threads = Number(new URLSearchParams(location.search).get('threads')) || undefined;

export function App() {
  const worker = useRef<Worker | null>(null);
  const [screen, setScreen] = useState<Screen>('choose');
  const [files, setFiles] = useState<InputFile[]>([]);
  const [words, setWords] = useState('');
  const [useModel, setUseModel] = useState(true);
  const [progress, setProgress] = useState<{ phase: Phase; done: number; total: number; detail?: string } | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [answers, setAnswers] = useState<Record<string, 'mask' | 'keep'>>({});
  const [skipped, setSkipped] = useState<FileResult[]>([]);
  const [examples, setExamples] = useState<{ before: string; after: string }[]>([]);
  const [error, setError] = useState('');
  const [password, setPassword] = useState('');
  const [restoreSaved, setRestoreSaved] = useState(false);
  const [pasteIn, setPasteIn] = useState('');
  const [pasteOut, setPasteOut] = useState('');
  const [restoreBytes, setRestoreBytes] = useState<ArrayBuffer | null>(null);
  const [runsOn, setRunsOn] = useState('');

  const send = (m: ToWorker) => worker.current!.postMessage(m);

  useEffect(() => {
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === 'progress') setProgress({ phase: m.phase, done: m.done, total: m.total, detail: m.detail });
      else if (m.type === 'model') setRunsOn(m.device === 'webgpu' ? 'graphics card' : 'none');
      else if (m.type === 'scanned') {
        setSummary(m.summary);
        setQuestions(m.questions);
        setSkipped(m.skipped);
        setExamples(m.examples);
        setScreen('check');
      } else if (m.type === 'written') {
        setSummary(m.summary);
        setSkipped(m.files.filter((f) => f.status === 'skipped'));
        if (m.zipFile) void downloadStored(m.zipFile, 'masked.zip');
        else if (m.zip) download(new Blob([m.zip], { type: 'application/zip' }), 'masked.zip');
        setScreen('done');
      } else if (m.type === 'restore') {
        download(new Blob([m.bytes], { type: 'application/json' }), `restore-${new Date().toISOString().slice(0, 10)}.antasar-restore.json`);
        setRestoreSaved(true);
      } else if (m.type === 'pasted') {
        setPasteOut(m.text);
        setSummary(m.summary);
        setScreen('paste');
      } else if (m.type === 'unmasked') setPasteOut(m.text);
      else if (m.type === 'error') {
        setError(m.message);
        setScreen((s) => (s === 'working' ? 'choose' : s));
      }
    };
    return () => w.terminate();
  }, []);

  const options = () => ({ customWords: words.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean), detection: useModel ? ('thorough' as const) : ('basic' as const) });

  const start = (list: InputFile[]) => {
    if (!list.length) return;
    setFiles(list);
    setError('');
    setScreen('working');
    send({ type: 'scan', files: list, options: options(), useModel, device, threads });
  };

  const answer = (key: string, decision: 'mask' | 'keep') => {
    setAnswers((a) => ({ ...a, [key]: decision }));
    send({ type: 'answer', key, decision });
  };

  const writeTo = async (pick: boolean) => {
    let out: FileSystemDirectoryHandle | undefined;
    if (pick) {
      try {
        out = await (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: 'readwrite' });
      } catch {
        return;
      }
    }
    setScreen('working');
    send({ type: 'write', out });
  };

  return (
    <main>
      <header>
        <span className="brand">antasar Mask</span>
        <Steps screen={screen} />
      </header>

      {error && <p className="error">{error}</p>}

      {screen === 'choose' && (
        <section>
          <h1>Mask a folder before you share it</h1>
          <p className="lead">Names, companies, contact details and IDs are replaced with realistic substitutes. Your files stay on this computer.</p>
          <div className="row">
            <FolderButton onFiles={start} />
            <FileButton onFiles={start} />
          </div>
          <label className="field">
            Also mask these words <span className="hint">project codenames, separated by commas</span>
            <input value={words} onChange={(e) => setWords(e.target.value)} placeholder="Phoenix, Atlas" />
          </label>
          <label className="check">
            <input type="checkbox" checked={useModel} onChange={(e) => setUseModel(e.target.checked)} /> Thorough: also find names no list knows (downloads 0.8 GB once)
          </label>
          <p className="links">
            <button className="link" onClick={() => setScreen('paste')}>Paste text instead</button>
            <button className="link" onClick={() => setScreen('unmask')}>Put names back</button>
          </p>
        </section>
      )}

      {screen === 'working' && progress && (
        <section>
          <h1>{PHASE_LABEL[progress.phase]}</h1>
          <Bar done={progress.done} total={progress.total} />
          <p className="hint">
            {progress.phase === 'model' ? `${mb(progress.done)} of ${mb(progress.total)}` : `${progress.done} of ${progress.total}`}
            {progress.detail ? `: ${progress.detail}` : ''}
          </p>
          {runsOn === 'graphics card' && <p className="hint">The name model runs on this computer's graphics card.</p>}
        </section>
      )}

      {screen === 'check' && summary && (
        <section>
          <h1>
            Found {summary.people} {summary.people === 1 ? 'person' : 'people'} and {summary.companies} {summary.companies === 1 ? 'company' : 'companies'}
          </h1>
          <p className="lead">{literalLine(summary)}</p>
          {runsOn === 'none' && (
            <p className="note">This browser cannot run the name model, so names were found with word lists and patterns only. Check the result, or use Chrome or Edge.</p>
          )}
          {examples.length > 0 && (
            <div className="examples">
              {examples.map((x, i) => (
                <div key={i} className="example">
                  <div className="before">{x.before}</div>
                  <div className="after">{x.after}</div>
                </div>
              ))}
            </div>
          )}
          {questions.length > 0 && (
            <>
              <h2>Are these names? Unanswered ones are masked.</h2>
              <ul className="questions">
                {questions.map((q) => (
                  <li key={q.key}>
                    <strong>{q.text}</strong> <span className="hint">{q.mentions}× in {q.files} files</span>
                    {q.contexts[0] && <div className="context">…{snippet(q.contexts[0].text, q.contexts[0].at, q.text.length)}…</div>}
                    <div className="row">
                      <button className={answers[q.key] !== 'keep' ? 'on' : ''} onClick={() => answer(q.key, 'mask')}>Mask</button>
                      <button className={answers[q.key] === 'keep' ? 'on' : ''} onClick={() => answer(q.key, 'keep')}>Keep</button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
          <Skipped list={skipped} />
          <div className="row">
            <button className="primary" onClick={() => setScreen('save')}>Continue</button>
          </div>
        </section>
      )}

      {screen === 'save' && (
        <section>
          <h1>Save the masked copy</h1>
          <p className="lead">{files.length - skipped.length} files will be written with the same folders. Your originals are not changed.</p>
          <div className="row">
            {canPickFolder && <button className="primary" onClick={() => writeTo(true)}>Choose a folder</button>}
            <button className={canPickFolder ? '' : 'primary'} onClick={() => writeTo(false)}>Download as ZIP</button>
          </div>
        </section>
      )}

      {screen === 'done' && summary && (
        <section>
          <h1>Done: {summary.written} files masked</h1>
          <p className="lead">{summary.replacements} replacements. Every file was checked again after writing.</p>
          <RestoreBox password={password} setPassword={setPassword} saved={restoreSaved} onSave={() => send({ type: 'restore-file', password })} />
          <Skipped list={skipped} />
          <div className="row">
            <button onClick={() => location.reload()}>Mask another folder</button>
          </div>
        </section>
      )}

      {screen === 'paste' && (
        <section>
          <h1>Mask pasted text</h1>
          <textarea value={pasteIn} onChange={(e) => setPasteIn(e.target.value)} placeholder="Paste an email, notes or a table" rows={8} />
          <div className="row">
            <button className="primary" disabled={!pasteIn.trim()} onClick={() => (setScreen('working'), send({ type: 'paste', text: pasteIn, options: options(), useModel, device, threads }))}>
              Mask
            </button>
            <button className="link" onClick={() => setScreen('choose')}>Back</button>
          </div>
          {pasteOut && (
            <>
              <textarea readOnly value={pasteOut} rows={8} />
              <div className="row">
                <button onClick={() => navigator.clipboard.writeText(pasteOut)}>Copy</button>
              </div>
              <RestoreBox password={password} setPassword={setPassword} saved={restoreSaved} onSave={() => send({ type: 'restore-file', password })} />
            </>
          )}
        </section>
      )}

      {screen === 'unmask' && (
        <section>
          <h1>Put the real names back</h1>
          <p className="lead">For text written from masked files, such as an AI's answer.</p>
          <label className="field">
            Restore file
            <input type="file" accept=".json" onChange={async (e) => setRestoreBytes((await e.target.files?.[0]?.arrayBuffer()) ?? null)} />
          </label>
          <label className="field">
            Password <span className="hint">if you set one</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <textarea value={pasteIn} onChange={(e) => setPasteIn(e.target.value)} placeholder="Paste the text" rows={8} />
          <div className="row">
            <button className="primary" disabled={!restoreBytes || !pasteIn.trim()} onClick={() => send({ type: 'unmask', restore: restoreBytes!.slice(0), password, text: pasteIn })}>
              Put names back
            </button>
            <button className="link" onClick={() => setScreen('choose')}>Back</button>
          </div>
          {pasteOut && <textarea readOnly value={pasteOut} rows={8} />}
        </section>
      )}
    </main>
  );
}

function Steps({ screen }: { screen: Screen }) {
  const order = ['choose', 'check', 'save', 'done'];
  const at = screen === 'working' ? -1 : order.indexOf(screen);
  if (screen === 'paste' || screen === 'unmask') return null;
  return (
    <ol className="steps">
      {['Choose', 'Check', 'Save'].map((s, i) => (
        <li key={s} className={i === at || (at === 3 && i === 2) ? 'now' : i < at ? 'past' : ''}>
          {s}
        </li>
      ))}
    </ol>
  );
}

function FolderButton({ onFiles }: { onFiles: (f: InputFile[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.setAttribute('webkitdirectory', '');
  }, []);
  return (
    <label className="button primary">
      Choose a folder
      <input
        ref={ref}
        type="file"
        multiple
        hidden
        data-testid="folder-input"
        onChange={(e) => onFiles([...(e.target.files ?? [])].map((file) => ({ path: (file as File & { webkitRelativePath: string }).webkitRelativePath || file.name, file })))}
      />
    </label>
  );
}

function FileButton({ onFiles }: { onFiles: (f: InputFile[]) => void }) {
  return (
    <label className="button">
      Choose files
      <input type="file" multiple hidden data-testid="files-input" onChange={(e) => onFiles([...(e.target.files ?? [])].map((file) => ({ path: file.name, file })))} />
    </label>
  );
}

function RestoreBox(p: { password: string; setPassword: (s: string) => void; saved: boolean; onSave: () => void }) {
  return (
    <div className="box">
      <h2>Restore file</h2>
      <p className="hint">Lists which substitute stands for which real name. Keep it apart from the masked copy; with a password it is encrypted.</p>
      <div className="row">
        <input type="password" placeholder="Password (optional)" value={p.password} onChange={(e) => p.setPassword(e.target.value)} />
        <button onClick={p.onSave}>{p.saved ? 'Download again' : 'Download restore file'}</button>
      </div>
    </div>
  );
}

function Skipped({ list }: { list: FileResult[] }) {
  if (!list.length) return null;
  const by = new Map<string, FileResult[]>();
  for (const f of list) by.set(f.reason ?? 'error', [...(by.get(f.reason ?? 'error') ?? []), f]);
  return (
    <details className="skipped">
      <summary>
        {list.length} {list.length === 1 ? 'file is' : 'files are'} not copied
      </summary>
      {[...by].map(([reason, fs]) => (
        <div key={reason}>
          <h3>
            {REASON[reason] ?? reason} ({fs.length})
          </h3>
          <ul>
            {fs.slice(0, 50).map((f) => (
              <li key={f.path}>
                {f.path}
                {f.detail && <span className="hint"> {f.detail.slice(0, 120)}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </details>
  );
}

function Bar({ done, total }: { done: number; total: number }) {
  return (
    <div className="bar">
      <div style={{ width: `${total ? Math.min(100, (100 * done) / total) : 0}%` }} />
    </div>
  );
}

function literalLine(s: Summary): string {
  const l = s.literals;
  const parts = [
    l.email && `${l.email} email addresses`,
    l.phone && `${l.phone} phone numbers`,
    l.address && `${l.address} street addresses`,
    l.iban && `${l.iban} IBANs`,
    l.id && `${l.id} IDs`,
  ].filter(Boolean);
  return parts.length ? `Also ${parts.join(', ')}.` : '';
}

function snippet(text: string, at: number, len: number): string {
  return text.slice(Math.max(0, at - 50), at + len + 50).replace(/\s+/g, ' ');
}

function mb(n: number): string {
  return `${Math.round(n / 1e6)} MB`;
}

/** The ZIP was written to the origin's private storage; the file there streams from disk. */
async function downloadStored(stored: string, name: string) {
  const root = await navigator.storage.getDirectory();
  download(await (await root.getFileHandle(stored)).getFile(), name);
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
