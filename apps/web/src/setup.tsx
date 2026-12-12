// Set up: the files to read, on the left; what to mask, the AI model and the stand-ins on the right. Then the scan.

import { useRef, type ReactNode } from 'react';
import type { Progress, Ui } from './App.tsx';
import { about, Bar, download, Example, Head, Icon, mb, Note, plural, Problem, Segmented, Spinner, useTimeLeft, type Key } from './parts.tsx';
import type { Device, InputFile, Probe } from './protocol.ts';
import { KeySlot } from './restore.tsx';
import { DEFAULTS, GROUPS, readSettings, runOn, shown, type Settings } from './settings.ts';
import { FileTree, leftOut, picked } from './tree.tsx';

/**
 * How long a scan takes, measured in headless Chromium on a laptop (fixtures-out/e2e-s7: 1.6 MB in 119 files).
 * Word lists read about 1 MB a second. The AI model, on four threads, starts in 5 s and reads about 1,000
 * characters a second: 2.5 min for that folder, about 10 KB of files a second (15 real project files, 5.6 MB:
 * 6 min). The core reads up to 20 million characters of distinct text whole, however long it takes: about 5.5 h at
 * most. On the graphics card (Chrome on the same laptop) it reads about 11,000 characters a second and starts
 * in about 8 s: 30 min at most. The scan shows the time left. The download is not included.
 */
const estimate = (bytes: number, on?: Device) => 2 + bytes / 1e6 + (on === 'gpu' ? 8 + Math.min(bytes / 1e5, 1_800) : on === 'cpu' ? 5 + Math.min(bytes / 1e4, 20_000) : 0);

