// The end of the job: where the copy is, the recovery key to download, and what to do next.

import type { ReactNode } from 'react';
import type { FileResult } from '@antasar/mask-core';
import { COPIED, SAVED_FLAGGED } from '@antasar/mask-core/outcome';
import type { Ui } from './App.tsx';
import { Pictures } from './review.tsx';
import { download, en, explain, formatNotes, Icon, LeftOut, mb, Note, Paths, Pict, plural, REASON, today } from './parts.tsx';
import type { Device, Summary } from './protocol.ts';
import { GROUPS, marks, prompt, words, type Settings } from './settings.ts';
import { KEEP_DAYS } from './keystore.ts';

declare const __VERSION__: string;

export type Saved = {
  summary: Summary;
  files: FileResult[];
  where: string;
  zip: boolean;
  restore?: ArrayBuffer;
  keySaved: boolean;
  /** Whether this browser kept the key for the next batch. */
  kept: boolean;
  /** Files the save step said would go into the copy; a file can still fail the check after writing. */
  planned: number;
  /** What the list of changes states about the run: settings and answers, no names. */
  run: { settings: Settings; model: boolean; device?: Device; answers: { mask: number; keep: number; added: number } };
};

const isFlagged = (f: FileResult) => f.status === 'written' && f.issues.some((i) => i.code === SAVED_FLAGGED);

export const keyName = () => `recovery-key-${today()}.antasar`;

/**
 * The masked copy saved: where it is, the recovery key, next steps, what was left out, and the report. Last, quietly:
 * the AI model stays in the browser for next time, and can be removed here when there is no next time.
 */
