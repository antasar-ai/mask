// The end of the job: where the copy goes and the key file, the progress of writing, and what to do next.

import type { ReactNode } from 'react';
import type { FileResult } from '@antasar/mask-core';
import type { Progress, Scan, Ui } from './App.tsx';
import { Pictures } from './check.tsx';
import { Bar, download, en, explain, Head, Icon, LeftOut, Note, plural, Problem, REASON, Secret, Spinner, suggestPassword, today, useTimeLeft } from './parts.tsx';
import type { Device, Summary } from './protocol.ts';
import { GROUPS, marks, prompt, words, type Settings } from './settings.ts';

declare const __VERSION__: string;

export type Saved = {
  summary: Summary;
  files: FileResult[];
  where: string;
  zip: boolean;
  restore?: ArrayBuffer;
  password?: string;
  keySaved: boolean;
  /** Files the save step said would go into the copy; a file can still fail the check after writing. */
  planned: number;
  /** What the list of changes states about the run: settings and answers, no names. */
  run: { settings: Settings; model: boolean; device?: Device; answers: { mask: number; keep: number; added: number } };
};

const canPickFolder = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
const keyName = () => `names-key-${today()}.antasar`;

export function Save({ files, scan, keep, setKeep, copy, error, onSave, onBack }: { files: number; scan: Scan; keep: { on: boolean; password: string }; setKeep: (k: { on: boolean; password: string }) => void; copy: (text: string, done?: string) => void; error: ReactNode; onSave: (toFolder: boolean) => void; onBack: () => void }) {
  const out = files - scan.skipped.length;
  return (
    <div className="col">
      <Head title="Save the masked copy" lead={`${plural(out, 'file goes', 'files go')} into the copy, in the same folders. Your own files stay as they are.`} />
      {error}
      <LeftOut list={scan.skipped} />
      <section className="sect">
        <label className="opt">
          <input type="checkbox" checked={keep.on} onChange={(e) => setKeep({ ...keep, on: e.target.checked })} />
          <span>
            Keep a key file
            <span className="meta block">{keep.on ? 'Needed to put the real names back later.' : 'Without a key file, the real names cannot come back.'}</span>
          </span>
        </label>
        {keep.on && (
          <div className="field indent">
            <label htmlFor="pw">Password for the key file</label>
            <div className="row tight">
              <input id="pw" className="pw" type="text" autoComplete="off" spellCheck={false} value={keep.password} onChange={(e) => setKeep({ ...keep, password: e.target.value })} />
              <button className="btn outline" onClick={() => copy(keep.password, 'Password copied')} disabled={!keep.password}>
                <Icon name="copy" size={14} />
                Copy
              </button>
              <button className="icon-btn" aria-label="New password" title="New password" onClick={() => setKeep({ ...keep, password: suggestPassword() })}>
                <Icon name="retry" size={14} />
              </button>
            </div>
            {keep.password ? <span className="meta">Write this password down. If you lose it, the real names cannot come back.</span> : <Note tone="watch">Without a password, anyone with the key file can read every real name.</Note>}
          </div>
        )}
      </section>
      <section className="sect choices">
        {canPickFolder && (
          <div className="choice">
            <button className="btn pri" onClick={() => onSave(true)}>
              <Icon name="folder" size={14} />
              Save to a folder
            </button>
            <span className="meta">Easiest: a new folder, masked-{today()}, inside the folder you pick.</span>
          </div>
        )}
        <div className="choice">
          <button className={`btn ${canPickFolder ? 'outline' : 'pri'}`} onClick={() => onSave(false)}>
            <Icon name="download" size={14} />
            Download as ZIP
          </button>
          <span className="meta">One file you unzip yourself.</span>
        </div>
      </section>
      <div>
        <button className="btn ghost back" onClick={onBack}>
          <Icon name="back" size={14} />
          Back to the check
        </button>
      </div>
    </div>
  );
}