export function Setup(p: { ui: Ui; files: InputFile[]; unpicked: Set<string>; setUnpicked: (s: Set<string>) => void; settings: Settings; setSettings: (f: (s: Settings) => Settings) => void; probe: Probe | null; previous?: Key; setPrevious: (k?: Key) => void; error: ReactNode; onScan: () => void }) {
  const { files, settings, probe } = p;
  const set = (patch: Partial<Settings>) => p.setSettings((s) => ({ ...s, ...patch }));
  const read = picked(files, p.unpicked);
  const bytes = read.reduce((n, f) => n + f.file.size, 0);
  const on = runOn(settings, probe);
  const none = files.every(leftOut);
  const opt = (g: (typeof GROUPS)[number]) => {
    const [group, label, before, real, ph] = g;
    const on = settings.groups[group];
    return (
      <label key={group} className="opt">
        <input type="checkbox" checked={on} onChange={(e) => set({ groups: { ...settings.groups, [group]: e.target.checked } })} />
        <span>{label}</span>
        {on ? <Example was={before} group={group} now={shown(settings, group, settings.style === 'realistic' || group === 'ids' || group === 'amount' ? real : ph)} /> : <Example was={before} now={<span>stays</span>} />}
      </label>
    );
  };
  return (
    <div className="wide">
      <Head title="Choose what to mask" />
      {p.error}
      {none && <Note tone="risk">None of these files can be masked: they are pictures, videos or larger than 512 MB. Choose other files.</Note>}
      <div className="setup-split">
        <FileTree files={files} unpicked={p.unpicked} onChange={p.setUnpicked} onOther={() => p.ui.dispatch({ type: 'back' })} />
        <div className="choices-col">
          <section className="sect">
            <h2>
              <span className="n">1</span>What to mask
            </h2>
            <div className="opts">{GROUPS.map(opt)}</div>
            <label className="field">
              <span>Words to hide too</span>
              <input type="text" value={settings.always} placeholder="Phoenix, Nordstern" onChange={(e) => set({ always: e.target.value })} />
            </label>
            <label className="field">
              <span>Words to leave alone</span>
              <input type="text" value={settings.keep} placeholder="SAP, Jira" onChange={(e) => set({ keep: e.target.value })} />
            </label>
          </section>
          <section className="sect">
            <h2>
              <span className="n">2</span>AI model
            </h2>
            <SystemCheck probe={probe} on={on} bytes={bytes} onChange={(v) => set(v === 'off' ? { ai: false } : { ai: true, device: v })} />
          </section>
          <section className="sect">
            <h2>
              <span className="n">3</span>Names become
            </h2>
            <Segmented
              label="Names become"
              value={settings.style}
              options={[
                ['realistic', 'Realistic names'],
                ['placeholder', 'Placeholders'],
              ]}
              onChange={(style) => set({ style })}
            />
            {settings.style === 'realistic' && (
              <label className="opt">
                <input type="checkbox" checked={settings.markStandIns} onChange={(e) => set({ markStandIns: e.target.checked })} />
                <span>
                  Mark them
                  <span className="meta block">Like [[Jonas Becker]], so the AI keeps them whole and the real names come back exactly.</span>
                </span>
              </label>
            )}
          </section>
          <More {...p} set={set} />
          <div className="row between">
            <button className="btn ghost back" onClick={() => p.ui.dispatch({ type: 'back' })}>
              <Icon name="back" size={14} />
              Back
            </button>
            <div className="row foot-end">
              {read.length > 0 && (
                <span className="meta">
                  {about(estimate(bytes, on))}
                  {on && !probe?.[on].cached ? ' after the download' : ''}
                </span>
              )}
              <button className="btn pri" disabled={!probe || !read.length || (!!p.previous && p.previous.state !== 'ok')} onClick={p.onScan}>
                Start scan
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Where the AI model runs, chosen after a check of this computer: the graphics card when it can, before anything downloads. */
function SystemCheck({ probe, on, bytes, onChange }: { probe: Probe | null; on?: Device; bytes: number; onChange: (v: Device | 'off') => void }) {
  if (!probe)
    return (
      <p className="meta row">
        <Spinner /> Checking this computer
      </p>
    );
  if (probe.cpu.missing && probe.gpu.missing) return <p className="meta">The AI model is not on this site, so the scan uses word lists. Names inside sentences can be missed.</p>;
  const g = probe.graphics;
  const gpu = g.ok && !probe.gpu.missing;
  const files = on && probe[on];
  const short = files && !files.cached && probe.free !== undefined && probe.free < files.bytes * 1.1;
  const row = (state: 'ok' | 'bad' | '', label: string, text: ReactNode) => (
    <li className={state}>
      <span className="st">{state === 'ok' ? <Icon name="check" size={14} /> : state === 'bad' ? <Icon name="warn" size={14} /> : null}</span>
      <span>{label}</span>
      <span>{text}</span>
    </li>
  );
  return (
    <>
      <Segmented
        label="Where the AI model runs"
        value={on ?? 'off'}
        options={[
          ['gpu', 'Graphics card'],
          ['cpu', 'Processor'],
          ['off', 'Off'],
        ]}
        disabled={gpu ? [] : ['gpu']}
        onChange={onChange}
      />
      <ul className="syscheck" aria-label="This computer">
        {row(gpu ? 'ok' : 'bad', 'Graphics card', gpu ? `${g.name ? `${g.name}, r` : 'R'}eady` : g.ok ? 'This site does not have the model for it yet.' : g.why)}
        {files && row(files.cached ? 'ok' : short ? 'bad' : '', 'Download', files.cached ? 'Done already' : short ? `${mb(files.bytes)}, but the browser has ${mb(probe.free!)} free` : `${mb(files.bytes)}, once`)}
        {row('', 'These files', on ? `${about(estimate(bytes, on))}` : `${about(estimate(bytes))}, but names inside sentences can be missed`)}
      </ul>
    </>
  );
}

function More({ ui, settings, setSettings, previous, setPrevious, set }: Parameters<typeof Setup>[0] & { set: (p: Partial<Settings>) => void }) {
  return (
    <details className="fold more" open={!!previous && previous.state !== 'ok' ? true : undefined}>
      <summary>
        <span>More settings</span>
        <Icon name="chevron" size={14} className="caret" />
      </summary>
      <div className="fold-body">
        <label className="opt">
          <input type="checkbox" checked={settings.careful} onChange={(e) => set({ careful: e.target.checked })} />
          <span>
            Extra careful
            <span className="meta block">Asks about more words, and masks more when unsure.</span>
          </span>
        </label>
        <div className="field">
          <span>
            Same stand-ins as last time
            <span className="meta block">People keep the stand-ins they got last time. Choose that key file.</span>
          </span>
          <KeySlot ui={ui} value={previous} onChange={setPrevious} empty="No key file chosen" />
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
              className="sr-only"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                try {
                  const s = readSettings(JSON.parse(await f.text()));
                  setSettings(() => s);
                  ui.toast('Settings loaded');
                } catch {
                  ui.dispatch({ type: 'fail', message: 'This is not a settings file from antasar Mask.' });
                }
              }}
            />
          </label>
          {JSON.stringify(settings) !== JSON.stringify(DEFAULTS) && (
            <button className="link sm" onClick={() => setSettings(() => DEFAULTS)}>
              Reset to defaults
            </button>
          )}
        </div>
      </div>
    </details>
  );
}

