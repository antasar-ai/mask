// The home page below the drop zone: what the app does, in one mail before and after, and why it is safe.
// And Paste text: one text masked with the same settings, and the AI's answer put back while the tab is open.

import { useState } from 'react';
import type { Edit } from '@antasar/mask-core';
import type { Progress, Ui } from './App.tsx';
import { AddName, changed } from './review.tsx';
import { applied, Bar, explain, Icon, mb, Note, Result, Spinner, useReveal, type IconName } from './parts.tsx';
import type { FromWorker, Probe } from './protocol.ts';
import { jobOptions, prompt, runOn, type Settings } from './settings.ts';

/** The example: a file as a pictogram, grey lines for the ordinary text and chips for the personal data. */
type Bit = { icon: IconName; was: string; now: string; lead?: number };
const ROWS: Bit[] = [
  { icon: 'user', was: 'Max Müller', now: '[[Jonas Becker]]', lead: 8 },
  { icon: 'building', was: 'Helix GmbH', now: '[[Corvana GmbH]]', lead: 48 },
  { icon: 'mail', was: 'max.mueller@helix.de', now: '[[person4711@corvana.example]]', lead: 22 },
  { icon: 'phone', was: '+49 89 123456-78', now: '[[phone]]', lead: 62 },
  { icon: 'card', was: 'DE89 3704 0044 0532 0130 00', now: '[[iban]]', lead: 4 },
];

/** One chip as wide as its wider side, so both layers lay out alike and the slider only swaps the words. */
const Chip = ({ bit, side }: { bit: Bit; side: 'before' | 'after' }) => (
  <span className={`swap ${side}`}>
    <span className="chip orig">
      <Icon name={bit.icon} size={14} />
      {bit.was}
    </span>
    <span className={`chip stand ${/^\[\[[a-z]+\]\]$/.test(bit.now) ? 'gone' : ''}`}>
      <Icon name={bit.icon} size={14} />
      <span>
        <i>[[</i>
        {bit.now.slice(2, -2)}
        <i>]]</i>
      </span>
    </span>
  </span>
);

/** The file before and after under one slider: it sweeps by itself until it is dragged. `onHow` adds the link to How it works below it. */
export function Explain({ onHow }: { onHow?: () => void }) {
  const [x, setX] = useState<number | null>(null);
  const layer = (side: 'before' | 'after') => (
    <div className={`compare-layer ${side}`} aria-hidden={side === 'after' || undefined}>
      <span className="compare-tag">{side === 'before' ? 'Original' : 'Masked'}</span>
      {ROWS.map((b) => (
        <div className="doc-row" key={b.was}>
          {b.lead && <i className="bar" style={{ width: `${b.lead}%` }} />}
          <Chip bit={b} side={side} />
          <i className="bar grow" />
        </div>
      ))}
    </div>
  );
  return (
    <section className="sect explain">
      <h2>
        Remove personal information. <span>Keep full context with realistic replacements you can restore later.</span>
      </h2>
      <div className={`compare ${x === null ? 'auto' : ''}`} style={x === null ? undefined : ({ '--x': `${x}%` } as React.CSSProperties)}>
        <div className="compare-body">
          {layer('before')}
          {layer('after')}
          <span className="compare-handle" aria-hidden="true" />
        </div>
        <input type="range" min={0} max={100} value={x ?? 50} aria-label="Slide between the original and the masked file" onChange={(e) => setX(+e.target.value)} onPointerDown={(e) => setX(Math.round((100 * (e.clientX - e.currentTarget.getBoundingClientRect().left)) / e.currentTarget.offsetWidth))} />
      </div>
      {onHow && (
        <button className="link sm how-link" onClick={onHow}>
          How it works and what to expect
        </button>
      )}
    </section>
  );
}

/** Why it is safe to use, as the home mockup lists it. */
const BENEFITS: [IconName, string, string][] = [
  ['laptop', '100% on your device', 'Works in your browser with zero data uploads, even offline.'],
  ['gift', 'Completely free', 'Free to use with no account, no limits, and no tracking.'],
  ['sparkle', 'Latest on-device AI', 'Runs modern local PII models and pattern rules to catch names in context.'],
  ['shield', 'Leading ~98% PII removal', 'Top-tier detection for names, companies, contacts, IBANs, IDs, and passwords.'],
  ['files', 'Works for most file types', 'Word, Excel, PowerPoint, PDF, Outlook, CSV, Jira, and ZIP.'],
  ['folder', 'Fast on large folders', 'Process entire project folders in one go, accelerated on your GPU.'],
  ['key', 'Restore real names anytime', 'Optional local recovery key puts real names back into AI answers.'],
  ['code', 'Open source', 'Public source code your IT and security team can inspect.'],
];

