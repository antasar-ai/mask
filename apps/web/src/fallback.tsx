// The pages for when the app itself cannot go on: an error it did not expect, a browser that cannot run it, and an
// address that does not exist (404.html). And Boundary, which keeps an error in one part of a screen to that part.

import { Component, type ReactNode } from 'react';
import { Icon, Mark, Pict, Wordmark, type IconName } from './parts.tsx';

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
function Plain({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="top">
        <a className="brand" href={import.meta.env.BASE_URL} aria-label="Antasar Mask, start page">
          <Wordmark />
        </a>
      </header>
      <main>
        <div className="page lone">{children}</div>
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
      <details className="fold">
        <summary>
          <Icon name="info" size={14} />
          <span>Technical details</span>
          <Icon name="chevron" size={14} className="caret" />
        </summary>
        <div className="fold-body">
          <code className="trace">{error.message || String(error)}</code>
          <span className="meta">Antasar Mask {__VERSION__}</span>
        </div>
      </details>
    </Plain>
  );
}

/** A browser without what the app needs: WebAssembly (off in Lockdown Mode on iPhone, iPad and Mac) and workers. */
export const supported = () => typeof WebAssembly === 'object' && typeof Worker === 'function';

export function Unsupported() {
  return (
    <Plain>
      <Tile icon="laptop" />
      <h1 tabIndex={-1}>This browser can’t run Antasar Mask</h1>
      <p className="lead">Masking runs inside the browser and needs WebAssembly and background workers. This browser doesn’t have them, or has them turned off.</p>
      <ul className="lone-list">
        <li>Use a current version of Chrome, Edge, Firefox or Safari.</li>
        <li>On iPhone, iPad or Mac, Lockdown Mode turns WebAssembly off. You can exclude this site in its settings.</li>
      </ul>
    </Plain>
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
