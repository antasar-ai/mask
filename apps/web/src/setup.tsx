// Set up: what to mask, the words to treat specially, the AI model. Then the scan, with its progress.

import { useRef, type ReactNode } from 'react';
import type { Progress, Ui } from './App.tsx';
import { about, Bar, download, en, Example, Head, Icon, MAX_SIZE, mb, MEDIA, Note, plural, Problem, Segmented, Spinner, Tree, useTimeLeft, type Key } from './parts.tsx';
import type { InputFile, Probe } from './protocol.ts';
import { KeySlot } from './restore.tsx';
import { DEFAULTS, GROUPS, readSettings, shown, type Settings } from './settings.ts';

/**
 * How long a scan takes, measured in headless Chromium on a laptop (fixtures-out/e2e-s7: 1.6 MB in 119 files).
 * Word lists read about 1 MB a second. The AI model, on four threads, starts in 5 s and reads about 1,000
 * characters a second: 2.5 min for that folder, about 10 KB of files a second (15 real project files, 5.6 MB:
 * 7 min). The core reads at most 500,000 characters of distinct text whole, then single words: about 10 min at
 * most. The download is not included.
 */
const estimate = (bytes: number, model: boolean) => 2 + bytes / 1e6 + (model ? 5 + Math.min(bytes / 1e4, 600) : 0);

export function Setup(p: { ui: Ui; files: InputFile[]; settings: Settings; setSettings: (f: (s: Settings) => Settings) => void; probe: Probe | null; previous?: Key; setPrevious: (k?: Key) => void; error: ReactNode; onScan: () => void }) {
  const { files, settings, probe } = p;
  const set = (patch: Partial<Settings>) => p.setSettings((s) => ({ ...s, ...patch }));
  const out = (f: InputFile) => MEDIA.test(f.path) || f.file.size > MAX_SIZE;
  const media = files.filter((f) => MEDIA.test(f.path)).length;
  const large = files.filter((f) => !MEDIA.test(f.path) && f.file.size > MAX_SIZE).length;
  const bytes = files.reduce((n, f) => n + (out(f) ? 0 : f.file.size), 0);
  const folders = new Set(files.map((f) => f.path.split('/')).filter((x) => x.length > 2).map((x) => x[1])).size;
  const model = settings.ai && !probe?.missing;
  const none = media + large === files.length;
  const opt = (g: (typeof GROUPS)[number]) => {
    const [group, label, before, real, ph] = g;
    const on = settings.groups[group];
    return (
      <label key={group} className="opt">
        <input type="checkbox" checked={on} onChange={(e) => set({ groups: { ...settings.groups, [group]: e.target.checked } })} />
        <span>{label}</span>
        {on ? <Example was={before} now={shown(settings, group, settings.style === 'realistic' || group === 'ids' || group === 'amount' ? real : ph)} /> : <Example was={before} now={<span>stays</span>} />}
      </label>
    );
  };
  return (
    <div className="col">
      <Head title="Choose what to mask" />
      <details className="fold folder">
        <summary>
          <Icon name="folder" size={14} />
          <span>
            {plural(files.length, 'file', 'files')}
            {folders > 0 && ` in ${plural(folders, 'folder', 'folders')}`}, {mb(bytes)}
          </span>
          <Icon name="chevron" size={14} className="caret" />
        </summary>
        <div className="fold-body">
          <Tree files={files} />
          <button className="link sm" onClick={() => p.ui.dispatch({ type: 'back' })}>
            Choose other files
          </button>
        </div>
      </details>
      {media + large > 0 && !none && (
        <p className="meta left-out">
          {[media && `${plural(media, 'picture or video', 'pictures and videos')}`, large && `${plural(large, 'file', 'files')} larger than 512 MB`].filter(Boolean).join(' and ')} will be left out.
        </p>
      )}
      {p.error}
      {none && <Note tone="risk">None of these files can be masked: they are pictures, videos or larger than 512 MB. Choose other files.</Note>}
      <section className="sect">
        <h2>What to mask</h2>
        <div className="opts">{GROUPS.filter(([g]) => g !== 'amount').map(opt)}</div>
      </section>
      <section className="sect">
        <h2>Your words</h2>
        <div className="two">
          <label className="field">
            <span>Words to hide too</span>
            <input type="text" value={settings.always} placeholder="Phoenix, Nordstern" onChange={(e) => set({ always: e.target.value })} />
          </label>
          <label className="field">
            <span>Words to leave alone</span>
            <input type="text" value={settings.keep} placeholder="SAP, Jira" onChange={(e) => set({ keep: e.target.value })} />
          </label>
        </div>
      </section>
      <section className="sect">
        <h2>AI model</h2>
        <label className="opt">
          <input type="checkbox" role="switch" className="switch" checked={model} disabled={!probe || probe.missing} onChange={(e) => set({ ai: e.target.checked })} />
          <span>
            Find names inside sentences too
            <span className="meta block">
              {!probe
                ? 'Checking this browser'
                : probe.missing
                  ? 'The AI model is not on this site, so the scan uses word lists. Names inside sentences can be missed.'
                  : !settings.ai
                    ? 'Off. The scan uses word lists, and names inside sentences can be missed.'
                    : `${probe.cached ? 'Runs on this computer' : `Downloads once (${mb(probe.modelBytes)}) and runs on this computer`}: ${about(estimate(bytes, true))} for these files, ${about(estimate(bytes, false)).slice(6)} without it.`}
            </span>
          </span>
        </label>
      </section>
      <More {...p} set={set} opt={opt} />
      <div className="row between">
        <button className="btn ghost back" onClick={() => p.ui.dispatch({ type: 'back' })}>
          <Icon name="back" size={14} />
          Back
        </button>
        <div className="row">
          {!none && (
            <span className="meta">
              {plural(files.length - media - large, 'file', 'files')}, {about(estimate(bytes, model))}
              {model && !probe?.cached ? ' after the download' : ''}
            </span>
          )}
          <button className="btn pri" disabled={!probe || none || (!!p.previous && p.previous.state !== 'ok')} onClick={p.onScan}>
            Start scan
          </button>
        </div>
      </div>
    </div>
  );
}