export function Done({ ui, saved, pictures, error, storedModel, onRemoveModel, onKeySaved, onForget, onAgain }: { ui: Ui; saved: Saved; pictures: Set<string>; error: ReactNode; storedModel: number; onRemoveModel: () => void; onKeySaved: () => void; onForget: () => void; onAgain: () => void }) {
  const written = saved.files.filter((f) => f.status === 'written');
  const skipped = saved.files.filter((f) => f.status === 'skipped');
  const refused = saved.planned - written.length;
  const blanked = written.filter((f) => f.issues.some((i) => i.code === 'image-blanked')).length;
  // saved although a check flagged them, as the user chose: what the check found, on this computer only
  const flagged = written.filter(isFlagged);
  const noted = written.filter((f) => f.issues.some((i) => i.level === 'warn' && i.code !== SAVED_FLAGGED && i.code !== COPIED));
  // included as they are, as the user chose: they may still hold personal data
  const copied = written.filter((f) => f.issues.some((i) => i.code === COPIED));
  const removed = noted.reduce((n, f) => n + f.issues.filter((i) => i.code === 'attachment-removed').length, 0);
  const pics = written.filter((f) => pictures.has(f.path)).map((f) => f.outPath ?? f.path);
  const saveKey = () => {
    download(new Blob([saved.restore!], { type: 'application/octet-stream' }), keyName());
    onKeySaved();
  };
  const saveHeld = (path?: string) => ui.call({ type: 'held', path }).then((r) => (download(new Blob([r.bytes]), r.name), ui.toast(`${r.name} downloaded`)), ui.fail);
  const leftOut = <LeftOut list={skipped} title={refused > 0 ? 'Reasons by file' : `${plural(skipped.length, 'file', 'files')} left out`} onSave={saveHeld} />;
  const stats: [number, string][] = [
    [written.length, written.length === 1 ? 'file saved' : 'files saved'],
    [saved.summary.replacements, saved.summary.replacements === 1 ? 'replacement' : 'replacements'],
    ...(copied.length ? ([[copied.length, 'unmasked']] as [number, string][]) : []),
    ...(skipped.length ? ([[skipped.length, 'left out']] as [number, string][]) : []),
  ];
  return (
    <div className="page done">
      <section className="done-hero" aria-labelledby="done-title">
        <span className="done-check" aria-hidden="true">
          <Icon name={written.length ? 'check' : 'warn'} size={24} />
        </span>
        <h1 id="done-title" tabIndex={-1}>
          {written.length ? 'Masked copy saved' : 'No files passed the checks'}
        </h1>
        <p className="lead">{!written.length ? 'No files were saved. Review the reasons below before trying again.' : flagged.length || copied.length ? flagged.length ? 'Some files were saved although a check flagged them. Review the copy for missed details before sharing.' : 'Some files are in the copy unmasked, as you chose. Check them before sharing.' : 'Files passed the automatic checks. Review the copy for missed details before sharing.'}</p>
        <dl className="done-stats">
          {stats.map(([n, label]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="num">{en(n)}</dd>
            </div>
          ))}
        </dl>
        {written.length > 0 && <div className="done-where">
          <Pict name={saved.zip ? 'zip' : 'folder'} tint={5} />
          <div className="grow">
            <strong>{saved.where}</strong>
            <span className="meta block">{saved.zip ? 'Unzip it before you share it.' : 'Your originals are untouched.'}</span>
          </div>
        </div>}
      </section>
      {error}
      {/* failing the final check is news since the review: the one warning. Files left out before stay one line */}
      {refused > 0 ? (
        <Note tone="watch">
          {plural(skipped.length, 'file', 'files')} left out{refused < skipped.length ? `, including ${en(refused)} during verification or saving` : ' during verification or saving'}.
          {leftOut}
        </Note>
      ) : (
        leftOut
      )}
      {flagged.length > 0 && (
        <Note tone="watch">
          {plural(flagged.length, 'file', 'files')} saved although a check flagged {flagged.length === 1 ? 'it' : 'them'}. Check {flagged.length === 1 ? 'it' : 'them'} before sharing.
          <details className="fold">
            <summary>
              <span>What the checks found</span>
              <Icon name="chevron" size={14} className="caret" />
            </summary>
            <Paths list={flagged.map((f) => `${f.outPath ?? f.path}: ${f.issues.find((i) => i.code === SAVED_FLAGGED)!.message}`)} />
          </details>
        </Note>
      )}
      {copied.length > 0 && (
        <Note tone="watch">
          {plural(copied.length, 'file', 'files')} included unmasked. {copied.length === 1 ? 'It may still hold' : 'They may still hold'} personal data, so check {copied.length === 1 ? 'it' : 'them'} before sharing.
          <details className="fold">
            <summary>
              <span>Which files</span>
              <Icon name="chevron" size={14} className="caret" />
            </summary>
            <Paths list={copied.map((f) => f.outPath ?? f.path)} />
          </details>
        </Note>
      )}
      {blanked > 0 && <p className="meta">Embedded images were blanked in {plural(blanked, 'file', 'files')}.</p>}
      {noted.length > 0 && (
        <details className="fold">
          <summary>
            <Icon name="info" size={14} />
            <span>{removed ? `${plural(removed, 'attachment', 'attachments')} removed · ` : ''}Format notes for {plural(noted.length, 'file', 'files')}</span>
            <Icon name="chevron" size={14} className="caret" />
          </summary>
          <Paths list={noted.map(formatNotes)} />
        </details>
      )}
      {written.length > 0 && saved.restore && (
        <div className="card">
          <Pict name={saved.keySaved ? 'ready' : 'key'} tint={saved.keySaved ? 2 : 4} />
          <div className="grow">
            <strong>{saved.keySaved ? 'Recovery key downloaded' : 'Recovery key'}</strong>
            <span className="meta block">Puts the real names back later. Anyone with it can read them, so keep it apart from the copy.</span>
            {saved.kept && (
              <span className="meta block">
                Your next masking keeps these replacements. Stored on this device for {KEEP_DAYS} days.{' '}
                <button className="link sm" onClick={onForget}>
                  Forget
                </button>
              </span>
            )}
          </div>
          <button className={saved.keySaved ? 'btn sm' : 'btn pri sm'} onClick={saveKey}>
            {!saved.keySaved && <Icon name="download" size={14} />}
            {saved.keySaved ? 'Download again' : 'Download'}
          </button>
        </div>
      )}
      {written.length > 0 && <section className="sect">
        <h2>What’s next</h2>
        <ol className="steps">
          <li>
            <div className="grow">
              <strong>Spot-check a few files</strong>
              <span className="meta block">Check names, file paths and any screenshots or scans inside documents.</span>
              {pics.length > 0 && <Pictures list={pics}>Pictures in {plural(pics.length, 'file', 'files')} weren’t checked</Pictures>}
            </div>
          </li>
          <li>
            <div className="grow">
              <strong>Share with your AI</strong>
              <span className="meta block">Add this prompt so the AI keeps the replacements as written.</span>
            </div>
            <button className="btn" onClick={() => ui.copy(prompt(marks(saved.run.settings)), 'Prompt copied')}>
              <Icon name="copy" size={14} />
              Copy AI prompt
            </button>
          </li>
          <li>
            <div className="grow">
              <strong>Put the real names back</strong>
              <span className="meta block">Paste the AI’s answer, or drop in a file it wrote.</span>
            </div>
            <button className="btn" onClick={() => ui.dispatch({ type: 'restore' })}>
              Restore names
            </button>
          </li>
        </ol>
      </section>}
      {storedModel > 0 && (
        <section className="sect">
          <h2>Cleanup</h2>
          <div className="card">
            <Pict name="ai" tint={3} />
            <div className="grow">
              <strong>AI model</strong>
              <span className="meta block">{mb(storedModel)} in this browser, kept for next time.</span>
            </div>
            <button className="btn sm" onClick={onRemoveModel}>
              Remove
            </button>
          </div>
        </section>
      )}
      <footer className="row between done-foot">
        <button className="link sm" onClick={() => saveReport(saved)}>
          <Icon name="download" size={14} />
          Audit report (CSV, no real names)
        </button>
        <button className="link sm" onClick={onAgain}>
          Mask another folder
        </button>
      </footer>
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
  const flagged = saved.files.filter(isFlagged).length;
  const copied = saved.files.filter((f) => f.status === 'written' && f.issues.some((i) => i.code === COPIED)).length;
  const rows = [
    row('Antasar Mask: audit report'),
    row('Created', new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'),
    row('Version', __VERSION__),
    row('Detection', model ? `Local AI model (bardsai EU PII v3, ${device === 'gpu' ? 'fp16, on GPU' : 'int8, on CPU'}) and patterns` : 'Patterns only, without local AI: emails, phone numbers, IBANs, IDs, your own words'),
    row('Masked', groups.join(', ')),
    row('Replacement style', `${st.style === 'realistic' ? 'realistic names' : 'placeholders'}${st.markStandIns ? ', bracketed [[ ]]' : ''}`),
    row('Custom words masked', `${st.hideOn ? words(st.hide).length : 0} words`),
    row('Words kept unchanged', `${st.keepOn ? words(st.keep).length : 0} words`),
    row('Review decisions', `${a.mask} masked, ${a.keep} kept, ${a.added} added`),
    row('Files', `${saved.files.length} selected, ${saved.summary.written - flagged - copied} masked and verified, ${flagged ? `${flagged} saved although a check flagged them, ` : ''}${copied ? `${copied} included unmasked, ` : ''}${skipped} excluded`),
    row('Replacements', saved.summary.replacements),
    row('Not scanned', 'Text inside images. Scanned PDFs are excluded.'),
    '',
    // Even a masked path can contain undetected names. Use input order for this report.
    row('Input number', 'Status', 'Reason or note', 'Replacements'),
  ];
  for (const [i, f] of saved.files.entries()) {
    const note = f.status === 'skipped' ? (REASON[f.reason ?? 'error']?.[1] ?? explain(f.reason ?? 'error').text) : f.issues.filter((i) => i.level === 'warn' || i.code === 'image-blanked' || i.code === 'image-not-checked' || i.code === 'not-checked').map((i) => i.code).join(', ');
    const unmasked = f.status === 'written' && f.issues.some((i) => i.code === COPIED);
    rows.push(row(i + 1, unmasked ? 'saved unmasked' : f.status === 'written' ? 'saved' : 'excluded', note, f.replacements));
  }
  download(new Blob(['﻿' + rows.join('\r\n')], { type: 'text/csv' }), `audit-report-${today()}.csv`);
}
