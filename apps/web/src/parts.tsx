// Small building blocks of the screens: icons, controls, notes, the folder summary, the file picker and choosing files.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Edit, FileResult } from '@antasar/mask-core';
import { isMedia } from '@antasar/mask-core/media';
import type { InputFile } from './protocol.ts';

export const en = (n: number) => Math.round(n).toLocaleString('en-US');
export const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${en(Math.max(1, n / 1e6))} MB`);
export const plural = (n: number, one: string, many: string) => `${en(n)} ${n === 1 ? one : many}`;
export const today = () => new Date().toLocaleDateString('sv');
export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();

// the same lists as the core, so the set up counts what the scan will leave out
export { isMedia, isSystemFile, MAX_FILE_SIZE as MAX_SIZE } from '@antasar/mask-core/media';

// ---- icons: Lucide shapes, 16 or 14 px, drawn in the text colour ------------------------------------------------

const ICONS = {
  check: <path d="M20 6 9 17l-5-5" />,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  chevron: <path d="m6 9 6 6 6-6" />,
  back: <path d="m12 19-7-7 7-7M19 12H5" />,
  folder: <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />,
  file: <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4" />,
  text: <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4M10 9H8M16 13H8M16 17H8" />,
  sheet: <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4M8 13h2M14 13h2M8 17h2M14 17h2" />,
  slides: <path d="M2 3h20M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3M7 21l5-5 5 5" />,
  mail: (
    <>
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </>
  ),
  data: <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />,
  image: (
    <>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21" />
    </>
  ),
  archive: <path d="M3 3h18v5H3zM4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4" />,
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="5.5" />
      <path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3" />
    </>
  ),
  shield: <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM9 12l2 2 4-4" />,
  warn: <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01" />,
  alert: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 8v4M12 16h.01" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m4.9 4.9 14.2 14.2" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  copy: (
    <>
      <rect width="14" height="14" x="8" y="8" rx="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </>
  ),
  eye: (
    <>
      <path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: <path d="M10.73 5.08a10.74 10.74 0 0 1 11.2 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49M14.08 14.16a3 3 0 0 1-4.24-4.24M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14M2 2l20 20" />,
  download: <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />,
  upload: <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12" />,
  clip: <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />,
  retry: <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5" />,
  shuffle: <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22M18 2l4 4-4 4M2 6h1.9c1.5 0 2.9.9 3.6 2.2M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8M18 14l4 4-4 4" />,
  arrow: <path d="M5 12h14M12 5l7 7-7 7" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: 14 | 16 | 20 | 24; className?: string }) {
  return (
    <svg className={`icon ${className ?? ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[name]}
    </svg>
  );
}

/** The spinning circle for work in progress. */
export const Spinner = () => (
  <svg className="icon spin" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-6.22-8.56" />
  </svg>
);

type FileKind = 'text' | 'sheet' | 'slides' | 'mail' | 'data' | 'pdf' | 'image' | 'archive' | 'file';
const KIND_OF_EXT: Record<string, FileKind> = {
  docx: 'text', docm: 'text', dotx: 'text', doc: 'text', rtf: 'text', odt: 'text', txt: 'text', md: 'text', log: 'text',
  xlsx: 'sheet', xlsm: 'sheet', xltx: 'sheet', xls: 'sheet', csv: 'sheet', tsv: 'sheet',
  pptx: 'slides', pptm: 'slides', ppsx: 'slides', ppsm: 'slides', potx: 'slides', potm: 'slides',
  eml: 'mail', msg: 'mail',
  json: 'data', xml: 'data', html: 'data', htm: 'data', ics: 'data', vcf: 'data', yaml: 'data', yml: 'data',
  pdf: 'pdf', zip: 'archive',
};
export function fileKind(path: string): FileKind {
  return isMedia(path) ? 'image' : (KIND_OF_EXT[extOf(path)] ?? 'file');
}
const KIND_ICON: Record<FileKind, IconName> = { text: 'text', sheet: 'sheet', slides: 'slides', mail: 'mail', data: 'data', pdf: 'text', image: 'image', archive: 'archive', file: 'file' };
export const FileIcon = ({ path }: { path: string }) => <Icon name={KIND_ICON[fileKind(path)]} />;

// ---- text with its replacements -------------------------------------------------------------------------------

const TAG = /^\[[a-z-]+\]$/;

