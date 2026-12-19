// The two screens where the app works and the user waits: masking (download, read, find) and saving.

import { useRef, useState, type ReactNode } from 'react';
import type { Progress } from './App.tsx';
import { Bar, canWake, Confirm, en, Icon, IN_PARTS, mb, plural, Problem, Spinner, Toggle, useTimeLeft, useWakeLock } from './parts.tsx';
import type { Device } from './protocol.ts';

type Task = { label: string; state: 'wait' | 'run' | 'ok'; detail?: string; bar?: { done: number; total: number }; now?: string };

function Tasks({ list, stopped, paused }: { list: Task[]; stopped: boolean; paused: boolean }) {
  return (
    <ol className="tasks">
      {list.map((t) => (
        <li key={t.label} className={`task ${t.state}`}>
          <span className="st">{t.state === 'ok' ? <Icon name="check" size={14} /> : t.state === 'run' && !stopped && !paused ? <Spinner /> : null}</span>
          <span>{t.label}</span>
          <span className="meta num">{t.detail}</span>
          {t.bar && !stopped && <Bar done={t.bar.done} total={t.bar.total} label={t.label} />}
          {t.now && !stopped && <span className="meta clip now">{t.now}</span>}
        </li>
      ))}
    </ol>
  );
}

/** What Cancel asks before it stops the work. */
type Stop = { title: string; text: string; button: string };

/** Keep the screen on is offered from this many files on, or when the work will take long: a short job needs no switch. */
const MANY = 10;

/** The switch for keeping the screen on: shared by both work screens, so a choice made while masking holds while saving. */
type Awake = { pause?: 'running' | 'pausing' | 'paused'; onPause: () => void; files: number; awake: boolean; onAwake: (on: boolean) => void };

/**
 * Title, the time left in large type, every step from the files to saving (the ones behind ticked, the one ahead
 * open), and Cancel, which asks first; after an error, the error and its ways out instead of Cancel. For large
 * jobs, a switch that keeps the screen on, so the computer does not sleep halfway.
 */
function Working({ title, left, error, tasks, actions, stop, files, awake, onAwake, pause, onPause, onCancel }: Awake & { title: string; left: { text: string; long: boolean }; error?: string; tasks: Task[]; actions: ReactNode; stop: Stop; onCancel: () => void }) {
  const [asking, setAsking] = useState(false);
  const offer = canWake && (files > MANY || left.long);
  const paused = pause === 'paused';
  useWakeLock(offer && awake && !error && !paused);
  return (
    <div className="page">
      <h1 tabIndex={-1}>{title}</h1>
      {!error && paused && <p className="left" role="status">Paused</p>}
      {!error && !paused && <p className={`left ${left.text ? '' : 'mute'}`}>{left.text ? left.text.replace(/^a/, 'A') : 'Estimating…'}</p>}
      {!error && paused && <p className="meta">Keep this tab open to resume. Reloading starts over.</p>}
      {!error && !paused && left.long && <p className="meta">Keep this tab open{offer && awake ? '' : ' and your device awake'}. Reloading starts over. Tip for folders this large: {IN_PARTS}.</p>}
      <Tasks list={tasks} stopped={!!error} paused={paused} />
      {error ? (
        <Problem message={error} actions={actions} />
      ) : (
        <div className="row between">
          <div className="row">
            <button className={paused ? 'btn pri' : 'btn'} disabled={!pause || pause === 'pausing'} onClick={onPause}>
              {paused ? 'Resume' : pause === 'pausing' ? 'Pausing…' : 'Pause'}
            </button>
            <button className="link" onClick={() => setAsking(true)}>Cancel</button>
          </div>
          {offer && !paused && <Toggle label="Keep screen on" checked={awake} onChange={onAwake} />}
        </div>
      )}
      {asking && <Confirm title={stop.title} text={stop.text} yes={stop.button} no="Keep going" onYes={onCancel} onClose={() => setAsking(false)} />}
    </div>
  );
}

/** The steps before the work on this screen: always done here. */
const before = (files?: number): Task[] => [
  { label: 'Files selected', state: 'ok', detail: files ? plural(files, 'file', 'files') : undefined },
  { label: 'Configured', state: 'ok' },
];

