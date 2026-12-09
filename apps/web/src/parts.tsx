// Small building blocks of the screens: icons, controls, the file tree, the file picker and the previews.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Edit, FileResult, PreviewSegment } from '@antasar/mask-core';
import type { InputFile } from './protocol.ts';

export const en = (n: number) => Math.round(n).toLocaleString('en-US');
export const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${en(n / 1e6)} MB`);
export const plural = (n: number, one: string, many: string) => `${en(n)} ${n === 1 ? one : many}`;
export const today = () => new Date().toISOString().slice(0, 10);
export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();

export const MEDIA = /\.(png|jpe?g|gif|bmp|tiff?|webp|heic|ico|emf|wmf|svg|mp4|mov|avi|mkv|wmv|mp3|wav|m4a|webm)$/i;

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
  lock: (
    <>
      <rect width="18" height="11" x="3" y="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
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
  return MEDIA.test(path) ? 'image' : (KIND_OF_EXT[extOf(path)] ?? 'file');
}
const KIND_ICON: Record<FileKind, IconName> = { text: 'text', sheet: 'sheet', slides: 'slides', mail: 'mail', data: 'data', pdf: 'text', image: 'image', archive: 'archive', file: 'file' };
export const FileIcon = ({ path }: { path: string }) => <Icon name={KIND_ICON[fileKind(path)]} />;

// ---- text with its replacements -------------------------------------------------------------------------------

const TAG = /^\[[a-z-]+\]$/;

/** A stand-in as the copy shows it: [phone] as a tag, [[Jonas Becker]] with quiet brackets. */
export function StandIn({ text }: { text: string }) {
  if (TAG.test(text)) return <span className="tag">{text}</span>;
  const m = /^\[\[([\s\S]*)\]\]$/.exec(text);
  return <span className="sub">{m ? (<><i>[[</i>{m[1]}<i>]]</i></>) : text}</span>;
}

/** Text with its edits: the originals marked (before) or the stand-ins shown (after). */
export function Marked({ text, edits, mode }: { text: string; edits: Edit[]; mode: 'before' | 'after' }) {
  const out: ReactNode[] = [];
  let at = 0;
  edits.forEach((e, i) => {
    out.push(text.slice(at, e.start));
    out.push(mode === 'before' ? <mark key={i}>{text.slice(e.start, e.end)}</mark> : <StandIn key={i} text={e.text} />);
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

// ---- controls ---------------------------------------------------------------------------------------------------

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" className={v === value ? 'on' : ''} aria-pressed={v === value} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export function Bar({ done, total }: { done: number; total: number }) {
  const pct = total ? Math.min(100, (100 * done) / total) : 0;
  return (
    <div className="prog" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Time left in a phase, from its rate since the phase started. Empty until there is a rate to go by. */
export function useTimeLeft(phase: string | undefined, done: number, total: number): string {
  const start = useRef({ phase, t: Date.now(), done });
  if (start.current.phase !== phase) start.current = { phase, t: Date.now(), done };
  const secs = (Date.now() - start.current.t) / 1000;
  const rate = secs > 3 ? (done - start.current.done) / secs : 0;
  if (!(rate > 0) || done >= total) return '';
  const left = (total - done) / rate;
  return left < 60 ? `about ${Math.max(5, Math.round(left / 5) * 5)} s left` : left < 5400 ? `about ${Math.round(left / 60)} min left` : `about ${Math.round(left / 3600)} h left`;
}

/** A warning or an error: glyph and words, a way out where there is one. */
export function Note({ tone, children, actions }: { tone: 'watch' | 'risk' | 'info'; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className={`note ${tone}`} role={tone === 'risk' ? 'alert' : undefined}>
      <Icon name={tone === 'risk' ? 'alert' : tone === 'watch' ? 'warn' : 'lock'} />
      <div className="note-body">
        <div>{children}</div>
        {actions && <div className="row">{actions}</div>}
      </div>
    </div>
  );
}

/** What went wrong, said plainly, with the browser's own words underneath when they differ. */
export function explain(raw: string): { text: string; raw?: string } {
  const say = (text: string) => ({ text, raw: raw === text ? undefined : raw });
  if (/quota|no space|not enough space|disk.*full/i.test(raw)) return say('The browser has no space left to store this. Free some disk space, then try again.');
  if (/NotAllowedError|permission|not allowed|SecurityError/i.test(raw)) return say('The browser was not allowed to use that folder. Pick another folder, or download a ZIP instead.');
  if (/Failed to fetch|NetworkError|network|load failed|ERR_/i.test(raw)) return say('The download stopped. Check the network, then try again.');
  if (/Wrong password/i.test(raw)) return say('That password does not open this restore file.');
  if (/needs its password/i.test(raw)) return say('This restore file is locked. Type its password.');
  if (/Not a restore file/i.test(raw)) return say('This is not a restore file from antasar Mask.');
  if (/out of memory|allocation failed|Array buffer allocation/i.test(raw)) return say('The browser ran out of memory. Close other tabs, or mask fewer files at a time.');
  if (/webgpu|gpu|device (was )?lost/i.test(raw)) return say('The graphics card stopped the AI model. Try again, or scan without it.');
  return { text: raw };
}

export function Problem({ message, actions }: { message: string; actions?: ReactNode }) {
  const e = explain(message);
  return (
    <Note tone="risk" actions={actions}>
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

// ---- files not copied -------------------------------------------------------------------------------------------

/** Why a file is not copied, as a short group name and as one line for its preview. */
export const REASON: Record<string, [string, string]> = {
  image: ['Pictures', 'Pictures are not copied: what they show cannot be checked.'],
  video: ['Audio and video', 'Audio and video are not copied.'],
  unsupported: ['File types it cannot read', 'The app cannot read this type of file, so it is not copied.'],
  'too-large': ['Larger than 512 MB', 'Larger than 512 MB, so it is not copied.'],
  encrypted: ['Password protected', 'It is protected by a password, so it is not copied.'],
  macros: ['Office files with macros', 'Office files with macros are not copied.'],
  scanned: ['Scanned pages', 'Its text is inside pictures of pages and cannot be checked, so it is not copied.'],
  'zip-password': ['ZIP files with a password', 'A ZIP file with a password is not copied.'],
  unsafe: ['Could not be masked safely', 'It could not be masked safely, so it is not copied.'],
  error: ['Could not be read', 'It could not be read, so it is not copied.'],
  system: ['System files', 'A system file, not copied.'],
};

/** The files left out, grouped by why, behind one line that says how many. */
export function NotCopied({ list, open }: { list: FileResult[]; open?: boolean }) {
  if (!list.length) return null;
  const by = new Map<string, FileResult[]>();
  for (const f of list) by.set(f.reason ?? 'error', [...(by.get(f.reason ?? 'error') ?? []), f]);
  return (
    <details className="fold" open={open}>
      <summary>
        <Icon name="ban" size={14} />
        <span>{plural(list.length, 'file is', 'files are')} not copied</span>
        <Icon name="chevron" size={14} className="caret" />
      </summary>
      <div className="fold-body">
        {[...by].map(([reason, fs]) => (
          <div key={reason} className="reason">
            <div className="row between">
              <span>{REASON[reason]?.[0] ?? reason}</span>
              <span className="meta num">{en(fs.length)}</span>
            </div>
            <ul>
              {fs.slice(0, 50).map((f) => (
                <li key={f.path} title={f.detail}>
                  {f.path}
                </li>
              ))}
              {fs.length > 50 && <li>and {en(fs.length - 50)} more, all in the report</li>}
            </ul>
          </div>
        ))}
      </div>
    </details>
  );
}

// ---- the chosen folder ------------------------------------------------------------------------------------------

/** The chosen folder as a short tree: top folders with their file counts; pictures and videos are listed, not read. */
export function Tree({ files }: { files: InputFile[] }) {
  const root = files[0]?.path.includes('/') ? files[0].path.split('/')[0]! : '';
  const folders = new Map<string, { n: number; media: number }>();
  for (const f of files) {
    const parts = f.path.split('/');
    const key = parts.length > 2 ? parts[1]! : parts.length === 2 && root ? '' : parts[0]!;
    const e = folders.get(key) ?? { n: 0, media: 0 };
    e.n++;
    if (MEDIA.test(f.path)) e.media++;
    folders.set(key, e);
  }
  const media = files.filter((f) => MEDIA.test(f.path)).length;
  const bytes = files.reduce((n, f) => n + f.file.size, 0);
  const rows = [...folders].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  return (
    <div className="tree">
      {root && (
        <div className="node root">
          <Icon name="folder" />
          <strong className="clip">{root}</strong>
        </div>
      )}
      {rows.slice(0, 40).map(([name, e]) => {
        const isFolder = name !== '' && (!!root || e.n > 1);
        return (
          <div key={name} className={`node ${root ? 'child' : ''} ${e.media === e.n ? 'off' : ''}`}>
            {isFolder ? <Icon name="folder" /> : <FileIcon path={name} />}
            <span className="clip">{name || 'Files in the top folder'}</span>
            <span className="meta num">{e.media === e.n ? 'not copied' : en(e.n)}</span>
          </div>
        );
      })}
      {rows.length > 40 && <div className="node child meta">and {rows.length - 40} more folders</div>}
      <div className="tree-sum">
        <span>
          <strong>{plural(files.length - media, 'file', 'files')}</strong> to read, {mb(bytes)}
        </span>
        {media > 0 && <span className="meta">{plural(media, 'picture or video is', 'pictures and videos are')} not copied</span>}
      </div>
    </div>
  );
}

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
      <button type="button" className="picker-btn" aria-haspopup="listbox" aria-expanded={open} aria-label="File to preview" onClick={() => setOpen(!open)}>
        {value ? <FileIcon path={value} /> : <Icon name="file" />}
        <span className="clip">
          <span>{baseName(value) || 'Choose a file'}</span>
          {folderOf(value) && <span className="meta"> {folderOf(value)}</span>}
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
                  {head && folder && <div className="pop-folder meta clip">{folder}</div>}
                  <button type="button" role="option" aria-selected={f === value} className={`pop-item ${skipped.has(f) ? 'off' : ''}`} onClick={() => pick(f)}>
                    <FileIcon path={f} />
                    <span className="clip">{baseName(f)}</span>
                    {pictures.has(f) && <Icon name="image" size={14} className="flag" />}
                    {skipped.has(f) && <span className="meta">not copied</span>}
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

// ---- previews ---------------------------------------------------------------------------------------------------
//
// Limits, so every file type behaves the same way each time:
// - text, Word, Markdown, PDF text, mails and JSON: the text as a page, the replacements marked
// - CSV, Excel and the tables inside documents: a small table, the first 50 rows
// - PowerPoint: one card per slide, its notes folded
// - PDF pages as pictures: PageImages, once the worker renders them
// - anything else: no preview, one line on what happened to the file

type Mode = 'before' | 'after';
type Seg = PreviewSegment;
const OFF_PAGE = new Set(['metadata', 'author', 'attribute', 'file-name', 'json-key']);
/** Text the reader does not see on the page: properties, comment authors, link targets, header fields. */
const offPage = (s: Seg) => OFF_PAGE.has(s.kind) || (s.kind === 'text' && !!s.field && s.field !== 'sheet');
const isCell = (s: Seg) => s.kind === 'cell' || s.kind === 'header-cell';
const ROWS = 50;

export function Preview({ path, segments, mode, more }: { path: string; segments: Seg[]; mode: Mode; more: boolean }) {
  const kind = fileKind(path);
  const ext = extOf(path);
  const slides = kind === 'slides' && segments.some((s) => s.loc?.startsWith('ppt/slides/'));
  const visible = (s: Seg) => !offPage(s) && (!slides || /^ppt\/(slides|notesSlides)\//.test(s.loc ?? ''));
  const hidden = segments.filter((s) => !visible(s) && s.edits.length && !(kind === 'sheet' && s.field === 'sheet'));
  const shown = segments.filter(visible);
  let body: ReactNode;
  if (!shown.length) body = <Empty line={hidden.length ? 'This file has no text on its pages. The changes below are all there is.' : 'No text in this file. It is copied as it is.'} />;
  else if (slides) body = <Slides segments={shown} mode={mode} />;
  else if (kind === 'sheet') body = <Sheets segments={segments} mode={mode} />;
  else if (kind === 'mail') body = <MailPage segments={shown} mode={mode} />;
  else if (ext === 'json') body = <Records segments={shown} mode={mode} />;
  else body = <TextPages segments={shown} mode={mode} markdown={ext === 'md'} />;
  return (
    <>
      {body}
      {more && <p className="meta center">The preview shows the start of the file.</p>}
      {hidden.length > 0 && (
        <details className="fold off-page">
          <summary>
            <span>
              {plural(hidden.length, 'more change', 'more changes')} in document properties, comments and links
            </span>
            <Icon name="chevron" size={14} className="caret" />
          </summary>
          <div className="fold-body">
            {hidden.slice(0, 100).map((s, i) => (
              <p key={i}>
                <span className="meta">{label(s.field ?? s.kind)} </span>
                <Marked text={s.text} edits={s.edits} mode={mode} />
              </p>
            ))}
          </div>
        </details>
      )}
    </>
  );
}

const label = (field: string) => field.replace(/^.*[.:]/, '').replace(/([a-z])([A-Z])/g, '$1 $2');

export function Empty({ line, icon = 'file' }: { line: string; icon?: IconName }) {
  return (
    <div className="empty">
      <Icon name={icon} size={24} />
      <p>{line}</p>
    </div>
  );
}

/** A file with no preview: what happened to it instead. */
export function NoPreview({ reason }: { reason?: string }) {
  return <Empty icon="ban" line={`No preview for this file. ${REASON[reason ?? 'error']?.[1] ?? 'It is not copied.'}`} />;
}

type Block = { type: 'p' | 'h'; s: Seg; level?: number } | { type: 'table'; cells: Seg[] };

/** Where a cell's table is: the record or location without its row (and cell) part. */
const tableOf = (s: Seg) => (s.record ?? s.loc ?? '').replace(/(!r\d+(c\d+)?|\/r\d+|^row\d+|!?[A-Z]{1,3}\d+)$/, '');

function blocks(segs: Seg[], markdown = false): Block[] {
  const out: Block[] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (isCell(s)) {
      if (last?.type === 'table' && tableOf(last.cells[0]!) === tableOf(s)) last.cells.push(s);
      else out.push({ type: 'table', cells: [s] });
    } else if (s.kind === 'subject') out.push({ type: 'h', s, level: 1 });
    else if (markdown && /^#{1,6}\s/.test(s.text)) {
      const n = /^#+\s+/.exec(s.text)![0].length;
      out.push({ type: 'h', s: { ...s, text: s.text.slice(n), edits: s.edits.map((e) => ({ ...e, start: e.start - n, end: e.end - n })).filter((e) => e.start >= 0) }, level: s.text.startsWith('##') ? 2 : 1 });
    } else out.push({ type: 'p', s });
  }
  return out;
}

function Flow({ segs, mode, markdown }: { segs: Seg[]; mode: Mode; markdown?: boolean }) {
  return (
    <>
      {blocks(segs, markdown).map((b, i) =>
        b.type === 'table' ? (
          <MiniTable key={i} cells={b.cells} mode={mode} />
        ) : b.type === 'h' ? (
          <h3 key={i} className={b.level === 1 ? 'doc-h1' : 'doc-h2'}>
            <Marked text={b.s.text} edits={b.s.edits} mode={mode} />
          </h3>
        ) : (
          <p key={i}>
            <Marked text={b.s.text} edits={b.s.edits} mode={mode} />
          </p>
        ),
      )}
    </>
  );
}

/** Embedded files (mail attachments, ZIP entries) carry "name>" in front of their location. */
function byPart(segs: Seg[]): { main: Seg[]; parts: [string, Seg[]][] } {
  const main: Seg[] = [];
  const parts = new Map<string, Seg[]>();
  for (const s of segs) {
    const at = s.loc?.indexOf('>') ?? -1;
    if (at < 0) main.push(s);
    else {
      const k = s.loc!.slice(0, at);
      parts.set(k, [...(parts.get(k) ?? []), s]);
    }
  }
  return { main, parts: [...parts] };
}

function Parts({ parts, mode, inMail }: { parts: [string, Seg[]][]; mode: Mode; inMail: boolean }) {
  // the name of an embedded file can hold a real name: show its type only
  return (
    <>
      {parts.map(([name, segs], i) => (
        <section key={name} className="paper part">
          <h4 className="part-h meta">
            <Icon name={inMail ? 'clip' : 'archive'} size={14} />
            {inMail ? `Attachment ${i + 1}` : `File ${i + 1} in the archive`}, .{extOf(name)}
          </h4>
          <Flow segs={segs} mode={mode} />
        </section>
      ))}
    </>
  );
}

function TextPages({ segments, mode, markdown }: { segments: Seg[]; mode: Mode; markdown: boolean }) {
  const { main, parts } = byPart(segments);
  // PDF text comes per page (p3#b0): one sheet per page
  const pages = new Map<string, Seg[]>();
  for (const s of main) {
    const k = /^p(\d+)#/.exec(s.loc ?? '')?.[1] ?? '';
    pages.set(k, [...(pages.get(k) ?? []), s]);
  }
  return (
    <div className="papers">
      {[...pages].map(([page, segs]) => (
        <article key={page} className="paper">
          <Flow segs={segs} mode={mode} markdown={markdown} />
          {page && <span className="page-no meta">{page}</span>}
        </article>
      ))}
      <Parts parts={parts} mode={mode} inMail={false} />
    </div>
  );
}

type Person = { name?: Seg; addr?: Seg; rec?: string };
const isAddr = (t: string) => /^[^\s@]+@[^\s@]+$/.test(t.trim());
const same = (a?: Seg, b?: Seg) => !!a && !!b && a.text.trim().toLowerCase() === b.text.trim().toLowerCase();

/** A mail as Outlook shows it: From, To and Cc once each, the subject, the body once (not plain, HTML and RTF). */
function MailPage({ segments, mode }: { segments: Seg[]; mode: Mode }) {
  const { main, parts } = byPart(segments);
  const fields = new Map<string, Person[]>();
  let cur: Person | undefined;
  for (const s of main.filter((s) => s.kind === 'mail-header')) {
    const f = s.field ?? 'From';
    const list = fields.get(f) ?? [];
    fields.set(f, list);
    if (!cur || cur.rec === undefined || cur.rec !== s.record || !list.includes(cur)) list.push((cur = { rec: s.record }));
    const slot = isAddr(s.text) ? 'addr' : 'name';
    if (!cur[slot]) cur[slot] = s;
  }
  for (const [f, list] of fields) {
    const merged: Person[] = [];
    for (const p of list) {
      const twin = merged.find((m) => same(m.name, p.name) || same(m.addr, p.addr));
      if (twin) (twin.name ??= p.name), (twin.addr ??= p.addr);
      else if (p.name || p.addr) merged.push(p);
    }
    fields.set(f, merged);
  }
  const order = ['From', 'To', 'Cc', 'Bcc'];
  const heads = [...fields].sort(([a], [b]) => (order.indexOf(a) + 1 || 9) - (order.indexOf(b) + 1 || 9));
  const subject = main.find((s) => s.kind === 'subject');
  // plain, HTML and RTF bodies say the same: keep each paragraph once
  const seen = new Set<string>();
  const body = main.filter((s) => {
    if (s.kind === 'mail-header' || s.kind === 'subject' || seen.has(s.text.trim())) return false;
    seen.add(s.text.trim());
    return true;
  });
  const m = (s?: Seg) => s && <Marked text={s.text} edits={s.edits} mode={mode} />;
  return (
    <div className="papers">
      <article className="paper mail">
        {subject && <h3 className="doc-h1">{m(subject)}</h3>}
        <dl className="mail-head">
          {heads.map(([f, people]) => (
            <div key={f}>
              <dt className="meta">{f}</dt>
              <dd>
                {people.map((p, i) => (
                  <span key={i}>
                    {i > 0 && ', '}
                    {m(p.name)}
                    {p.name && p.addr && ' '}
                    {p.addr && (p.name ? <span className="meta">&lt;{m(p.addr)}&gt;</span> : m(p.addr))}
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
        <Flow segs={body} mode={mode} />
      </article>
      <Parts parts={parts} mode={mode} inMail />
    </div>
  );
}

/** Jira and Azure DevOps JSON: each record (an issue, a work item) as a short list of its fields. */
function Records({ segments, mode }: { segments: Seg[]; mode: Mode }) {
  const recs = new Map<string, Seg[]>();
  for (const s of segments) {
    const k = /^[^.[]*(\[\d+\])?/.exec(s.loc ?? s.record ?? '')?.[0] ?? '';
    recs.set(k, [...(recs.get(k) ?? []), s]);
  }
  const list = [...recs];
  return (
    <div className="papers">
      {list.slice(0, 20).map(([k, segs]) => (
        <article key={k} className="paper">
          <dl className="fields">
            {segs.slice(0, 40).map((s, i) => (
              <div key={i}>
                <dt className="meta clip" title={s.field}>
                  {(s.field ?? k).replace(/\[\d*\]/g, '').split('.').slice(-2).join(' ')}
                </dt>
                <dd>
                  <Marked text={s.text} edits={s.edits} mode={mode} />
                </dd>
              </div>
            ))}
          </dl>
        </article>
      ))}
      {list.length > 20 && <p className="meta center">The preview shows the first 20 of {en(list.length)} records.</p>}
    </div>
  );
}

/** Row and column of a cell from its location: Excel and CSV give A1-style references, Markdown r2c3. */
function cellPos(s: Seg): { row?: number; col?: number } {
  const loc = s.loc ?? '';
  const a1 = /(?:^|!)([A-Z]{1,3})(\d+)$/.exec(loc);
  if (a1) return { row: Number(a1[2]), col: [...a1[1]!].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) };
  const rc = /r(\d+)c(\d+)$/.exec(loc);
  if (rc) return { row: Number(rc[1]), col: Number(rc[2]) };
  const r = /(?:\/r|!r|^row)(\d+)$/.exec(s.record ?? '');
  return { row: r ? Number(r[1]) : undefined };
}

/** A table without editing: the header row stays in view, columns fit their content up to a width, full text on hover. */
export function MiniTable({ cells, mode, numbers }: { cells: Seg[]; mode: Mode; numbers?: boolean }) {
  const rows = new Map<string, { n?: number; head: boolean; cells: Map<number, Seg> }>();
  let order = 0;
  for (const s of cells) {
    const { row, col } = cellPos(s);
    const key = row !== undefined ? `n${row}` : (s.record ?? `o${order++}`);
    const r = rows.get(key) ?? { n: row, head: s.kind === 'header-cell', cells: new Map() };
    rows.set(key, r);
    r.cells.set(col ?? r.cells.size + 1, s);
  }
  const all = [...rows.values()];
  const head = all[0]?.head ? all[0] : undefined;
  const body = all.filter((r) => r !== head);
  const cols = [...new Set(all.flatMap((r) => [...r.cells.keys()]))].sort((a, b) => a - b);
  const td = (s: Seg | undefined, k: number, th?: boolean) => {
    const Tag = th ? 'th' : 'td';
    return (
      <Tag key={k} tabIndex={s && !th ? 0 : undefined} title={s && (mode === 'before' ? s.text : applied(s.text, s.edits))}>
        {s && <Marked text={s.text} edits={s.edits} mode={mode} />}
      </Tag>
    );
  };
  return (
    <div className="grid">
      <table>
        {head && (
          <thead>
            <tr>
              {numbers && <th className="rn" />}
              {cols.map((c) => td(head.cells.get(c), c, true))}
            </tr>
          </thead>
        )}
        <tbody>
          {body.slice(0, ROWS).map((r, i) => (
            <tr key={i}>
              {numbers && <td className="rn">{r.n ?? i + 1}</td>}
              {cols.map((c) => td(r.cells.get(c), c))}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > ROWS && <p className="meta grid-more">The preview shows the first {ROWS} of {en(body.length)} rows.</p>}
    </div>
  );
}

/** Excel and CSV: one table per sheet, sheet names as tabs. */
function Sheets({ segments, mode }: { segments: Seg[]; mode: Mode }) {
  const names = segments.filter((s) => s.kind === 'subject' && s.field === 'sheet');
  const sheets = new Map<string, Seg[]>();
  for (const s of segments.filter(isCell)) sheets.set(tableOf(s), [...(sheets.get(tableOf(s)) ?? []), s]);
  const keys = [...sheets.keys()];
  const [at, setAt] = useState(0);
  const key = keys[Math.min(at, keys.length - 1)];
  if (key === undefined) return <TextPages segments={segments.filter((s) => !offPage(s))} mode={mode} markdown={false} />;
  return (
    <div className="papers">
      {keys.length > 1 && (
        <div className="tabs" role="tablist" aria-label="Sheets">
          {keys.map((k, i) => {
            const n = names.find((s) => s.text === k);
            return (
              <button key={k} type="button" role="tab" aria-selected={k === key} className={k === key ? 'on' : ''} onClick={() => setAt(i)}>
                {n ? <Marked text={n.text} edits={n.edits} mode={mode} /> : k || `Sheet ${i + 1}`}
              </button>
            );
          })}
        </div>
      )}
      <div className="paper flush">
        <MiniTable cells={sheets.get(key)!} mode={mode} numbers />
      </div>
    </div>
  );
}

/** PowerPoint: one 16:9 card per slide, the first line as its title, the speaker notes folded. */
function Slides({ segments, mode }: { segments: Seg[]; mode: Mode }) {
  const slides = new Map<number, { body: Seg[]; notes: Seg[] }>();
  for (const s of segments) {
    const m = /^ppt\/(slides\/slide|notesSlides\/notesSlide)(\d+)\.xml/.exec(s.loc ?? '');
    if (!m) continue;
    const n = Number(m[2]);
    const e = slides.get(n) ?? { body: [], notes: [] };
    slides.set(n, e);
    if (m[1]!.startsWith('slides')) e.body.push(s);
    else if (!/^(\d+|‹#›)$/.test(s.text.trim())) e.notes.push(s);
  }
  return (
    <div className="papers">
      {[...slides].map(([n, { body, notes }]) => {
        const [title, ...rest] = body;
        return (
          <article key={n} className="slide">
            <div className="slide-frame">
              {title && !isCell(title) && (
                <h3 className="slide-title">
                  <Marked text={title.text} edits={title.edits} mode={mode} />
                </h3>
              )}
              <Flow segs={title && isCell(title) ? body : rest} mode={mode} />
              <span className="page-no meta">{n}</span>
            </div>
            {notes.length > 0 && (
              <details className="fold notes">
                <summary>
                  <span>Notes</span>
                  <Icon name="chevron" size={14} className="caret" />
                </summary>
                <div className="fold-body">
                  <Flow segs={notes} mode={mode} />
                </div>
              </details>
            )}
          </article>
        );
      })}
    </div>
  );
}

/**
 * PDF pages as pictures, before and after, stacked like the PDF.
 * TODO(worker): the worker will render the original and the masked PDF with MuPDF and send
 *   { type: 'pages'; path: string; before: ArrayBuffer[]; after: ArrayBuffer[] }   // PNG bytes, one per page
 * The page then makes object URLs (URL.createObjectURL(new Blob([b], { type: 'image/png' }))), passes them here and
 * revokes them when another file is chosen. Until that message exists, PDFs show the text page.
 */
export function PageImages({ before, after, mode }: { before?: string[]; after?: string[]; mode: Mode }) {
  const pages = (mode === 'before' ? before : after) ?? [];
  return (
    <div className="papers">
      {pages.map((src, i) => (
        <img key={i} className="paper page-img" src={src} alt={`Page ${i + 1}`} loading="lazy" />
      ))}
    </div>
  );
}

// ---- pictures inside documents --------------------------------------------------------------------------------

const enc = new TextEncoder();
const NEEDLES = { office: [enc.encode('/media/')], pdf: [enc.encode('/Subtype/Image'), enc.encode('/Subtype /Image')] };
const OFFICE = /\.(docx|docm|dotx|xlsx|xlsm|pptx|pptm|ppsx|potx)$/i;

function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  for (let i = hay.indexOf(needle[0]!); i >= 0 && i <= hay.length - needle.length; i = hay.indexOf(needle[0]!, i + 1)) {
    let k = 1;
    while (k < needle.length && hay[i + k] === needle[k]) k++;
    if (k === needle.length) return true;
  }
  return false;
}

/**
 * Which Office files and PDFs hold pictures, whose content the app does not check. Office files list their
 * pictures under /media/ in the ZIP directory at the end of the file (the last 128 KB are read); a PDF names
 * each picture /Subtype/Image in plain text (PDFs up to 64 MB are read). Mails report their own pictures.
 */
export async function findPictures(files: InputFile[], stop: () => boolean): Promise<Set<string>> {
  const out = new Set<string>();
  let n = 0;
  for (const f of files) {
    if (stop()) break;
    const pdf = /\.pdf$/i.test(f.path);
    if (!pdf && !OFFICE.test(f.path)) continue;
    if (pdf && f.file.size > 64e6) continue;
    try {
      const bytes = new Uint8Array(await (pdf ? f.file : f.file.slice(-131_072)).arrayBuffer());
      if (NEEDLES[pdf ? 'pdf' : 'office'].some((x) => contains(bytes, x))) out.add(f.path);
    } catch {
      /* a file that cannot be read again is reported by the scan */
    }
    if (++n % 20 === 0) await new Promise((r) => setTimeout(r));
  }
  return out;
}

// ---- choosing files ---------------------------------------------------------------------------------------------

/**
 * A button that picks files or a folder. Chrome and Edge read a folder through the File System Access API,
 * which asks "let this site view files?" instead of the input's "upload 18,000 files to this site?".
 * Other browsers use the input (webkitdirectory works in Chrome, Edge, Firefox and Safari).
 */
export function PickButton({ folder, primary, label, onFiles, accept }: { folder?: boolean; primary?: boolean; label: string; onFiles: (f: InputFile[]) => void; accept?: string }) {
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
    onFiles(await filesFromHandle(dir));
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
        accept={accept}
        data-testid={folder ? 'folder-input' : 'files-input'}
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])].map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file })));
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
  return out.sort((a, b) => a.path.localeCompare(b.path));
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

export type Toast = { text: string; action?: { label: string; run: () => void } };

/** An event as a toast; with an action (Undo) it stays a little longer. */
export function useToast(): [Toast | null, (text: string, action?: Toast['action']) => void] {
  const [toast, setToast] = useState<Toast | null>(null);
  const timer = useRef<number>(undefined);
  return [
    toast,
    (text, action) => {
      setToast(text ? { text, action } : null);
      clearTimeout(timer.current);
      if (text) timer.current = window.setTimeout(() => setToast(null), action ? 7000 : 2400);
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

export function copyText(text: string, toast: (s: string) => void, done = 'Copied') {
  navigator.clipboard.writeText(text).then(
    () => toast(done),
    () => toast('The browser does not allow copying here'),
  );
}

/** Four words from a short list and a number: easy to type, hard to guess. */
export function suggestPassword(): string {
  const words = 'Ahorn Birke Dachs Eule Fichte Garten Hafen Insel Jade Kiesel Linde Mond Nebel Otter Pinie Quelle Regen Salbei Tanne Ufer Veilchen Wolke Zeder Anker Brise Delta Erle Falke Gipfel Hirsch'.split(' ');
  const r = crypto.getRandomValues(new Uint32Array(5));
  return `${[0, 1, 2, 3].map((i) => words[r[i]! % words.length]).join('-')}-${10 + (r[4]! % 90)}`;
}

/** report.docx → report (real names).docx */
export function realNamesName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (real names)${name.slice(dot)}` : `${name} (real names)`;
}
