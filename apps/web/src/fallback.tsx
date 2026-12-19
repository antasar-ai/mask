// The pages for when the app itself cannot go on: an error it did not expect, a browser that cannot run it, a local AI
// that cannot run, and an address that does not exist (404.html). And Boundary, which keeps an error in one part of a
// screen to that part.

import { Component, useEffect, useRef, type ReactNode } from 'react';
import { explain, Icon, IN_PARTS, Mark, Pict, Wordmark, type IconName } from './parts.tsx';
import { Benefits, Explain } from './start.tsx';

declare const __VERSION__: string;

// as in the app's footer (App.tsx)
const SOURCE = 'https://github.com/antasar-ai/mask';
const LICENCES = `${import.meta.env.BASE_URL}licenses.txt`;

/** Catches an error while its children draw and shows the fallback instead; give it a new key to try again. */
export class Boundary extends Component<{ fallback: (error: Error) => ReactNode; children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  override render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

/** The page frame without the app: the wordmark back to the start, and the footer. */
function Plain({ children, lone = true }: { children: ReactNode; lone?: boolean }) {
  return (
    <>
      <header className="top">
        <a className="brand" href={import.meta.env.BASE_URL} aria-label="Antasar Mask, start page">
          <Wordmark />
        </a>
      </header>
      <main>
        <div className={lone ? 'page lone' : 'page'}>{children}</div>
      </main>
      <footer className="page-foot">
        <Mark />
        <nav>
          <a href="https://antasar.com">antasar.com</a>
          <a href={SOURCE}>Source code</a>
          <a href={LICENCES}>Licences</a>
          <a href="https://antasar.com/legal">Imprint</a>
        </nav>
      </footer>
    </>
  );
}

const Tile = ({ icon, bad }: { icon: IconName; bad?: boolean }) => (
  <span className={`pg ${bad ? 'bad' : ''}`} data-tint={5}>
    <Icon name={icon} size={20} />
  </span>
);

/** An error nothing on the page caught: the app is gone, so this says what is safe and offers a reload. */
export function Crashed({ error }: { error: Error }) {
  return (
    <Plain>
      <Tile icon="warn" bad />
      <h1 tabIndex={-1}>Something went wrong</h1>
      <p className="lead">The page hit an error it could not recover from. Your original files are untouched, and nothing left this device.</p>
      <div className="row">
        <button className="btn pri" onClick={() => location.reload()}>
          Reload page
        </button>
      </div>
      <Details message={error.message || String(error)} />
    </Plain>
  );
}

/** The browser's own words and the version, folded away: for a bug report. */
function Details({ message }: { message: string }) {
  return (
    <details className="fold">
      <summary>
        <Icon name="info" size={14} />
        <span>Technical details</span>
        <Icon name="chevron" size={14} className="caret" />
      </summary>
      <div className="fold-body">
        <code className="trace">{message}</code>
        <span className="meta">Antasar Mask {__VERSION__}</span>
      </div>
    </details>
  );
}

/** A browser without what the app needs: WebAssembly (off in Lockdown Mode on iPhone, iPad and Mac) and workers. */
export const supported = () => typeof WebAssembly === 'object' && typeof Worker === 'function';

/** The start page as far as it needs no worker stays behind, so it is clear where this is. */
export function Unsupported() {
  return (
    <Plain lone={false}>
      <h1>Anonymize project files on your device</h1>
      <Explain />
      <Benefits />
      <Blocked title="This browser can’t run Antasar Mask">
        <Tile icon="laptop" />
        <h1>This browser can’t run Antasar Mask</h1>
        <p className="lead">Masking runs inside the browser and needs WebAssembly and background workers. This browser doesn’t have them, or has them turned off.</p>
        <ul className="lone-list">
          <li>Use a current version of Chrome, Edge, Firefox or Safari.</li>
          <li>On iPhone, iPad or Mac, Lockdown Mode turns WebAssembly off. You can exclude this site in its settings.</li>
        </ul>
      </Blocked>
    </Plain>
  );
}

/**
 * The AI model could not download, start or run. It decides every name and company, so masking does not go on
 * without it. Inside the app's frame: the files and settings stay for Try again.
 */
export function NoAi({ error, behind, onRetry, onBack }: { error: string; behind: ReactNode; onRetry: () => void; onBack: () => void }) {
  // the browser's reason in plain words when it is one the user can act on; anything else stays in the details
  const why = explain(error).text.replace(`, or ${IN_PARTS}`, '');
  const known = /^The (download stopped|browser ran out of memory|browser has no space)/.test(why);
  return (
    <>
      {behind}
      <Blocked title="Local AI can’t run here" onEscape={onBack}>
        <Tile icon="laptop" />
        <h1>Local AI can’t run here</h1>
        <p className="lead">Antasar Mask needs its AI model to find names and companies, so it doesn’t mask without it. Your files are untouched and nothing was saved.</p>
        {known && <p>{why}</p>}
        <ul className="lone-list">
          <li>Close other programs and try again. If the GPU fails, choose CPU under AI model details in setup.</li>
          <li>Use a current Chrome or Edge on a computer with at least 4 GB of memory.</li>
          <li>The model downloads once, then runs offline. Check your connection for the first time.</li>
        </ul>
        <div className="row">
          <button className="btn pri" onClick={onRetry}>
            Try again
          </button>
          <button className="btn" onClick={onBack}>
            Back to setup
          </button>
        </div>
        <Details message={error} />
      </Blocked>
    </>
  );
}

/**
 * A page that can't go on: what was on screen stays in view behind, and the message rises over its lower half. A modal
 * dialog, so everything behind is inert; Escape takes the way back when there is one.
 */
function Blocked({ title, onEscape, children }: { title: string; onEscape?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    d.focus();
  }, []);
  return (
    <dialog ref={ref} className="blocked" tabIndex={-1} aria-label={title} onCancel={(e) => (e.preventDefault(), onEscape?.())}>
      <div className="blocked-body">{children}</div>
    </dialog>
  );
}

/** 404.html: the site serves it for any address it does not have. */
export function NotFound() {
  return (
    <Plain>
      <Pict name="doc" tint={5} />
      <h1 tabIndex={-1}>This page doesn’t exist</h1>
      <p className="lead">Antasar Mask is a single page. The link may be old or mistyped.</p>
      <div className="row">
        <a className="btn pri" href={import.meta.env.BASE_URL}>
          Open Antasar Mask
        </a>
      </div>
      <p className="meta">Error 404</p>
    </Plain>
  );
}
