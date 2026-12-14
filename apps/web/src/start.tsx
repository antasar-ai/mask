// The home page below the drop zone: what the app does, in one mail before and after, and why it is safe.

import { useState } from 'react';
import type { Ui } from './App.tsx';
import { Icon, Wordmark, type IconName } from './parts.tsx';

/** The example: a file as a pictogram, grey lines for the ordinary text and chips for the personal data. */
type Bit = { icon: IconName; was: string; now: string; lead?: number };
const ROWS: Bit[] = [
  { icon: 'user', was: 'Max Müller', now: '[[Jonas Becker]]', lead: 8 },
  { icon: 'building', was: 'Helix GmbH', now: '[[Corvana GmbH]]', lead: 48 },
  { icon: 'mail', was: 'max.mueller@helix.de', now: '[[jonas.becker@corvana.example]]', lead: 22 },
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
        // a real link, so a search engine finds the page and a new tab opens it; a plain click stays in the app
        <a
          className="link sm how-link"
          href="/how-it-works"
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
            e.preventDefault();
            onHow();
          }}
        >
          How it works and what to expect
        </a>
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

/** The end of the home page: back up to the files, and who makes this. */
export function Maker() {
  return (
    <>
      <div className="row center home-end">
        <button
          className="btn pri"
          onClick={() => {
            scrollTo({ top: 0, behavior: 'smooth' });
            document.querySelector<HTMLElement>('#files button')?.focus({ preventScroll: true });
          }}
        >
          Mask files
          <Icon name="arrow" size={16} />
        </button>
      </div>
      <section className="maker" aria-label="About Antasar">
        <Wordmark />
        <p>Antasar builds AI agents that keep transformation programs on track. Built for European enterprises, with best-in-class privacy and data protection.</p>
        <a className="link sm" href="https://antasar.com">
          antasar.com
          <Icon name="arrow" size={14} />
        </a>
      </section>
    </>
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
