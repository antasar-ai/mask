// The first screen: what the app does, in one example; drop a folder; or paste a text.

import { useState, type ReactNode } from 'react';
import type { Edit } from '@antasar/mask-core';
import type { Progress, Ui } from './App.tsx';
import { AddName, changed } from './check.tsx';
import { applied, Bar, filesFromDrop, Head, Icon, Marked, mb, Note, PickButton, Result, Spinner, useReveal } from './parts.tsx';
import type { FromWorker, InputFile, Probe } from './protocol.ts';
import { jobOptions, prompt, runOn, shown, type Settings } from './settings.ts';

const GUIDE: [string, string[]][] = [
  ['Jira', ['Open the issue search with your filter.', 'Export › Export Excel CSV (all fields).', 'Put the file in a folder, then drop the folder here.']],
  ['Azure DevOps', ['Open a query with the work items.', 'More actions (⋯) › Export to CSV.', 'Put the file in a folder, then drop the folder here.']],
  ['Outlook', ['Make a new folder on your desktop.', 'Drag the mails into it. Each becomes a .msg file.', 'Drop the folder here.']],
];

/** One sentence before and after, as the masker writes it: a marked name, an .example address, a tag for the phone. */
const EXAMPLE = 'Max Müller (max.mueller@helix.de, +49 89 123456-78) owns the rollout.';
const exampleEdits = (s: Settings): Edit[] =>
  [
    ['Max Müller', shown(s, 'person', 'Jonas Becker')],
    ['max.mueller@helix.de', 'jonas.becker@corvana.example'],
    ['+49 89 123456-78', '[phone]'],
  ].map(([a, b]) => ({ start: EXAMPLE.indexOf(a!), end: EXAMPLE.indexOf(a!) + a!.length, text: b!, group: 'person' }));

