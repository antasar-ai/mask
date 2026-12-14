// Put the real names back into what the AI wrote: with the recovery key, or in the tab that masked the files.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Edit } from '@antasar/mask-core';
import type { Ui } from './App.tsx';
import { applied, download, keyLine, Pict, plural, realNamesName, Result, Spinner, useReveal, type Key } from './parts.tsx';

/**
 * A key file and its password. The worker checks it when chosen and again once typing pauses, so what
 * is wrong with it shows here, in one sentence, before anything else is tried.
 */
export function KeySlot({ ui, value, onChange, empty }: { ui: Ui; value?: Key; onChange: (k?: Key) => void; empty: string }) {
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    if (!value || value.state) return;
    const k = value;
    const t = setTimeout(
      () =>
        ui.call({ type: 'key', key: { bytes: k.bytes, password: k.password } }).then(
          (r) => latest.current === k && onChange({ ...k, state: r.state, created: r.state === 'ok' ? r.created : undefined }),
          () => undefined,
        ),
      k.password ? 400 : 0,
    );
    return () => clearTimeout(t);
  }, [value]);
  const bad = value?.state === 'invalid' || value?.state === 'wrong';
  const needsPassword = !!value && (value.state === 'locked' || value.state === 'wrong' || (!!value.password && value.state !== 'invalid'));
  return (
    <div className="slot-box">
      <label className="slot">
        <Pict name={value?.state === 'ok' ? 'ready' : 'key'} tint={value?.state === 'ok' ? 2 : 4} />
        <span className="slot-text">
          <strong>{value?.name ?? 'No key chosen'}</strong>
          <span className={`meta ${bad ? 'bad' : ''}`}>{value ? keyLine(value) : empty}</span>
        </span>
        <span className="btn sm">{value ? 'Change' : 'Choose'}</span>
        <input
          type="file"
          className="sr-only"
          aria-label="Recovery key"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) onChange({ name: f.name, bytes: await f.arrayBuffer(), password: value?.password ?? '' });
          }}
        />
      </label>
      {needsPassword && (
        <label className="field">
          <span className="meta">Password of the recovery key</span>
          <input type="password" autoFocus value={value.password} onChange={(e) => onChange({ ...value, password: e.target.value, state: undefined })} />
        </label>
      )}
      {value && (
        <button className="link sm" onClick={() => onChange(undefined)}>
          Remove
        </button>
      )}
    </div>
  );
}

export function Restore({ ui, session, error }: { ui: Ui; session: boolean; error: ReactNode }) {
  const [key, setKey] = useState<Key>();
  const [text, setText] = useState('');
  const [out, setOut] = useState<{ text: string; edits: Edit[] } | null>(null);
  const [busy, setBusy] = useState<'' | 'text' | 'file'>('');
  const result = useReveal<HTMLDivElement>(out);
  const ready = key ? key.state === 'ok' : session;
  const k = key && { bytes: key.bytes, password: key.password };
  // anything changed: an old error no longer applies
  const fresh = () => ui.dispatch({ type: 'dismiss' });
  return (
    <div className="page">
      <h1 tabIndex={-1}>Restore real names</h1>
      <p className="lead">Swap replacements back to real names locally, in text or files.</p>
      {error}
      <section className="sect">
        <h2>
          1. Recovery key. <span>Select the .antasar key saved when you masked the files.</span>
        </h2>
        <KeySlot ui={ui} value={key} onChange={(v) => (fresh(), setKey(v), setOut(null))} empty={session ? 'Using this tab’s active key.' : 'Select your .antasar recovery key'} />
      </section>
      <section className={`sect ${ready ? '' : 'off'}`} aria-disabled={!ready}>
        <h2>2. AI response</h2>
        <label className={`slot ${ready ? '' : 'off'}`}>
          {busy === 'file' ? (
            <span className="pg" data-tint={1}>
              <Spinner />
            </span>
          ) : (
            <Pict name="doc" tint={1} />
          )}
          <span className="slot-text">
            <strong>Choose a file</strong>
            <span className="meta">Word, Excel, PowerPoint, text, or email. Downloads a restored copy.</span>
          </span>
          <span className="btn sm">Choose</span>
          <input
            type="file"
            className="sr-only"
            disabled={!ready}
            aria-label="Document with replacements"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              fresh();
              setBusy('file');
              try {
                const r = await ui.call({ type: 'unmask-file', file: f, key: k });
                const name = realNamesName(r.name);
                download(new Blob([r.bytes]), name);
                ui.toast(r.count ? `${name} downloaded. ${plural(r.count, 'name', 'names')} back.` : `${name} downloaded. It had no replacements.`);
              } catch (err) {
                ui.fail(err);
              }
              setBusy('');
            }}
          />
        </label>
        <div className="composer">
          <textarea aria-label="Text with replacements" placeholder="Or paste the AI response here" disabled={!ready} value={text} onChange={(e) => (fresh(), setText(e.target.value), setOut(null))} />
          <div className="composer-bar">
            <span className="meta" role="status">
              {!ready ? 'Choose the recovery key first.' : out ? (out.edits.length ? `${plural(out.edits.length, 'name', 'names')} restored.` : 'No replacements in this text.') : ''}
            </span>
            <button
              className="btn pri"
              disabled={!text.trim() || !ready || !!busy}
              onClick={async () => {
                fresh();
                setBusy('text');
                await ui.call({ type: 'unmask', text, key: k }).then((r) => setOut({ text, edits: r.edits }), ui.fail);
                setBusy('');
              }}
            >
              {busy === 'text' && <Spinner />}
              Restore names
            </button>
          </div>
        </div>
      </section>
      {out && (
        <div ref={result}>
          <Result title="Restored text" text={out.text} edits={out.edits} onCopy={() => ui.copy(applied(out.text, out.edits))} />
        </div>
      )}
    </div>
  );
}
