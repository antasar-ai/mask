// The end of the job: where the copy is, the recovery key to download, and what to do next.

import type { ReactNode } from 'react';
import type { FileResult } from '@antasar/mask-core';
import type { Ui } from './App.tsx';
import { Pictures } from './review.tsx';
import { download, explain, Icon, LeftOut, Note, Pict, plural, REASON, Secret, today } from './parts.tsx';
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

const keyName = () => `recovery-key-${today()}.antasar`;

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
  return (
    <div className="page">
      <h1 tabIndex={-1}>Your masked copy is ready</h1>
      {error}
      <div className="where">
        <Pict name={saved.zip ? 'zip' : 'folder'} tint={saved.zip ? 5 : 1} />
        <div className="grow">
          <strong>{saved.where}</strong>
          <span className="meta block">
            {plural(written.length, 'file', 'files')} masked and checked{skipped.length ? `, ${plural(skipped.length, 'file', 'files')} left out` : ''}.{saved.zip ? ' Unzip it before you share it.' : ''}
          </span>
        </div>
      </div>
      {refused > 0 && <Note tone="watch">{plural(refused, 'file', 'files')} failed the final check and {refused === 1 ? 'is' : 'are'} left out. See below.</Note>}
      {saved.restore && (
        <section className={`keycard ${saved.keySaved ? 'ok' : ''}`}>
          <Pict name={saved.keySaved ? 'ready' : 'key'} tint={saved.keySaved ? 2 : 4} />
          <div className="grow">
            <strong>{saved.keySaved ? 'Recovery key downloaded' : 'Download your recovery key'}</strong>
            <span className="meta block">{saved.keySaved ? `${keyName()}. Keep it apart from the copy.` : 'Only this tab has it. Without it, the real names can’t come back.'}</span>
            {saved.password ? (
              <div className="pw-line">
                <span className="meta">Password</span>
                <Secret value={saved.password} onCopy={() => ui.copy(saved.password!, 'Password copied')} />
              </div>
            ) : (
              <span className="meta block">No password: anyone with the key can read the real names.</span>
            )}
          </div>
          <button className={`btn ${saved.keySaved ? 'sm' : 'pri'}`} onClick={saveKey}>
            {saved.keySaved ? 'Download again' : 'Download'}
          </button>
        </section>
      )}
      <section className="sect">
        <h2>Next steps</h2>
        <ol className="next">
          <li>
            <div className="grow">
              Open the copy and look through a few files.
              <span className="meta block">Word may ask you to enable editing. That is fine.</span>
              {pics.length > 0 && <Pictures list={pics}>Pictures inside {plural(pics.length, 'file', 'files')} were not checked. Look at those too.</Pictures>}
            </div>
          </li>
          <li>
            <span className="grow">Share the copy with the AI. Paste this sentence into the chat so it keeps the replacements.</span>
            <button className="btn sm" onClick={() => ui.copy(prompt(marks(saved.run.settings)), 'Sentence copied')}>
              <Icon name="copy" size={14} />
              Copy sentence
            </button>
          </li>
          <li>
            <span className="grow">When the AI answers, restore the real names.</span>
            <button className="btn sm" onClick={() => ui.dispatch({ type: 'restore' })}>
              Restore names
            </button>
          </li>
        </ol>
      </section>
      {(skipped.length > 0 || noted.length > 0) && (
        <div className="stack">
          <LeftOut
            list={skipped}
            onSave={(path) =>
              ui
                .call({ type: 'held', path })
                .then((r) => (download(new Blob([r.bytes]), r.name), ui.toast(`${r.name} downloaded`)), ui.fail)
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
      <div className="row between foot">
        <button className="link" onClick={() => saveReport(saved)}>
          <Icon name="download" size={14} />
          Change log (CSV, no real names)
        </button>
        <button className="btn" onClick={onAgain}>
          Mask more files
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
    row('Antasar Mask: change log'),
    row('Created', new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'),
    row('Version', __VERSION__),
    row('Detection', model ? `AI model (bardsai EU PII v3, ${device === 'gpu' ? 'fp16, on the graphics card of this computer' : 'int8, on this computer'}), word lists and patterns` : 'Word lists and patterns only, without the AI model'),
    row('Masked', groups.join(', ')),
    row('Replacements', `${st.style === 'realistic' ? 'realistic names' : 'placeholders'}${st.markStandIns ? ', marked [[ ]]' : ''}`),
    row('Own words to hide', `${st.hideOn ? words(st.hide).length : 0} words`),
    row('Words left unchanged', `${st.keepOn ? words(st.keep).length : 0} words`),
    row('More questions', st.careful ? 'yes' : 'no'),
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
  download(new Blob(['﻿' + rows.join('\r\n')], { type: 'text/csv' }), `change-log-${today()}.csv`);
}