export function Scanning(p: Awake & { autoSave: boolean; progress: Progress; model: boolean; device?: Device; cached: boolean; error?: string; onCancel: () => void; onRetry: () => void; onBack: () => void }) {
  const { model: dl, prepare, read, detect } = p.progress;
  const readDone = !!read && read.done >= read.total;
  const modelDone = !!prepare || !!detect;
  const phase = p.model && !modelDone && (dl || readDone) ? 'model' : detect ? 'detect' : 'read';
  const now = phase === 'model' ? dl : phase === 'read' ? read : detect;
  const left = useTimeLeft(p.pause === 'paused' ? undefined : phase, now?.done ?? 0, now?.total ?? 0);
  // Detection runs between batches of files. Keep the bar steady during a GPU retry.
  const high = useRef(0);
  if (!detect) high.current = 0;
  else if (detect.total) high.current = Math.max(high.current, Math.floor((100 * detect.done) / detect.total));
  const tasks = before(p.files);
  if (p.model)
    tasks.push({
      label: p.cached ? 'Start local AI' : 'Download local AI',
      state: modelDone ? 'ok' : 'run',
      // the download ends before the model is ready: a full bar that keeps spinning would look stuck
      detail: modelDone || p.cached || !dl ? undefined : dl.done < dl.total ? `${mb(dl.done)} of ${mb(dl.total)}` : 'Starting',
      bar: !p.cached && dl && !modelDone && dl.done < dl.total ? dl : undefined,
    });
  tasks.push({ label: `Read ${plural(p.files, 'file', 'files')}`, state: readDone ? 'ok' : 'run', detail: read && !readDone ? `${Math.floor((100 * read.done) / read.total)} %` : undefined, bar: read && !readDone ? read : undefined, now: !readDone ? read?.detail : undefined });
  const finding = p.model && !!detect?.total;
  tasks.push({ label: 'Detect personal data', state: finding || (readDone && (!p.model || modelDone)) ? 'run' : 'wait', detail: finding ? `${high.current} %` : undefined, bar: finding ? { done: high.current, total: 100 } : undefined });
  tasks.push({ label: p.autoSave ? 'Save verified files automatically' : 'Review and save', state: 'wait' });
  return (
    <Working
      title={p.error ? 'Masking stopped' : `Masking ${plural(p.files, 'file', 'files')}`}
      left={left}
      error={p.error}
      tasks={tasks}
      files={p.files}
      awake={p.awake}
      onAwake={p.onAwake}
      pause={p.pause}
      onPause={p.onPause}
      stop={{ title: 'Stop masking?', text: 'Scan progress will be lost. Original files are untouched.', button: 'Stop masking' }}
      onCancel={p.onCancel}
      actions={
        <>
          <button className="btn pri sm" onClick={p.onRetry}>
            Try again
          </button>
          <button className="link sm" onClick={p.onBack}>
            Back to setup
          </button>
        </>
      }
    />
  );
}

export function Saving(p: Awake & { progress: Progress; error?: string; folder: boolean; zipOk: boolean; onCancel: () => void; onRetry: () => void; onBack: () => void; onZip: () => void }) {
  const w = p.progress.write;
  const left = useTimeLeft(w && p.pause !== 'paused' ? 'write' : undefined, w?.done ?? 0, w?.total ?? 0);
  const done = !!w && w.done >= w.total;
  return (
    <Working
      title={p.error ? 'Saving stopped' : 'Saving the masked copy'}
      left={left}
      error={p.error}
      files={w?.total ?? p.files}
      awake={p.awake}
      onAwake={p.onAwake}
      pause={p.pause}
      onPause={p.onPause}
      tasks={[
        ...before(),
        { label: 'Scan complete', state: 'ok' },
        { label: 'Write and verify files', state: done ? 'ok' : 'run', detail: w ? `${en(w.done)} of ${en(w.total)}` : undefined, bar: { done: w?.done ?? 0, total: w?.total ?? 1 }, now: done ? undefined : w?.detail },
      ]}
      stop={{ title: 'Stop saving?', text: 'Partial output will be discarded. You can save again from the review screen.', button: 'Stop saving' }}
      onCancel={p.onCancel}
      actions={
        <>
          <button className="btn pri sm" onClick={p.onRetry}>
            Try again
          </button>
          {p.folder && p.zipOk && (
            <button className="btn sm" onClick={p.onZip}>
              Download as ZIP instead
            </button>
          )}
          <button className="link sm" onClick={p.onBack}>
            Back
          </button>
        </>
      }
    />
  );
}