export function Saving(p: { progress: Progress; error?: string; folder: boolean; onCancel: () => void; onRetry: () => void; onBack: () => void; onZip: () => void }) {
  const w = p.progress.write;
  const left = useTimeLeft(w ? 'write' : undefined, w?.done ?? 0, w?.total ?? 0);
  return (
    <div className="col">
      <Head title={p.error ? 'Saving stopped' : 'Saving the masked copy'}>
        <span className="meta">{p.error ? '' : left}</span>
      </Head>
      <div className="well writing">
        <Bar done={w?.done ?? 0} total={w?.total ?? 1} label="Files written" />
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
        <div>
          <button className="btn outline" onClick={p.onCancel}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

export function Done({ ui, saved, pictures, error, onKeySaved, onAgain }: { ui: Ui; saved: Saved; pictures: Set<string>; error: ReactNode; onKeySaved: () => void; onAgain: () => void }) {
  const written = saved.files.filter((f) => f.status === 'written');
  const skipped = saved.files.filter((f) => f.status === 'skipped');
  const refused = saved.planned - written.length;
  const noted = written.filter((f) => f.issues.some((i) => i.level === 'warn'));
  const pics = written.filter((f) => pictures.has(f.path)).map((f) => f.outPath ?? f.path);
  const saveKey = () => {
    download(new Blob([saved.restore!], { type: 'application/octet-stream' }), keyName());
    onKeySaved();
  };
  const pw = saved.password ? (
    <div className="pw-line">
      <span className="meta">Password</span>
      <Secret value={saved.password} onCopy={() => ui.copy(saved.password!, 'Password copied')} />
    </div>
  ) : (
    <Note tone="watch">No password: anyone with the key file can read every real name.</Note>
  );
  return (
    <div className="col">
      <Head title="Your masked copy is ready" />
      {error}
      <div className="where">
        <Icon name={saved.zip ? 'archive' : 'folder'} />
        <div>
          <strong>{saved.where}</strong>
          <span className="meta block">
            {plural(written.length, 'file', 'files')} masked and checked{skipped.length ? `, ${plural(skipped.length, 'file', 'files')} left out` : ''}.{saved.zip ? ' Unzip it, then share the folder.' : ''}
          </span>
        </div>
      </div>
      {refused > 0 && <Note tone="watch">{plural(refused, 'file', 'files')} failed the check after writing and {refused === 1 ? 'is' : 'are'} left out. The list below says why.</Note>}
      {saved.restore &&
        (saved.keySaved ? (
          <div className="card">
            <Icon name="key" />
            <div className="card-body">
              <h2>Key file saved</h2>
              <span className="meta">{keyName()}, in your downloads. Keep it apart from the copy.</span>
              {pw}
            </div>
            <button className="btn ghost sm" onClick={saveKey}>
              Save again
            </button>
          </div>
        ) : (
          <div className="card todo">
            <Icon name="key" />
            <div className="card-body">
              <h2>Save the key file now</h2>
              <span>It is the only way to get the real names back, and it exists only in this tab until you save it. Keep it. Do not send it to anyone.</span>
              {pw}
            </div>
            <button className="btn pri" onClick={saveKey}>
              <Icon name="download" size={14} />
              Save key file
            </button>
          </div>
        ))}
      <section className="next">
        <h2>What now</h2>
        <ol>
          <li>
            <div className="grow">
              Open the copy and look over a few files.
              <span className="meta block">Word may show a yellow bar. Click Enable Editing.</span>
              {pics.length > 0 && <Pictures list={pics}>Pictures inside {plural(pics.length, 'file', 'files')} were not checked: look at those too</Pictures>}
            </div>
          </li>
          <li>
            <span className="grow">Send the copy to the AI. Paste this sentence into the chat too, so it keeps the stand-ins unchanged.</span>
            <button className="btn outline sm" onClick={() => ui.copy(prompt(marks(saved.run.settings)), 'Sentence copied. Paste it into the AI chat.')}>
              <Icon name="copy" size={14} />
              Copy the sentence
            </button>
          </li>
          <li>
            <span className="grow">When the AI answers, put the real names back.</span>
            <button className="btn outline sm" onClick={() => ui.dispatch({ type: 'restore' })}>
              Put names back
            </button>
          </li>
        </ol>
      </section>
      {(skipped.length > 0 || noted.length > 0) && (
        <div className="stack tight">
          <LeftOut
            list={skipped}
            onSave={(path) =>
              ui
                .call({ type: 'held', path })
                .then((r) => (download(new Blob([r.bytes]), r.name), ui.toast(`${r.name} saved to your downloads`)), ui.fail)
            }
          />
          {noted.length > 0 && (
            <details className="fold">
              <summary>
                <Icon name="warn" size={14} />
                <span>{plural(noted.length, 'file was', 'files were')} copied with a note</span>
                <Icon name="chevron" size={14} className="caret" />
              </summary>
              <ul className="paths">
                {noted.slice(0, 100).map((f) => (
                  <li key={f.path}>
                    {f.outPath ?? f.path}: {f.issues.filter((i) => i.level === 'warn').map((i) => i.message).join('; ').slice(0, 200)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      <div className="row between done-foot">
        <div className="row">
          <button className="btn outline" onClick={() => saveReport(saved)}>
            <Icon name="download" size={14} />
            Save list of changes
          </button>
          <span className="meta">A CSV file. No real names inside.</span>
        </div>
        <button className="btn ghost end" onClick={onAgain}>
          Mask another folder
        </button>
      </div>
    </div>
  );
}

/**
 * The record of a run for whoever signs off the sharing: how it ran, what it masked, and every file with its
 * outcome. A CSV Excel opens (semicolons, BOM). It holds no real name and no stand-in.
 */
function saveReport(saved: Saved) {
  const cell = (s: string | number | undefined) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const row = (...cells: (string | number | undefined)[]) => cells.map(cell).join(';');
  const { settings: st, model, device, answers: a } = saved.run;
  const groups = GROUPS.filter(([g]) => st.groups[g]).map(([, label]) => label.charAt(0).toLowerCase() + label.slice(1));
  const skipped = saved.files.filter((f) => f.status === 'skipped').length;
  const rows = [
    row('antasar Mask: list of changes'),
    row('Created', new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'),
    row('Version', __VERSION__),
    row('Detection', model ? `AI model (bardsai EU PII v3, ${device === 'gpu' ? 'fp16, on the graphics card of this computer' : 'int8, on this computer'}), word lists and patterns` : 'Word lists and patterns only, without the AI model'),
    row('Masked', groups.join(', ')),
    row('Stand-ins', `${st.style === 'realistic' ? 'realistic names' : 'placeholders'}${marks(st) ? ', marked [[ ]]' : ''}`),
    row('Words to hide too', `${words(st.always).length} words`),
    row('Words to leave alone', `${words(st.keep).length} words`),
    row('Extra careful', st.careful ? 'yes' : 'no'),
    row('Answers in the check', `${a.mask} masked, ${a.keep} kept, ${a.added} added`),
    row('Files', `${saved.files.length} read, ${saved.summary.written} masked and checked, ${skipped} left out`),
    row('Replacements', saved.summary.replacements),
    row('Not checked', 'What pictures inside documents show (their photo details are removed); scanned PDF pages are left out'),
    '',
    // masked file names only: an original name can hold a person's name
    row('File (masked name)', 'Status', 'Reason or note', 'Replacements'),
  ];
  for (const f of [...saved.files].sort((a, b) => (a.outPath ?? a.path).localeCompare(b.outPath ?? b.path))) {
    const note = f.status === 'skipped' ? (REASON[f.reason ?? 'error']?.[1] ?? explain(f.reason ?? 'error').text) : f.issues.filter((i) => i.level === 'warn').map((i) => i.message).join('; ');
    rows.push(row(f.outPath, f.status === 'written' ? 'masked and checked' : 'left out', note, f.replacements));
  }
  download(new Blob(['﻿' + rows.join('\r\n')], { type: 'text/csv' }), `list-of-changes-${today()}.csv`);
}