/** A stand-in as the copy shows it: [phone] as a tag, [[Jonas Becker]] with quiet brackets, tinted by its group. */
export function StandIn({ text, group }: { text: string; group?: string }) {
  if (TAG.test(text)) return <span className="tag">{text}</span>;
  const m = /^\[\[([\s\S]*)\]\]$/.exec(text);
  return (
    <span className="sub" data-g={group}>
      {m ? (<><i>[[</i>{m[1]}<i>]]</i></>) : text}
    </span>
  );
}

/** Text with its edits: the originals marked (before) or the stand-ins shown (after). */
export function Marked({ text, edits, mode }: { text: string; edits: Edit[]; mode: 'before' | 'after' }) {
  const out: ReactNode[] = [];
  let at = 0;
  edits.forEach((e, i) => {
    out.push(text.slice(at, e.start));
    out.push(
      mode === 'before' ? (
        <mark key={i} data-g={e.group}>
          {text.slice(e.start, e.end)}
        </mark>
      ) : (
        <StandIn key={i} text={e.text} group={e.group} />
      ),
    );
    at = e.end;
  });
  out.push(text.slice(at));
  return <>{out}</>;
}

export function applied(text: string, edits: Edit[]): string {
  let out = '';
  let at = 0;
  for (const e of edits) (out += text.slice(at, e.start) + e.text), (at = e.end);
  return out + text.slice(at);
}

/** Before → after, as the set up, the overview and the start page show an example. */
export const Example = ({ was, now, group }: { was: string; now: ReactNode; group?: string }) => (
  <span className="ex">
    <span className="was">{was}</span>
    <Icon name="arrow" size={14} />
    {typeof now === 'string' ? <StandIn text={now} group={group} /> : now}
  </span>
);

/** Masked or restored text in a box: Before and After where both exist, and Copy. */
export function Result({ title, text, edits, mode = 'after', onMode, onCopy, children }: { title: ReactNode; text: string; edits: Edit[]; mode?: 'before' | 'after'; onMode?: (m: 'before' | 'after') => void; onCopy: () => void; children?: ReactNode }) {
  return (
    <section className="result">
      <header>
        <strong>{title}</strong>
        <div className="row tight">
          {onMode && <Segmented label="Show" value={mode} options={BEFORE_AFTER} onChange={onMode} />}
          <button className="btn outline sm" onClick={onCopy}>
            <Icon name="copy" size={14} />
            Copy
          </button>
        </div>
      </header>
      <div className="result-text">
        <Marked text={text} edits={edits} mode={mode} />
      </div>
      {children}
    </section>
  );
}

// ---- controls ---------------------------------------------------------------------------------------------------

/** The step's title. It takes the focus when the step opens, so keyboard and screen reader users start there. */
export function Head({ title, lead, children }: { title: string; lead?: ReactNode; children?: ReactNode }) {
  return (
    <div className="head">
      <div>
        <h1 tabIndex={-1}>{title}</h1>
        {lead && <p className="lead">{lead}</p>}
      </div>
      {children}
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label, disabled }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string; disabled?: T[] }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" className={v === value ? 'on' : ''} aria-pressed={v === value} disabled={disabled?.includes(v)} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export const BEFORE_AFTER: ['before' | 'after', string][] = [
  ['before', 'Before'],
  ['after', 'After'],
];

export function Bar({ done, total, label }: { done: number; total: number; label: string }) {
  const pct = total ? Math.min(100, (100 * done) / total) : 0;
  return (
    <div className="prog" role="progressbar" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

/** A ref that scrolls its element into view whenever `when` turns to something new: a result, an opened guide. */
export function useReveal<T extends HTMLElement>(when: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => void (when && ref.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })), [when]);
  return ref;
}

/** Time left in a phase, from its rate since the phase started. Empty until there is a rate to go by. */
export function useTimeLeft(phase: string | undefined, done: number, total: number): string {
  const start = useRef({ phase, t: Date.now(), done });
  if (start.current.phase !== phase) start.current = { phase, t: Date.now(), done };
  const secs = (Date.now() - start.current.t) / 1000;
  const rate = secs > 3 ? (done - start.current.done) / secs : 0;
  if (!(rate > 0) || done >= total) return '';
  return about((total - done) / rate, 'left');
}

/** about 20 s, about 3 min: rounded, never less than 5 s. */
export const about = (secs: number, after = '') =>
  `about ${secs < 60 ? `${Math.max(5, Math.round(secs / 5) * 5)} s` : secs < 5400 ? `${Math.round(secs / 60)} min` : `${Math.round(secs / 3600)} h`}${after ? ` ${after}` : ''}`;

