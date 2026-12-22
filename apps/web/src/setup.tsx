// Home and set up, one page: the files on top (a drop zone, then the chosen files), what the app does below it until
// there is something to set up, then the AI model, the choices and a summary to start from.

import { useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { Progress, Ui } from './App.tsx';
import { about, Bar, canPickFolder, Choice, Cycle, en, Example, explain, filesFromDrop, Icon, mb, Modal, Note, PickButton, Pict, plural, Ready, Recap, Reveal, Spinner, Switch, Tags, useCycle, useFreeSpace, useOnline, WordChips, zipFits, type IconName, type Key } from './parts.tsx';
import type { MaskGroup } from '@antasar/mask-core';
import type { Device, InputFile, Probe } from './protocol.ts';
import { MixBox, mixOf } from './mix.tsx';
import { useKeyCheck } from './restore.tsx';
import { FLAGGED_HINT, tooBig } from './review.tsx';
import { runOn, shown, words, type Settings } from './settings.ts';
import { Benefits, Explain, Maker } from './start.tsx';
import { counts, FileTree } from './tree.tsx';

/**
 * How long a scan takes, measured in headless Chromium on a laptop (fixtures-out/e2e-s7: 1.6 MB in 119 files).
 * Word lists read about 1 MB a second. The AI model, on four threads, starts in 5 s and reads about 1,000
 * characters a second: 2.5 min for that folder, about 10 KB of files a second (15 real project files, 5.6 MB:
 * 6 min). These are rough estimates. The model reads all batches, so large text exports can take much longer.
 */
const estimate = (bytes: number, on?: Device) => 2 + bytes / 1e6 + (on === 'gpu' ? 8 + bytes / 1e5 : on === 'cpu' ? 5 + bytes / 1e4 : 0);

/** The AI model ahead of the scan: being fetched, or why fetching failed. */
export type ModelState = {
  state: 'idle' | 'loading' | 'failed';
  error?: string;
};

export type SetupProps = {
  ui: Ui;
  home: boolean;
  files: InputFile[];
  unpicked: Set<string>;
  /** Files the user's own rules leave out. */
  ruled: Set<string>;
  setUnpicked: (s: Set<string>) => void;
  settings: Settings;
  setSettings: (f: (s: Settings) => Settings) => void;
  probe: Probe | null;
  model: ModelState;
  progress: Progress;
  previous?: Key;
  setPrevious: (k?: Key) => void;
  /** The latest recovery key, kept in this browser. */
  kept?: Key;
  /** Whether the next run continues on it: on unless the user takes the tick off. */
  useKept: boolean;
  setUseKept: (on: boolean) => void;
  onForget: () => void;
  error: ReactNode;
  onFiles: (f: Promise<InputFile[]>) => void;
  onClear: () => void;
  onModel: () => void;
  onRemoveModel: () => void;
  onScan: (output?: FileSystemDirectoryHandle) => void;
};

export function Setup(p: SetupProps) {
  const [output, setOutput] = useState<FileSystemDirectoryHandle>();
  const [details, setDetails] = useState(false);
  // text instead of files: it becomes one file, paste.txt, and takes the same way as any other
  const [pasting, setPasting] = useState(false);
  return (
    <div className="page">
      <h1 tabIndex={-1}>{p.home ? 'Anonymize project files on your device' : 'Configure masking'}</h1>
      {p.error}
      {pasting && !p.files.length ? <PasteBox onFiles={p.onFiles} /> : <FilesBox {...p} onClear={() => { setOutput(undefined); p.onClear(); }} />}
      {p.home ? (
        <>
          <nav className="row links">
            <button className="link" onClick={() => p.ui.dispatch({ type: 'configure' })}>
              Select later
            </button>
            <button className="link" onClick={() => setPasting(!pasting)}>
              {pasting ? 'Select files' : 'Paste text'}
            </button>
          </nav>
          {p.kept && !p.previous && <KeptLine {...p} kept={p.kept} />}
          <Explain onHow={() => p.ui.dispatch({ type: 'how' })} />
          <Benefits />
          <Maker />
        </>
      ) : (
        <>
          <ModelCard {...p} onDetails={() => setDetails(true)} />
          <Remove {...p} />
          <Replace {...p} />
          <Options {...p} output={output} setOutput={setOutput} />
          <Summary {...p} output={output} />
          {details && <ModelDetails {...p} onClose={() => setDetails(false)} />}
        </>
      )}
    </div>
  );
}

/** When a key was saved: the day and month, the year too when it is not this one. */
export const keyDate = (k: Key) => {
  const d = new Date(k.created!);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
};

/** The key of the last batch, kept in this browser, on the home page: a green line with a tick, on by default, so a
 * new batch keeps the replacements of the last one unless the tick is taken off. */
function KeptLine({ kept, useKept, setUseKept, onForget }: SetupProps & { kept: Key }) {
  return (
    <div className={`model-line kept-line ${useKept ? '' : 'off'}`}>
      <label>
        <input type="checkbox" checked={useKept} onChange={(e) => setUseKept(e.target.checked)} />
        <span className="kept-box" aria-hidden="true" />
        Keep replacements from {keyDate(kept)}
      </label>
      <button className="link sm" onClick={onForget}>
        Forget
      </button>
    </div>
  );
}

/**
 * Under How to replace: which earlier replacements the run keeps. A key file chosen here comes first; else the key
 * this browser kept, ticked unless taken off; else a grey box to choose a key file, and without one nothing is kept.
 */
function KeyPick({ ui, previous, setPrevious, kept, useKept, setUseKept, onForget }: SetupProps) {
  useKeyCheck(ui, previous, setPrevious);
  const file = useRef<HTMLInputElement>(null);
  const input = (hidden: boolean) => (
    <input
      ref={file}
      type="file"
      className="sr-only"
      aria-label="Key from an earlier masking"
      {...(hidden && { tabIndex: -1, 'aria-hidden': true })}
      onChange={async (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (f) setPrevious({ name: f.name, bytes: await f.arrayBuffer() });
      }}
    />
  );
  const link = (label: string, onClick: () => void) => (
    <button className="link sm" onClick={onClick}>
      {label}
    </button>
  );
  const other = link('Use another key', () => file.current?.click());
  if (previous) {
    const bad = previous.state === 'invalid';
    const title = bad ? 'This file isn’t a key' : previous.state === 'ok' ? `Keep replacements from ${keyDate(previous)}` : 'Reading the key';
    const text = (
      <>
        <span className={bad ? 'bad' : ''}>{bad ? 'Choose the key you downloaded after masking.' : 'Same names get the same replacements.'}</span> {other}
      </>
    );
    return (
      <div className="choices kept">
        <Choice small pict={['key', 4]} title={title} text={text} checked onChange={() => setPrevious(undefined)} />
        {input(true)}
      </div>
    );
  }
  if (kept)
    return (
      <div className="choices kept">
        <Choice
          small
          pict={['key', 4]}
          title={`Keep replacements from ${keyDate(kept)}`}
          text={
            <>
              Same names get the same replacements. {other} · {link('Forget', onForget)}
            </>
          }
          checked={useKept}
          onChange={setUseKept}
        />
        {input(true)}
      </div>
    );
  return (
    <label className="key-pick">
      <Pict name="key" tint={4} />
      <span>Keep replacements from an earlier masking</span>
      <span className="btn sm">Choose key</span>
      {input(false)}
    </label>
  );
}

function PasteBox({ onFiles }: Pick<SetupProps, 'onFiles'>) {
  const [text, setText] = useState('');
  return (
    <section id="files" className="paste" aria-label="Text">
      <div className="composer">
        <textarea autoFocus aria-label="Text to mask" placeholder="Paste an email, meeting notes, or table" value={text} onChange={(e) => setText(e.target.value)} />
        <div className="composer-bar">
          <button className="btn pri" disabled={!text.trim()} onClick={() => onFiles(Promise.resolve([{ path: 'paste.txt', file: new File([text], 'paste.txt', { type: 'text/plain' }) }]))}>
            Continue
          </button>
        </div>
      </div>
    </section>
  );
}

function FilesBox({ files, unpicked, ruled, setUnpicked, settings, setSettings, onFiles, onClear }: SetupProps) {
  const [over, setOver] = useState(false);
  // a folder being listed: how many files so far. Shown only when listing takes a moment, so a quick pick does not flash
  const [listing, setListing] = useState<number>();
  const run = useRef(0);
  const take = (f: Promise<InputFile[]>) => {
    const me = ++run.current;
    const slow = setTimeout(() => run.current === me && setListing((n) => n ?? 0), 200);
    const end = () => (clearTimeout(slow), run.current === me && setListing(undefined));
    f.then(end, end);
    onFiles(f);
  };
  const count = (n: number) => setListing(n);
  const mix = useMemo(() => mixOf(files, unpicked, ruled), [files, unpicked, ruled]);
  const drop = {
    onDragOver: (e: DragEvent) => (e.preventDefault(), setOver(true)),
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => (e.preventDefault(), setOver(false), take(filesFromDrop(e.dataTransfer, count))),
  };
  if (listing !== undefined)
    return (
      <div id="files" className="drop" aria-busy="true">
        <Spinner />
        <div className="drop-text" role="status">
          <strong>Reading folder</strong>
          <span className="meta block">{listing ? `${plural(listing, 'file', 'files')} found so far` : 'Listing files'}</span>
        </div>
      </div>
    );
  if (!files.length)
    return (
      <div id="files" className={`drop ${over ? 'over' : ''}`} {...drop}>
        <div className="drop-text">
          <strong>Select your files or folder</strong>
          <span className="meta block">Word, Excel, PowerPoint, PDF, Outlook (.msg/.eml), CSV, Jira JSON</span>
        </div>
        <div className="row center">
          <PickButton folder primary label="Choose folder" onFiles={take} onCount={count} />
          <PickButton label="Choose files" onFiles={take} />
        </div>
      </div>
    );
  return (
    <section id="files" className={`files ${over ? 'over' : ''}`} aria-label="Files" {...drop}>
      <header className="row between">
        <div>
          <strong className="files-n">{plural(mix.masked + mix.rest.length, 'file', 'files')} selected</strong>
          {ruled.size > 0 && <span className="meta block">{plural(ruled.size, 'file', 'files')} left out by your rules</span>}
        </div>
        <button className="link sm" onClick={onClear}>
          Change files
        </button>
      </header>
      <MixBox mix={mix} copyRest={settings.copyRest} setCopyRest={(on) => setSettings((s) => ({ ...s, copyRest: on }))} />
      <FileTree files={files} unpicked={unpicked} ruled={ruled} onChange={setUnpicked} />
    </section>
  );
}

/** Memory the browser reports (Chromium only, in GB, rounded down to 0.25 … 8). */
const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;

function ModelCard({ settings, probe, model, progress, onModel, onDetails }: SetupProps & { onDetails: () => void }) {
  const on = runOn(settings, probe);
  const online = useOnline();
  const dl = progress.model;
  let tile: ReactNode = <Pict name="ai" tint={3} />;
  let title: string;
  let text: ReactNode;
  let action: ReactNode = null;
  let state = '';
  const busy = (tint: number) => (
    <span className="pg" data-tint={tint}>
      <Spinner />
    </span>
  );
  if (!probe) {
    tile = busy(5);
    title = 'Checking this computer';
    text = 'Finding the right AI model';
  } else if (!on) {
    // only a site without the model files gets here: the model decides every name and company, so masking can't start
    tile = <Pict name="off" tint={5} />;
    title = 'No AI model on this site';
    text = 'Masking needs it to find names and companies, so it can’t start here.';
  } else if (model.state === 'loading') {
    tile = busy(3);
    const going = dl && dl.done < dl.total;
    title = going ? 'Downloading the AI model' : 'Starting the AI model';
    text = going ? `${mb(dl.done)} of ${mb(dl.total)}` : 'Almost ready';
    state = 'busy';
  } else if (model.state === 'failed') {
    tile = (
      <span className="pg bad">
        <Icon name="warn" size={20} />
      </span>
    );
    // the title says what stopped: no second "The download stopped." underneath
    const why = explain(model.error ?? '').text;
    const download = why.startsWith('The download stopped. ');
    title = download ? 'The download stopped' : 'Local AI couldn’t start';
    text = download ? why.replace('The download stopped. ', '') : why;
    action = (
      <button className="btn sm" onClick={onModel}>
        Try again
      </button>
    );
  } else if (probe[on].cached) {
    tile = <Pict name="ready" tint={2} />;
    title = 'Local AI ready';
    text = 'Detects names in running text. Runs on your device, offline too.';
    state = 'ok';
  } else {
    const bytes = probe[on].bytes;
    const short = probe.free !== undefined && bytes > 0 && probe.free < bytes * 1.1;
    title = 'Download local AI model';
    text = !online
      ? 'You’re offline. Connect once to download it; after that it runs offline.'
      : short
        ? `Needs ${mb(bytes)}. This browser has only ${mb(probe.free!)} free.`
        : on === 'cpu' && memory !== undefined && memory < 4
          ? `This device reports ${memory} GB of memory. The model may not start here, and masking needs it.`
          : `Detects names in running text. ${bytes ? `${mb(bytes)}, one-time` : 'One-time download'}, runs locally.`;
    action = (
      <button className="btn pri sm" disabled={!online} onClick={onModel}>
        Download
      </button>
    );
  }
  // ready, the setup folds into one line under the files: nothing left to do there
  const ready = state === 'ok';
  return (
    <div className="model-fold" aria-live="polite">
      <Reveal open={!ready}>
        <section className="sect">
          <h2>Set up local AI</h2>
          <div className={`model ${state}`}>
            {tile}
            <div className="grow">
              <strong>{title}</strong>
              <span className="meta block">
                {text}{' '}
                {probe && (
                  <button className="link sm" onClick={onDetails}>
                    Details
                  </button>
                )}
              </span>
              {model.state === 'loading' && dl && dl.done < dl.total && <Bar done={dl.done} total={dl.total} label="AI model download" />}
            </div>
            {action}
          </div>
        </section>
      </Reveal>
      <Reveal open={ready}>
        <p className="model-line">
          <span className="ok-dot">
            <Icon name="check" size={14} />
          </span>
          Local AI ready (runs offline).
          <button className="link sm" onClick={onDetails}>
            Details
          </button>
        </p>
      </Reveal>
    </div>
  );
}

function Remove({ ui, settings, setSettings }: SetupProps) {
  const g = settings.groups;
  const set = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }));
  const groups = (patch: Partial<Settings['groups']>) => setSettings((s) => ({ ...s, groups: { ...s.groups, ...patch } }));
  const one = (k: keyof Settings['groups']) => ({ checked: g[k], onChange: (on: boolean) => groups({ [k]: on }) });
  return (
    <section className="sect">
      <div className="sect-head">
        <h2>What to remove</h2>
        <button className="link sm" onClick={() => ui.dispatch({ type: 'how' })}>
          What to expect
        </button>
      </div>
      {/* one tick per kind of data the masking tells apart */}
      <div className="choices">
        <Choice small pict={['person', 1]} title="People, emails & phones" badge="Recommended" {...one('person')} />
        <Choice small pict={['bank', 1]} title="IBANs, IDs & passwords" badge="Recommended" {...one('ids')} />
        <Choice small pict={['company', 4]} title="Companies" {...one('org')} />
        <Choice small pict={['address', 4]} title="Street addresses" {...one('address')} />
        <Choice small pict={['amount', 2]} title="Round financial amounts" {...one('amount')} />
        <Choice small pict={['words', 3]} title="Custom words to mask" checked={settings.hideOn} onChange={(on) => set({ hideOn: on })}>
          <WordChips label="Words to hide" placeholder="Project or code name, then Enter" value={settings.hide} onChange={(hide) => set({ hide })} />
        </Choice>
      </div>
    </section>
  );
}