export function Benefits() {
  return (
    <section className="sect">
      <h2>
        Private by architecture. <span>Nothing ever leaves your device, with zero uploads or tracking.</span>
      </h2>
      <ul className="benefits">
        {BENEFITS.map(([icon, title, text]) => (
          <li key={title}>
            <span className="pict" data-tint={5}>
              <Icon name={icon} size={20} />
            </span>
            <span>
              <strong className="block">{title}</strong>
              <span className="mute">{text}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

type Pasted = Extract<FromWorker, { type: 'pasted' }> & { text: string };

/** Text instead of files: it takes the place of the file box on the home page, with the same settings. */
export function Paste({ ui, settings, probe, progress }: { ui: Ui; settings: Settings; probe: Probe | null; progress: Progress }) {
  const [text, setText] = useState('');
  const [names, setNames] = useState<string[]>([]);
  const [out, setOut] = useState<Pasted | null>(null);
  const [mode, setMode] = useState<'before' | 'after'>('after');
  const [answer, setAnswer] = useState('');
  const [back, setBack] = useState<{ text: string; edits: Edit[] } | null>(null);
  const [busy, setBusy] = useState<'' | 'mask' | 'back'>('');
  const device = runOn(settings, probe);
  const mask = async (add: string[]) => {
    ui.toast('');
    ui.dispatch({ type: 'dismiss' });
    setBusy('mask');
    try {
      const r = await ui.call({ type: 'paste', text, options: jobOptions(settings, !device), device: device ?? 'cpu', add });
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
  const loading = busy === 'mask' && dl && !progress.prepare;
  const masked = out && out.edits.length > 0;
  const result = useReveal<HTMLDivElement>(out);
  const restored = useReveal<HTMLDivElement>(back);
  return (
    <section id="files" className="paste" aria-label="Text">
      <div className="composer">
        <textarea autoFocus aria-label="Text to mask" placeholder="Paste an email, meeting notes, or table" value={text} onChange={(e) => (setText(e.target.value), setOut(null))} />
        <div className="composer-bar">
          <span className="meta">{loading ? `Downloading the AI model: ${mb(dl.done)} of ${mb(dl.total)}` : device && probe && !probe[device].cached ? `First run downloads the local AI model (${mb(probe[device].bytes)}).` : ''}</span>
          <button className="btn pri" disabled={!text.trim() || !!busy} onClick={() => mask(names)}>
            {busy === 'mask' && <Spinner />}
            Mask text
          </button>
        </div>
        {loading && <Bar done={dl.done} total={dl.total} label="AI model download" />}
      </div>
      {out && (
        <>
          {!out.usedModel && (
            <Note tone="watch">
              Local AI didn’t run, so names in prose may be missed. Spot-check before sharing.
              {out.modelError && <span className="meta block">{explain(out.modelError).text}</span>}
            </Note>
          )}
          <div ref={result}>
            <Result title={masked ? changed(out.overview) : 'No personal data found'} text={out.text} edits={out.edits} mode={mode} onMode={setMode} onCopy={() => ui.copy(applied(out.text, out.edits))}>
              <footer className="result-foot">
                <AddName where="this text" disabled={!!busy} onAdd={async (t) => (await mask([...names, ...t]))?.added.slice(names.length) ?? []} />
                {masked && (
                  <div className="row between">
                    <span className="meta">Include this prompt in your AI chat so replacements stay restorable.</span>
                    <button className="btn sm" onClick={() => ui.copy(prompt(out.edits.some((e) => e.text.startsWith('[['))), 'Prompt copied')}>
                      <Icon name="copy" size={14} />
                      Copy AI prompt
                    </button>
                  </div>
                )}
              </footer>
            </Result>
          </div>
          {masked && (
            <div className="composer">
              <textarea aria-label="AI response" placeholder="Paste the AI response to restore real names" value={answer} onChange={(e) => (setAnswer(e.target.value), setBack(null))} />
              <div className="composer-bar">
                <span className="meta">Active while this tab stays open.</span>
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
                  Restore names
                </button>
              </div>
            </div>
          )}
          {back && (
            <div ref={restored}>
              <Result title={back.edits.length ? 'Restored text' : 'No masked names found in this response'} text={back.text} edits={back.edits} onCopy={() => ui.copy(applied(back.text, back.edits))} />
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Back to where this page was opened from. */
export function BackLink({ ui, label = 'Back' }: { ui: Ui; label?: string }) {
  return (
    <button className="link back" onClick={() => ui.dispatch({ type: 'back' })}>
      <Icon name="back" size={14} />
      {label}
    </button>
  );
}