/** A warning or an error: glyph and words, a way out where there is one. */
export function Note({ tone, children, actions, onClose }: { tone: 'watch' | 'risk'; children: ReactNode; actions?: ReactNode; onClose?: () => void }) {
  return (
    <div className={`note ${tone}`} role={tone === 'risk' ? 'alert' : undefined}>
      <Icon name={tone === 'risk' ? 'alert' : 'warn'} />
      <div className="note-body grow">
        <div>{children}</div>
        {actions && <div className="row">{actions}</div>}
      </div>
      {onClose && (
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <Icon name="x" size={14} />
        </button>
      )}
    </div>
  );
}

/** What went wrong, said plainly, with the browser's own words underneath when they differ. */
export function explain(raw: string): { text: string; raw?: string } {
  const say = (text: string) => ({ text, raw: raw === text ? undefined : raw });
  if (/quota|no space|not enough space|disk.*full/i.test(raw)) return say('The browser has no space left to store this. Free some disk space, then try again.');
  if (/NotAllowedError|permission|not allowed|SecurityError/i.test(raw)) return say('The browser was not allowed to use that folder. Pick another folder, or download a ZIP instead.');
  if (/Failed to fetch|NetworkError|network|load failed|ERR_/i.test(raw)) return say('The download stopped. Check the network, then try again.');
  if (/Wrong password/i.test(raw)) return say('That password is wrong. Check for typos and try again.');
  if (/needs its password/i.test(raw)) return say('This key file is locked. Type the password you saw when you saved the copy.');
  if (/Not a restore file/i.test(raw)) return say('This is not a key file. Key files end in .antasar.');
  if (/out of memory|allocation failed|Array buffer allocation/i.test(raw)) return say('The browser ran out of memory. Close other tabs, or mask fewer files at a time.');
  return { text: raw };
}

export function Problem({ message, actions, onClose }: { message: string; actions?: ReactNode; onClose?: () => void }) {
  const e = explain(message);
  return (
    <Note tone="risk" actions={actions} onClose={onClose}>
      {e.text}
      {e.raw && <span className="meta block">{e.raw}</span>}
    </Note>
  );
}

/** A password shown as dots, with reveal and copy. */
export function Secret({ value, onCopy }: { value: string; onCopy: () => void }) {
  const [shown, setShown] = useState(false);
  return (
    <span className="secret">
      <code>{shown ? value : '•'.repeat(Math.min(value.length, 14))}</code>
      <button type="button" className="icon-btn" aria-label={shown ? 'Hide password' : 'Show password'} onClick={() => setShown(!shown)}>
        <Icon name={shown ? 'eyeOff' : 'eye'} size={14} />
      </button>
      <button type="button" className="icon-btn" aria-label="Copy password" onClick={onCopy}>
        <Icon name="copy" size={14} />
      </button>
    </span>
  );
}

// ---- files left out ---------------------------------------------------------------------------------------------

/** Why a file is left out, as a short group name and as one line for its preview. */
export const REASON: Record<string, [string, string]> = {
  image: ['Pictures', 'What a picture shows cannot be checked, so it is left out.'],
  video: ['Audio and video', 'Audio and video are left out.'],
  unsupported: ['Types the app cannot read', 'The app cannot read this type of file, so it is left out.'],
  'too-large': ['Larger than 512 MB', 'It is larger than 512 MB, so it is left out.'],
  encrypted: ['Locked with a password', 'It is locked with a password, so it is left out.'],
  macros: ['Office files with macros', 'Office files with macros are left out.'],
  scanned: ['Scanned pages', 'Its text is a picture of a page, which the app cannot read, so it is left out.'],
  'zip-password': ['ZIP files with a password', 'A ZIP file with a password is left out.'],
  corrupt: ['Damaged files', 'The file is damaged, so it is left out.'],
  unsafe: ['Could not be masked safely', 'It could not be masked safely, so it is left out.'],
  error: ['Could not be read', 'It could not be read, so it is left out.'],
};

/** The files left out, grouped by why, behind one line that says how many. A file that failed a check says what
 * failed: that can name a real value, so it is shown here, on this computer, and never in the list of changes.
 * With onSave, such a file can be saved anyway: the user reads what the check found and decides. */