/** Each way to replace, shown on a name, a company and an address in turn. */
const SAMPLES: [MaskGroup, string, string, string][] = [
  ['person', 'Max Müller', 'Jonas Becker', 'Person_001'],
  ['org', 'Helix GmbH', 'Corvana GmbH', 'Org_001'],
  ['address', 'Leopoldstraße 12', 'Lindenweg 7', 'Address_001'],
];

function Replace(p: SetupProps) {
  const { settings, setSettings } = p;
  const at = useCycle(SAMPLES.length);
  const [kind, was, real, ph] = SAMPLES[at]!;
  const style = (v: Settings['style']) => () => setSettings((s) => ({ ...s, style: v }));
  return (
    <section className="sect">
      <h2>How to replace</h2>
      <div className="choices">
        <Choice type="radio" name="style" pict={['realistic', 1]} title="Realistic names" text={<Cycle at={at}>{<Example was={was} now={shown(settings, kind, real)} />}</Cycle>} checked={settings.style === 'realistic'} onChange={style('realistic')} />
        <Choice type="radio" name="style" pict={['placeholder', 5]} title="Placeholders" text={<Cycle at={at}>{<Example was={was} now={shown(settings, kind, ph)} />}</Cycle>} checked={settings.style === 'placeholder'} onChange={style('placeholder')} />
      </div>
      <KeyPick {...p} />
    </section>
  );
}

