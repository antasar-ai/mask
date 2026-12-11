// Put the real names back into what the AI wrote: with the key file, or in the tab that masked the files.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Edit } from '@antasar/mask-core';
import type { Ui } from './App.tsx';
import { applied, download, Head, Icon, keyLine, plural, realNamesName, Result, Spinner, useReveal, type Key } from './parts.tsx';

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
        <Icon name="key" />
        <span className="slot-text">
          <strong>{value?.name ?? 'Key file'}</strong>
          <span className={`meta ${bad ? 'bad' : ''}`}>{value ? keyLine(value) : empty}</span>
        </span>
        <span className="btn outline sm">{value ? 'Change' : 'Choose'}</span>
        <input
          type="file"
          className="sr-only"
          aria-label="Key file"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) onChange({ name: f.name, bytes: await f.arrayBuffer(), password: value?.password ?? '' });
          }}
        />
      </label>
      {needsPassword && (
        <label className="field">
          <span className="meta">Password you saved with the key file</span>
          <input type="password" autoFocus value={value.password} onChange={(e) => onChange({ ...value, password: e.target.value, state: undefined })} />
        </label>
      )}
      {value && (
        <button className="link sm" onClick={() => onChange(undefined)}>
          Do not use this key file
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
    <div className="col">
      <Head title="Put the real names back" lead={session ? 'Add the AI’s answer, as a file or as pasted text.' : 'Choose your key file. Then add the AI’s answer, as a file or as pasted text.'} />
      {error}
      <KeySlot ui={ui} value={key} onChange={(v) => (fresh(), setKey(v), setOut(null))} empty={session ? 'Not needed for the files masked in this tab.' : 'The file that ends in .antasar, saved with the masked copy.'} />
      <label className={`slot doc ${ready ? '' : 'off'}`} aria-disabled={!ready}>
        {busy === 'file' ? <Spinner /> : <Icon name="file" />}
        <span className="slot-text">
          <strong>Choose the AI’s answer as a file</strong>
          <span className="meta">Word, Excel, PowerPoint, text or mail. A copy with the real names downloads.</span>
        </span>
        <span className="btn outline sm">Choose</span>
        <input
          type="file"
          className="sr-only"
          disabled={!ready}
          aria-label="Document with stand-ins"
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
              ui.toast(r.count ? `${name} downloaded. Real names are back in ${plural(r.count, 'place', 'places')}.` : `${name} downloaded. It had no stand-ins.`);
            } catch (err) {
              ui.fail(err);
            }
            setBusy('');
          }}
        />
      </label>
      <div className="composer">
        <textarea aria-label="Text with stand-ins" placeholder="Or paste the AI’s answer here" value={text} onChange={(e) => (fresh(), setText(e.target.value), setOut(null))} />
        <div className="composer-bar">
          <span className="meta" role="status">
            {!ready ? 'Choose the key file first.' : out ? (out.edits.length ? `Done. Real names are back in ${plural(out.edits.length, 'place', 'places')}.` : 'No stand-ins found in this text.') : ''}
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
            Put names back
          </button>
        </div>
      </div>
      {out && (
        <div ref={result}>
          <Result title="With the real names" text={out.text} edits={out.edits} onCopy={() => ui.copy(applied(out.text, out.edits))} />
        </div>
      )}
      <div>
        <button className="btn ghost back" onClick={() => ui.dispatch({ type: 'back' })}>
          <Icon name="back" size={14} />
          Back
        </button>
      </div>
    </div>
  );
}