function More({ ui, settings, setSettings, previous, setPrevious, set, opt }: Parameters<typeof Setup>[0] & { set: (p: Partial<Settings>) => void; opt: (g: (typeof GROUPS)[number]) => ReactNode }) {
  return (
    <details className="fold more" open={!!previous && previous.state !== 'ok' ? true : undefined}>
      <summary>
        <span>More settings</span>
        <Icon name="chevron" size={14} className="caret" />
      </summary>
      <div className="fold-body">
        <div className="opts">{opt(GROUPS.find(([g]) => g === 'amount')!)}</div>
        <div className="opt">
          <span />
          <span>Stand-ins</span>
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
              Mark stand-ins
              <span className="meta block">Like [[Jonas Becker]], so the AI keeps them whole and the real names come back exactly.</span>
            </span>
          </label>
        )}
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

export function Scanning(p: { files: number; progress: Progress; model: boolean; cached: boolean; error?: string; onCancel: () => void; onRetry: () => void; onBasic: () => void; onBack: () => void }) {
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
      detail: dl && !modelDone && !p.cached ? `${mb(dl.done)} of ${mb(dl.total)}` : undefined,
      bar: !p.cached && dl && !modelDone ? dl : undefined,
    });
  tasks.push({ label: `Read ${plural(p.files, 'file', 'files')}`, state: readDone ? 'ok' : 'run', detail: read && !readDone ? `${en(read.done)} of ${en(read.total)}` : undefined, bar: read && !readDone ? read : undefined });
  // finding names ends with the scan: the screen moves on then
  const finding = p.model && !!detect?.total;
  tasks.push({ label: p.model ? 'Find names with the AI model' : 'Find names with word lists', state: readDone && (!p.model || modelDone) ? 'run' : 'wait', detail: finding ? `${high.current} %` : undefined, bar: finding ? { done: high.current, total: 100 } : undefined });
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