function Options({ ui, files, ruled, settings, setSettings, output, setOutput }: SetupProps & { output?: FileSystemDirectoryHandle; setOutput: (folder?: FileSystemDirectoryHandle) => void }) {
  const chooseOutput = async () => {
    try {
      const picker = window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> };
      setOutput(await picker.showDirectoryPicker({ mode: 'readwrite', id: 'masked' }));
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') ui.fail(e);
    }
  };
  const set = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }));
  return (
    <section className="sect">
      <h2>More options</h2>
      <div className="switches">
        <Switch label="Bracket replacements [[ ]]" hint="Wraps replacements in [[ ]] so AI preserves them for accurate restore." checked={settings.markStandIns} onChange={(on) => set({ markStandIns: on })} />
        <Switch label="Keep specific words" hint="Never mask these terms, such as your own company name or product names like SAP or Jira." checked={settings.keepOn} onChange={(on) => set({ keepOn: on })}>
          <WordChips label="Words to skip" placeholder="Your company name, SAP, Jira, then Enter" value={settings.keep} onChange={(keep) => set({ keep })} />
        </Switch>
        <Switch label="Exclude files" hint="Skip by extension (.pdf), folder (Drafts/), or name. Media files always stay out." checked={settings.skipOn} onChange={(on) => set({ skipOn: on })}>
          <WordChips label="Files to leave out" placeholder="Type .pdf, a folder such as Drafts/, or a name, then Enter" value={settings.skip} onChange={(skip) => set({ skip })} />
          {files.length > 0 && words(settings.skip).length > 0 && <p className="meta">{ruled.size ? `${plural(ruled.size, 'file', 'files')} left out. See the list above.` : 'No file matches.'}</p>}
        </Switch>
        <Switch label="Remove embedded images" hint="Blank PNG, JPEG and GIF images in Office documents, email attachments and ZIP files. Exclude files with other detected pictures, including PDFs with images. Turn off to keep unchecked images." checked={settings.dropPictures} onChange={(on) => set({ dropPictures: on })} />
        <Switch label="Save flagged files too" hint={FLAGGED_HINT} checked={settings.saveFlagged} onChange={(on) => set({ saveFlagged: on })} />
        {canPickFolder && (
          <Switch label="Save automatically" hint="Choose a folder to save the masked copy without pausing for review. Your originals stay untouched." checked={!!output} onChange={(on) => on ? void chooseOutput() : setOutput(undefined)}>
            {output && (
              <div className="row">
                <Icon name="folder" />
                <span className="clip grow" title={output.name}>{output.name}</span>
                <button className="link" onClick={chooseOutput}>Change folder</button>
              </div>
            )}
          </Switch>
        )}
      </div>
    </section>
  );
}