type Task = { label: string; state: 'wait' | 'run' | 'ok'; detail?: string; bar?: { done: number; total: number } };

export function Scanning(p: { files: number; progress: Progress; model: boolean; device?: Device; cached: boolean; error?: string; onCancel: () => void; onRetry: () => void; onBasic: () => void; onBack: () => void }) {
  const { model: dl, prepare, read, detect } = p.progress;
  const readDone = !!read && read.done >= read.total;
  const modelDone = !!prepare || !!detect;
  const phase = p.model && !modelDone && (dl || readDone) ? 'model' : !readDone ? 'read' : 'detect';
  const now = phase === 'model' ? dl : phase === 'read' ? read : detect;
  const left = useTimeLeft(phase, now?.done ?? 0, now?.total ?? 0);
  // the model counts characters over both its reads; the total grows a little when the second starts: the share shown only grows
  const high = useRef(0);
  if (!detect) high.current = 0;
  else if (detect.total) high.current = Math.max(high.current, Math.floor((100 * detect.done) / detect.total));
  const tasks: Task[] = [];
  if (p.model)
    tasks.push({
      label: p.cached ? 'Start the AI model' : 'Download the AI model, once',
      state: modelDone ? 'ok' : 'run',
      // the download ends before the model is ready: a full bar that keeps spinning would look stuck
      detail: modelDone || p.cached || !dl ? undefined : dl.done < dl.total ? `${mb(dl.done)} of ${mb(dl.total)}` : 'Starting',
      bar: !p.cached && dl && !modelDone && dl.done < dl.total ? dl : undefined,
    });
  tasks.push({ label: `Read ${plural(p.files, 'file', 'files')}`, state: readDone ? 'ok' : 'run', detail: read && !readDone ? `${Math.floor((100 * read.done) / read.total)} %` : undefined, bar: read && !readDone ? read : undefined });
  // finding names ends with the scan: the screen moves on then
  const finding = p.model && !!detect?.total;
  tasks.push({ label: p.model ? `Find names with the AI model${p.device === 'gpu' ? ' on the graphics card' : ''}` : 'Find names with word lists', state: readDone && (!p.model || modelDone) ? 'run' : 'wait', detail: finding ? `${high.current} %` : undefined, bar: finding ? { done: high.current, total: 100 } : undefined });
  return (
    <div className="col">
      <Head title={p.error ? 'The scan stopped' : `Scanning ${plural(p.files, 'file', 'files')}`}>
        <span className="meta">{p.error ? '' : left}</span>
      </Head>
      <ol className="tasks well">
        {tasks.map((t) => (
          <li key={t.label} className={`task ${t.state}`}>
            <span className="st">{t.state === 'ok' ? <Icon name="check" size={14} /> : t.state === 'run' && !p.error ? <Spinner /> : null}</span>
            <span>{t.label}</span>
            <span className="meta num">{t.detail}</span>
            {t.bar && !p.error && <Bar done={t.bar.done} total={t.bar.total} label={t.label} />}
            {t.label.startsWith('Read') && read?.detail && !readDone && !p.error && <span className="meta clip now">{read.detail}</span>}
          </li>
        ))}
      </ol>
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
          {p.model && (
            <span className="meta">
              Too slow?{' '}
              <button className="link sm" onClick={p.onBasic}>
                Scan without the AI model
              </button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