export function Start({ ui, settings, probe, progress, error, onFiles }: { ui: Ui; settings: Settings; probe: Probe | null; progress: Progress; error: ReactNode; onFiles: (f: Promise<InputFile[]>) => void }) {
  const [open, setOpen] = useState<'' | 'paste' | 'guide'>('');
  const edits = exampleEdits(settings);
  const toggle = (what: 'paste' | 'guide') => setOpen(open === what ? '' : what);
  const guide = useReveal<HTMLDivElement>(open === 'guide');
  return (
    <div className="col">
      <Head
        title="Mask names before you share project files"
        lead="The app finds names, emails and phone numbers and swaps them for made-up ones. You get a copy to share. A small key file lets you swap the real names back later."
      />
      <dl className="example">
        <dt className="meta">Before</dt>
        <dd>
          <Marked text={EXAMPLE} edits={edits} mode="before" />
        </dd>
        <dt className="meta">After</dt>
        <dd>
          <Marked text={EXAMPLE} edits={edits} mode="after" />
        </dd>
      </dl>
      {error}
      <Drop onFiles={onFiles} />
      <nav className="links">
        <button className="link" aria-expanded={open === 'paste'} onClick={() => toggle('paste')}>
          Paste text instead
        </button>
        <button className="link" onClick={() => ui.dispatch({ type: 'restore' })}>
          Put real names back (needs your key file)
        </button>
        <button className="link" aria-expanded={open === 'guide'} onClick={() => toggle('guide')}>
          How to export from Jira, Azure DevOps or Outlook
        </button>
      </nav>
      {open === 'guide' && (
        <div className="guide" ref={guide}>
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
      {open === 'paste' && <Paste ui={ui} settings={settings} probe={probe} progress={progress} />}
    </div>
  );
}

function Drop({ onFiles }: { onFiles: (f: Promise<InputFile[]>) => void }) {
  const [over, setOver] = useState(false);
  return (
    <div
      className={`drop ${over ? 'over' : ''}`}
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        onFiles(filesFromDrop(e.dataTransfer));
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

type Pasted = Extract<FromWorker, { type: 'pasted' }> & { text: string };

/** Paste mode: one text masked with the same settings as a folder, and the AI's answer put back while the tab is open. */
function Paste({ ui, settings, probe, progress }: { ui: Ui; settings: Settings; probe: Probe | null; progress: Progress }) {
  const [text, setText] = useState('');
  const [names, setNames] = useState<string[]>([]);
  const [out, setOut] = useState<Pasted | null>(null);
  const [mode, setMode] = useState<'before' | 'after'>('after');
  const [answer, setAnswer] = useState('');
  const [back, setBack] = useState<{ text: string; edits: Edit[] } | null>(null);
  const [busy, setBusy] = useState<'' | 'mask' | 'back'>('');
  const device = runOn(settings, probe);
  const model = !!device;
  const mask = async (add: string[]) => {
    ui.toast(''); // new work: an earlier Start over can no longer be undone
    ui.dispatch({ type: 'dismiss' });
    setBusy('mask');
    try {
      const r = await ui.call({ type: 'paste', text, options: jobOptions(settings, !model), device: device ?? 'cpu', add });
      setNames(add);
      setOut({ ...r, text });
      setBack(null);
      return r;
    } catch (e) {
      ui.fail(e);
    } finally {
      setBusy('');
    }
  };
  const dl = progress.model;
  const masked = out && out.edits.length > 0;
  const result = useReveal<HTMLDivElement>(out);
  const restored = useReveal<HTMLDivElement>(back);
  return (
    <div className="stack">
      <div className="composer">
        <textarea autoFocus aria-label="Text to mask" placeholder="Paste an email, notes or a table" value={text} onChange={(e) => (setText(e.target.value), setOut(null))} />
        <div className="composer-bar">
          <span className="meta">{busy === 'mask' && dl && !progress.prepare ? `Downloading the AI model, once: ${mb(dl.done)} of ${mb(dl.total)}` : device && probe && !probe[device].cached ? `The first time, the AI model downloads (${mb(probe[device].bytes)}).` : ''}</span>
          <button className="btn pri" disabled={!text.trim() || !!busy} onClick={() => mask(names)}>
            {busy === 'mask' && <Spinner />}
            Mask text
          </button>
        </div>
        {busy === 'mask' && dl && !progress.prepare && <Bar done={dl.done} total={dl.total} label="AI model download" />}
      </div>
      {out && (
        <>
          {!out.usedModel && (
            <Note tone="watch">
              The AI model did not run, so names inside sentences can be missed. Read the result before you share it.
              {out.modelError && <span className="meta block">{out.modelError}</span>}
            </Note>
          )}
          <div ref={result}>
          <Result title={masked ? `What changed: ${changed(out.overview)}` : 'Nothing to mask was found'} text={out.text} edits={out.edits} mode={mode} onMode={setMode} onCopy={() => ui.copy(applied(out.text, out.edits))}>
            <footer className="result-foot">
              <AddName where="this text" disabled={!!busy} onAdd={async (t) => (await mask([...names, ...t]))?.added.slice(names.length) ?? []} />
              {masked && (
                <div className="row between">
                  <span className="meta">Send it with this sentence, so the AI keeps the stand-ins unchanged.</span>
                  <button className="btn outline sm" onClick={() => ui.copy(prompt(out.edits.some((e) => e.text.startsWith('[['))), 'Sentence copied. Paste it into the AI chat.')}>
                    <Icon name="copy" size={14} />
                    Copy the sentence
                  </button>
                </div>
              )}
            </footer>
          </Result>
          </div>
          {masked && (
            <div className="composer">
              <textarea aria-label="AI answer" placeholder="Then paste the AI’s answer here to get the real names back" value={answer} onChange={(e) => (setAnswer(e.target.value), setBack(null))} />
              <div className="composer-bar">
                <span className="meta">This works while this tab stays open.</span>
                <button
                  className="btn pri"
                  disabled={!answer.trim() || !!busy}
                  onClick={async () => {
                    setBusy('back');
                    await ui.call({ type: 'unmask', text: answer }).then((r) => setBack({ text: answer, edits: r.edits }), ui.fail);
                    setBusy('');
                  }}
                >
                  {busy === 'back' && <Spinner />}
                  Put names back
                </button>
              </div>
            </div>
          )}
          {back && (
            <div ref={restored}>
              <Result title={back.edits.length ? 'With the real names' : 'No stand-ins found in this answer'} text={back.text} edits={back.edits} onCopy={() => ui.copy(applied(back.text, back.edits))} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