/** Every kind of data the settings remove, one chip each; your own words as they are. */
function removes(s: Settings): string[] {
  const g = s.groups;
  return [
    ...(g.person ? ['Names', 'Emails', 'Phone numbers'] : []),
    ...(g.ids ? ['IBANs', 'IDs', 'Passwords'] : []),
    ...(g.org ? ['Companies'] : []),
    ...(g.address ? ['Addresses'] : []),
    ...(g.amount ? ['Amounts'] : []),
    ...(s.hideOn ? words(s.hide).map((w) => `“${w}”`) : []),
  ];
}

function Summary({ files, unpicked, ruled, settings, probe, previous, kept, useKept, onScan, output }: SetupProps & { output?: FileSystemDirectoryHandle }) {
  // counted when the files, a tick or a rule change, not on every other setting
  const c = useMemo(() => counts(files, unpicked, ruled), [files, unpicked, ruled]);
  const mix = useMemo(() => mixOf(files, unpicked, ruled), [files, unpicked, ruled]);
  const rest = mix.rest.length;
  const bytes = c.bytes;
  const on = runOn(settings, probe);
  // ?ai=off turns the model off for tests; otherwise no model means no masking
  const noModel = settings.ai && !!probe && !on;
  const fresh = on && probe && !probe[on].cached;
  const ai = !probe ? 'Checking this computer' : !on ? 'Not on this site' : fresh ? (probe[on].bytes ? `Downloads first, ${mb(probe[on].bytes)}` : 'Downloads first') : <Ready>Ready</Ready>;
  const gone = removes(settings);
  // Firefox and Safari save only a ZIP: say before a scan of hours that this copy can't be saved here
  const free = useFreeSpace();
  const stuck = c.read > 0 && !canPickFolder && !zipFits(bytes, free);
  const secs = estimate(bytes, on);
  const disabled = !probe || noModel || !c.read || stuck || (!!previous && previous.state !== 'ok');
  return (
    <section className="ending" aria-label="Summary">
      <div className="summary">
        <h2>Summary</h2>
        <Recap
          rows={[
            [
              'Files',
              files.length ? (
                <>
                  {plural(mix.masked, 'file', 'files')} to mask
                  {rest > 0 && (settings.copyRest ? `, ${en(rest)} included unmasked` : `, ${en(rest)} left out`)}
                  {settings.dropPictures && <span className="meta block">Embedded images are blanked. Files with other pictures, such as PDF logos, are left out.</span>}
                  {(settings.groups.person || settings.groups.ids) && <span className="meta block">SharePoint and OneDrive links won’t open the originals.</span>}
                </>
              ) : (
                'None yet'
              ),
            ],
            ['Masks', gone.length ? <Tags list={gone} /> : 'Nothing'],
            [
              'Style',
              <>
                {settings.style === 'realistic' ? 'Realistic names' : 'Placeholders'}
                <Example was="Max Müller" now={settings.style === 'realistic' ? shown(settings, 'person', 'Jonas Becker') : shown(settings, 'person', 'Person_001')} />
                {(previous || (kept && useKept)) && <span className="meta block">Same replacements as {previous ? 'your recovery key' : keyDate(kept!)}</span>}
              </>,
            ],
            ['Local AI', <>{ai}{on && <span className="meta block">{on === 'gpu' ? 'GPU · FP16' : 'CPU · INT8'} for the whole folder</span>}</>],
            ...(output ? ([['Save to', <><bdi>{output.name}</bdi><span className="meta">New subfolder, without review</span></>]] as [string, ReactNode][]) : []),
            ...(c.read ? ([['Est. time', `${about(secs).replace(/^a/, 'A')}${fresh ? ', after the download' : ''}`]] as [string, string][]) : []),
          ]}
        />
        {bytes >= 1e9 && !stuck && <Note tone="watch">Make cloud files available offline before starting. Large text exports can take hours or days. Keep this tab open and save to a new local folder with enough free space.</Note>}
        {stuck && <Note tone="risk">{tooBig(bytes)}</Note>}
        <p className="meta">Processed locally. Nothing is uploaded.</p>
      </div>
      <div className="go">
        {files.length ? (
          <button className="btn pri big" disabled={disabled} onClick={() => onScan(output)}>
            {output ? 'Mask and save' : 'Start masking'}
          </button>
        ) : (
          <button className="btn pri big" onClick={() => document.getElementById('files')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>
            Choose files
          </button>
        )}
      </div>
    </section>
  );
}

/** What the AI model is for, where it runs, what it downloads, and a way to remove it again. */
function ModelDetails({ settings, setSettings, probe, model, onRemoveModel, onClose }: SetupProps & { onClose: () => void }) {
  if (!probe) return null;
  const on = runOn(settings, probe);
  const gpu = probe.graphics.ok && !probe.gpu.missing;
  const none = probe.cpu.missing && probe.gpu.missing;
  const size = probe[on ?? (gpu ? 'gpu' : 'cpu')].bytes;
  const stored = (probe.cpu.cached ? probe.cpu.bytes : 0) + (probe.gpu.cached ? probe.gpu.bytes : 0);
  // masking without the model misses too much: it runs on one or the other, never off
  const ways = (
    [
      ['gpu', 'GPU (faster)', 'sparkle'],
      ['cpu', 'CPU', 'laptop'],
    ] as [Device, string, IconName][]
  ).filter(([v]) => v !== 'gpu' || gpu);
  return (
    <Modal title="AI model" onClose={onClose}>
      <ul className="points">
        <li>
          <Icon name="user" />
          <p>
            <strong>Catches names in prose.</strong> Detects people and companies inside sentences.
          </p>
        </li>
        <li>
          <Icon name="laptop" />
          <p>
            <strong>100% on your device.</strong> Runs in your browser with zero uploads.
          </p>
        </li>
        <li>
          <Icon name="download" />
          <p>
            <strong>One-time download{size ? ` (${mb(size)})` : ''}.</strong> Cached in your browser for offline use.
          </p>
        </li>
      </ul>
      {!none && ways.length > 1 && (
        <div className="field">
          <span>Hardware</span>
          <div className="choices" role="radiogroup" aria-label="Where the AI model runs">
            {ways.map(([v, title, icon]) => (
              <Choice key={v} small type="radio" name="runs-on" icon={icon} title={title} checked={on === v} onChange={() => setSettings((s) => ({ ...s, ai: true, device: v }))} />
            ))}
          </div>
        </div>
      )}
      {stored > 0 && (
        <div className="stored">
          <span>
            Stored in this browser: <strong>{mb(stored)}</strong>
          </span>
          <button className="btn sm" disabled={model.state === 'loading'} onClick={() => (onRemoveModel(), onClose())}>
            Remove
          </button>
        </div>
      )}
    </Modal>
  );
}