export function LeftOut({ list, onSave }: { list: FileResult[]; onSave?: (path: string) => void }) {
  if (!list.length) return null;
  const by = new Map<string, FileResult[]>();
  for (const f of list) by.set(f.reason ?? 'error', [...(by.get(f.reason ?? 'error') ?? []), f]);
  return (
    <details className="fold">
      <summary>
        <Icon name="ban" size={14} />
        <span>{plural(list.length, 'file', 'files')} left out</span>
        <Icon name="chevron" size={14} className="caret" />
      </summary>
      <div className="fold-body">
        {[...by].map(([reason, fs]) => (
          <div key={reason}>
            <div className="row between">
              <span>{REASON[reason]?.[0] ?? reason}</span>
              <span className="meta num">{en(fs.length)}</span>
            </div>
            {onSave && fs.some((f) => f.held) ? (
              <>
                <p className="meta">Save one anyway only if what the check found is not personal data, such as a product name.</p>
                <ul className="paths held">
                  {fs.map((f) => (
                    <li key={f.path}>
                      <span>
                        {f.path}: {f.detail}
                      </span>
                      {f.held && (
                        <button className="link sm" onClick={() => onSave(f.path)}>
                          Save anyway
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <Paths list={fs.map((f) => (f.detail && (reason === 'unsafe' || reason === 'error') ? `${f.path}: ${f.detail}` : f.path))} />
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

export const Paths = ({ list }: { list: string[] }) => (
  <ul className="paths">
    {list.slice(0, 50).map((p) => (
      <li key={p}>{p}</li>
    ))}
    {list.length > 50 && <li>and {en(list.length - 50)} more, all in the list of changes</li>}
  </ul>
);

// ---- file picker for the preview ----------------------------------------------------------------------------------

/** The file in view, and a list to pick another: type to find, grouped by folder, files left out marked. */
export function FilePicker({ files, value, onPick, skipped, pictures }: { files: string[]; value: string; onPick: (p: string) => void; skipped: Set<string>; pictures: Set<string> }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (q ? files.filter((f) => f.toLowerCase().includes(q)) : files).slice(0, 200);
  }, [files, query]);
  const pick = (p: string) => {
    onPick(p);
    setOpen(false);
    setQuery('');
  };
  let lastFolder: string | undefined;
  return (
    <div className="picker" ref={box} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button type="button" className="picker-btn" aria-haspopup="listbox" aria-expanded={open} title={value} onClick={() => setOpen(!open)}>
        {value ? <FileIcon path={value} /> : <Icon name="file" />}
        <span className="clip">
          {baseName(value) || 'Choose a file'}
          {folderOf(value) && <span className="meta"> in {baseName(folderOf(value))}</span>}
        </span>
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="pop">
          {files.length > 8 && (
            <div className="pop-search">
              <Icon name="search" size={14} />
              <input
                autoFocus
                type="search"
                aria-label="Find a file"
                placeholder={`Find in ${en(files.length)} files`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && shown[0] && pick(shown[0])}
              />
            </div>
          )}
          <div className="pop-list" role="listbox" aria-label="Files">
            {shown.map((f) => {
              const folder = folderOf(f);
              const head = folder !== lastFolder ? ((lastFolder = folder), true) : false;
              return (
                <div key={f}>
                  {head && folder && <div className="pop-folder meta clip">{baseName(folder)}</div>}
                  <button type="button" role="option" aria-selected={f === value} className={`pop-item ${skipped.has(f) ? 'off' : ''}`} onClick={() => pick(f)}>
                    <FileIcon path={f} />
                    <span className="clip grow">{baseName(f)}</span>
                    {pictures.has(f) && <Icon name="image" size={14} />}
                    {skipped.has(f) && <span className="meta">left out</span>}
                  </button>
                </div>
              );
            })}
            {!shown.length && <div className="pop-empty meta">No file matches.</div>}
            {shown.length === 200 && <div className="pop-empty meta">Type to find more.</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- choosing files ---------------------------------------------------------------------------------------------

/**
 * A button that picks files or a folder. Chrome and Edge read a folder through the File System Access API,
 * which asks "let this site view files?" instead of the input's "upload 18,000 files to this site?".
 * Other browsers use the input (webkitdirectory works in Chrome, Edge, Firefox and Safari).
 */
export function PickButton({ folder, primary, label, onFiles }: { folder?: boolean; primary?: boolean; label: string; onFiles: (f: Promise<InputFile[]>) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (folder) ref.current?.setAttribute('webkitdirectory', '');
  }, [folder]);
  const pick = async () => {
    const picker = (window as unknown as { showDirectoryPicker?: (o: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
    if (!folder || !picker) return ref.current?.click();
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await picker({ mode: 'read', id: 'source' });
    } catch {
      return; // cancelled
    }
    onFiles(filesFromHandle(dir));
  };
  return (
    <>
      <button type="button" className={primary ? 'btn pri' : 'btn outline'} onClick={pick}>
        <Icon name={folder ? 'folder' : 'file'} />
        {label}
      </button>
      <input
        ref={ref}
        type="file"
        multiple
        hidden
        data-testid={folder ? 'folder-input' : 'files-input'}
        onChange={(e) => {
          onFiles(Promise.resolve([...(e.target.files ?? [])].map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file }))));
          e.target.value = '';
        }}
      />
    </>
  );
}

/** Every file below a folder chosen with the File System Access API, paths starting with the folder's name. */
async function filesFromHandle(dir: FileSystemDirectoryHandle): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const walk = async (d: FileSystemDirectoryHandle, path: string): Promise<void> => {
    for await (const h of (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
      if (h.kind === 'file') out.push({ path: path + h.name, file: await (h as FileSystemFileHandle).getFile() });
      else await walk(h as FileSystemDirectoryHandle, `${path}${h.name}/`);
    }
  };
  await walk(dir, `${dir.name}/`);
  return out;
}

/**
 * The files sorted by path, so the copy comes out the same however they were picked; a second file of the same
 * path (files dragged from search results can share one) gets " (2)" before its extension, as it would drop out of the copy.
 */
export function distinctFiles(files: InputFile[]): InputFile[] {
  const byPath = (a: InputFile, b: InputFile) => a.path.localeCompare(b.path);
  const taken = new Set(files.map((f) => f.path));
  const seen = new Set<string>();
  const out = files.map((f) => {
    if (!seen.has(f.path)) return seen.add(f.path), f;
    const slash = f.path.lastIndexOf('/');
    const dot = f.path.lastIndexOf('.');
    const [stem, ext] = dot > slash + 1 ? [f.path.slice(0, dot), f.path.slice(dot)] : [f.path, ''];
    let n = 2;
    while (taken.has(`${stem} (${n})${ext}`)) n++;
    const path = `${stem} (${n})${ext}`;
    taken.add(path);
    return { ...f, path };
  });
  return out.sort(byPath);
}

/** Files and folders dropped on the page, with their paths. */
export async function filesFromDrop(dt: DataTransfer): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const walk = async (entry: FileSystemEntry, path: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ path: path + entry.name, file });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${path}${entry.name}/`);
      }
    }
  };
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => !!e);
  for (const e of entries) await walk(e, '');
  return out;
}

// ---- small helpers ----------------------------------------------------------------------------------------------

export type Toast = { text: string; action?: { label: string; run: () => void }; at: number };

/** An event as a toast; with an action (Undo) it stays a little longer. */
export function useToast(): [Toast | null, (text: string, action?: Toast['action'], ms?: number) => void] {
  const [toast, setToast] = useState<Toast | null>(null);
  const timer = useRef<number>(undefined);
  return [
    toast,
    (text, action, ms) => {
      setToast(text ? { text, action, at: Date.now() } : null);
      clearTimeout(timer.current);
      if (text) timer.current = window.setTimeout(() => setToast(null), ms ?? (action ? 7000 : 3000));
    },
  ];
}

export function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

/**
 * Four groups of four letters and digits, 80 bits: easy to write down, far out of reach of guessing even
 * with the key file in hand. No 0, O, 1 or I to mix up. 32 signs, so a random byte's low 5 bits pick one evenly.
 */
export function suggestPassword(): string {
  const abc = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const r = crypto.getRandomValues(new Uint8Array(16));
  return [...r].map((b, i) => (i && i % 4 === 0 ? '-' : '') + abc[b & 31]).join('');
}

/** report.docx → report (real names).docx */
export function realNamesName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (real names)${name.slice(dot)}` : `${name} (real names)`;
}

/** The part of a key file the screens keep: its name and bytes, the password typed, and what the worker said of it. */
export type Key = { name: string; bytes: ArrayBuffer; password: string; state?: 'ok' | 'locked' | 'wrong' | 'invalid'; created?: string };

/** One line on a key file, as the slot shows it under its name. */
export function keyLine(k: Key): string {
  if (k.state === 'ok') return `Made on ${new Date(k.created!).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}. Ready.`;
  if (k.state === 'locked') return 'Locked. Type the password you saw when you saved the copy.';
  if (k.state === 'wrong') return 'That password is wrong. Check for typos and try again.';
  if (k.state === 'invalid') return 'This is not a key file. Key files end in .antasar.';
  return 'Checking';
}
