// Small building blocks of the screens: icons, controls, notes, the folder summary, the file picker and choosing files.

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Edit, FileResult } from '@antasar/mask-core';
import { isMedia } from '@antasar/mask-core/media';
import { SAVED_FLAGGED } from '@antasar/mask-core/outcome';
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
  download: <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />,
  upload: <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12" />,
  clip: <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />,
  shuffle: <path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22M18 2l4 4-4 4M2 6h1.9c1.5 0 2.9.9 3.6 2.2M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8M18 14l4 4-4 4" />,
  arrow: <path d="M5 12h14M12 5l7 7-7 7" />,
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </>
  ),
  building: <path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18ZM6 12H4a2 2 0 0 0-2 2v8h4M18 9h2a2 2 0 0 1 2 2v11h-4M10 6h4M10 10h4M10 14h4M10 18h4" />,
  pin: (
    <>
      <path d="M20 10c0 4.99-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 16 0" />
      <circle cx="12" cy="10" r="3" />
    </>
  ),
  hash: <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />,
  type: <path d="M4 7V4h16v3M9 20h6M12 4v16" />,
  swap: <path d="m16 3 4 4-4 4M20 7H4M8 21l-4-4 4-4M4 17h16" />,
  redact: (
    <>
      <rect width="18" height="6" x="3" y="9" />
      <path d="M3 4h10M3 20h14" />
    </>
  ),
  phone: <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />,
  card: (
    <>
      <rect width="20" height="14" x="2" y="5" rx="2" />
      <path d="M2 10h20" />
    </>
  ),
  code: <path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />,
  laptop: <path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16" />,
  sparkle: <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.1 2.1M15.6 15.6l2.1 2.1M6.3 17.7l2.1-2.1M15.6 8.4l2.1-2.1" />,
  files: <path d="M15 2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7ZM14 2v5h6M3 7v13a2 2 0 0 0 2 2h10" />,
  gift: <path d="M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z" />,
  info: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: 14 | 16 | 20 | 24; className?: string }) {
  return (
    <svg className={`icon ${className ?? ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[name]}
    </svg>
  );
}

/**
 * Pictograms for the choices: drawn on a 32 grid in two tones, a soft fill and a line, on a tinted tile.
 * f marks the parts that are filled.
 */
const f = { fill: 'currentColor', fillOpacity: 0.16 } as const;
const PICTS = {
  person: (
    <>
      <rect x="4" y="7" width="24" height="18" rx="2" {...f} />
      <circle cx="11.5" cy="14" r="2.8" />
      <path d="M7.2 21.2c.7-2.3 2.3-3.5 4.3-3.5s3.6 1.2 4.3 3.5M19 13h5M19 17h5M19 21h3" />
    </>
  ),
  company: (
    <>
      <path d="M6 27V7.5L15 5v22z" {...f} />
      <path d="M6 27V7.5L15 5v22M15 13h7v14M3.5 27h21M9.5 11h2M9.5 15h2M9.5 19h2M18 17h1M18 21h1" />
      <path d="M25 25.5s3.8-3.6 3.8-6.6a3.8 3.8 0 0 0-7.6 0c0 3 3.8 6.6 3.8 6.6z" fill="currentColor" />
      <circle cx="25" cy="18.9" r="1.2" fill="var(--tint-bg)" stroke="none" />
    </>
  ),
  bank: (
    <>
      <rect x="4" y="8" width="24" height="16" rx="2" {...f} />
      <rect x="4" y="8" width="24" height="16" rx="2" />
      <path d="M4 13h24M8 19h4M15 19h2" />
    </>
  ),
  address: (
    <>
      <path d="M16 28s8-7.4 8-13.6a8 8 0 0 0-16 0C8 20.6 16 28 16 28z" {...f} />
      <path d="M16 28s8-7.4 8-13.6a8 8 0 0 0-16 0C8 20.6 16 28 16 28z" />
      <circle cx="16" cy="14.4" r="3" />
    </>
  ),
  folder: (
    <>
      <path d="M4 9a2 2 0 0 1 2-2h6l2.5 3H26a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" {...f} />
      <path d="M4 9a2 2 0 0 1 2-2h6l2.5 3H26a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM16 14v7m-3.5-3.5h7" />
    </>
  ),
  zip: (
    <>
      <path d="M8 4h11l6 6v18H8z" {...f} />
      <path d="M8 4h11l6 6v18H8zM19 4v6h6M14 6h2M14 9h2M14 12h2M14 15h2" />
      <rect x="13" y="18.5" width="4" height="5" rx="1" />
    </>
  ),
  mail: (
    <>
      <rect x="4" y="8" width="24" height="16" rx="2" {...f} />
      <rect x="4" y="8" width="24" height="16" rx="2" />
      <path d="m5 9.5 11 8 11-8" />
    </>
  ),
  phone: (
    <>
      <rect x="10" y="4" width="12" height="24" rx="2.5" {...f} />
      <rect x="10" y="4" width="12" height="24" rx="2.5" />
      <path d="M14.5 24.5h3" />
    </>
  ),
  picture: (
    <>
      <rect x="4" y="6" width="24" height="20" rx="2" {...f} />
      <rect x="4" y="6" width="24" height="20" rx="2" />
      <circle cx="11" cy="12.5" r="2.2" />
      <path d="m4.5 23 7-7 5 5 3.5-3.5 7.5 7.5" />
    </>
  ),
  doc: (
    <>
      <path d="M8 4h11l6 6v18H8z" {...f} />
      <path d="M8 4h11l6 6v18H8zM19 4v6h6M12 15h9M12 19h9M12 23h6" />
    </>
  ),
  key: (
    <>
      <circle cx="11" cy="16" r="6" {...f} />
      <circle cx="11" cy="16" r="6" />
      <circle cx="11" cy="16" r="1.8" />
      <path d="M17 16h11M23.5 16v4M27 16v3" />
    </>
  ),
  amount: (
    <>
      <ellipse cx="13" cy="9" rx="8" ry="3" {...f} />
      <ellipse cx="13" cy="9" rx="8" ry="3" />
      <path d="M5 9v5c0 1.7 3.6 3 8 3s8-1.3 8-3V9M5 14v5c0 1.7 3.6 3 8 3 1.3 0 2.5-.1 3.6-.3" />
      <path d="M20.5 23.2c1.2-1.1 2.3-1.1 3.4 0s2.3 1.1 3.4 0M20.5 27.2c1.2-1.1 2.3-1.1 3.4 0s2.3 1.1 3.4 0" />
    </>
  ),
  words: (
    <>
      <path d="M4 9h24M4 16h5M4 23h16" />
      <rect x="12" y="12.5" width="16" height="7" fill="currentColor" stroke="none" />
    </>
  ),
  realistic: (
    <>
      <circle cx="9" cy="10.5" r="3.2" />
      <path d="M3.8 20.5c.8-3 2.8-4.6 5.2-4.6s4.4 1.6 5.2 4.6" />
      <circle cx="23" cy="10.5" r="3.2" {...f} />
      <path d="M17.8 20.5c.8-3 2.8-4.6 5.2-4.6s4.4 1.6 5.2 4.6z" {...f} />
      <circle cx="23" cy="10.5" r="3.2" />
      <path d="M17.8 20.5c.8-3 2.8-4.6 5.2-4.6s4.4 1.6 5.2 4.6M11.5 26.5h9m-2.6-2.6 2.6 2.6-2.6 2.6" />
    </>
  ),
  placeholder: (
    <>
      <rect x="4" y="9" width="24" height="14" rx="2" {...f} />
      <circle cx="11" cy="14.5" r="2.4" strokeDasharray="2 1.6" />
      <path d="M7.4 20c.5-1.6 1.9-2.5 3.6-2.5s3.1.9 3.6 2.5" strokeDasharray="2 1.6" />
      <path d="M18 13.5h6M18 18.5h4" />
    </>
  ),
  ai: (
    <>
      <path d="M13.5 5.5 15.7 12l6.3 2.2-6.3 2.2-2.2 6.4-2.2-6.4L5 14.2l6.3-2.2z" {...f} />
      <path d="M13.5 5.5 15.7 12l6.3 2.2-6.3 2.2-2.2 6.4-2.2-6.4L5 14.2l6.3-2.2z" />
      <path d="M23.5 19.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z" fill="currentColor" />
    </>
  ),
  ready: (
    <>
      <circle cx="16" cy="16" r="11" fill="currentColor" />
      <path d="m11 16.3 3.4 3.4 6.6-7" stroke="var(--tint-bg, var(--paper))" strokeWidth={2.2} />
    </>
  ),
  off: (
    <>
      <circle cx="16" cy="16" r="11" {...f} />
      <path d="M11.5 16h9" strokeWidth={2} />
    </>
  ),
} as const;
export type PictName = keyof typeof PICTS;

/** A pictogram on its tile; tint 1 to 5 picks the colour (see style.css). */
export function Pict({ name, tint }: { name: PictName; tint: number }) {
  return (
    <span className="pg" data-tint={tint} aria-hidden="true">
      <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
        {PICTS[name]}
      </svg>
    </span>
  );
}

/** Words as chips: Enter, a comma or leaving the field makes a chip; × or Backspace takes one away. */
export function WordChips({ value, onChange, label, placeholder }: { value: string; onChange: (v: string) => void; label: string; placeholder: string }) {
  const [draft, setDraft] = useState('');
  const list = value.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);
  const put = (next: string[]) => onChange([...new Set(next)].join(', '));
  const add = (text: string) => {
    const more = text.split(/[,;\n]/).map((w) => w.trim()).filter(Boolean);
    if (more.length) put([...list, ...more]);
    setDraft('');
  };
  return (
    <div className="chips" onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement | null)?.focus()}>
      {list.map((w) => (
        <span key={w} className="chip-word">
          {w}
          <button type="button" aria-label={`Remove ${w}`} onClick={(e) => (e.stopPropagation(), put(list.filter((x) => x !== w)))}>
            <Icon name="x" size={14} />
          </button>
        </span>
      ))}
      <input
        type="text"
        aria-label={label}
        placeholder={list.length ? 'Add more' : placeholder}
        value={draft}
        onChange={(e) => (/[,;]/.test(e.target.value) ? add(e.target.value) : setDraft(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.preventDefault(), add(draft));
          else if (e.key === 'Backspace' && !draft && list.length) put(list.slice(0, -1));
        }}
        onBlur={() => add(draft)}
        onPaste={(e) => {
          const t = e.clipboardData.getData('text');
          if (/[,;\n]/.test(t)) (e.preventDefault(), add(draft + t));
        }}
      />
    </div>
  );
}

/** Counts 0, 1, … n-1 and round again every few seconds; with reduced motion it stays at 0. */
export function useCycle(n: number, ms = 2800) {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (n < 2 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const t = setInterval(() => setI((x) => (x + 1) % n), ms);
    return () => clearInterval(t);
  }, [n, ms]);
  return i;
}

/** What it holds slides in fresh each time at changes. */
export const Cycle = ({ at, children }: { at: number; children: ReactNode }) => (
  <span className="cycle">
    <span key={at} className="cycle-item">
      {children}
    </span>
  </span>
);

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

/** A removed detail: [phone], or [[phone]] with marks on. */
const TAG = /^\[{1,2}[a-z-]+\]{1,2}$/;

/** A stand-in as the copy shows it: a removed detail as a grey tag, a stand-in tinted by its group, both with quiet [[ ]]. */
export function StandIn({ text, group }: { text: string; group?: string }) {
  const m = /^\[\[([\s\S]*)\]\]$/.exec(text);
  return (
    <span className={TAG.test(text) ? 'tag' : 'sub'} data-g={group}>
      {m ? (<><i>[[</i>{m[1]}<i>]]</i></>) : text}
    </span>
  );
}

/** Inside the preview's slider: each edit holds the original and its stand-in on top of each other, as wide as the
 * wider one, so the page lays out the same on both sides and the slider shows one or the other (see Check). */
export const Split = createContext(false);

/** Text with its edits: the originals marked (before) or the stand-ins shown (after), or both under the slider. */
export function Marked({ text, edits, mode }: { text: string; edits: Edit[]; mode: 'before' | 'after' }) {
  const split = useContext(Split);
  const out: ReactNode[] = [];
  let at = 0;
  edits.forEach((e, i) => {
    out.push(text.slice(at, e.start));
    out.push(
      split ? (
        <span key={i} className="pair">
          <mark data-g={e.group}>{text.slice(e.start, e.end)}</mark>
          <StandIn text={e.text} group={e.group} />
        </span>
      ) : mode === 'before' ? (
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

/** Restored text in a box, with Copy. */
export function Result({ title, text, edits, onCopy }: { title: ReactNode; text: string; edits: Edit[]; onCopy: () => void }) {
  return (
    <section className="result">
      <header>
        <strong>{title}</strong>
        <button className="btn sm" onClick={onCopy}>
          <Icon name="copy" size={14} />
          Copy
        </button>
      </header>
      <div className="result-text">
        <Marked text={text} edits={edits} mode="after" />
      </div>
    </section>
  );
}

// ---- controls ---------------------------------------------------------------------------------------------------

/** A big selectable card with a pictogram: a tick box (several may be on) or a radio (one of a group). */
export function Choice({ type = 'checkbox', name, checked, mixed, disabled, icon, pict, title, badge, text, small, onChange, children }: { type?: 'checkbox' | 'radio'; name?: string; checked: boolean; mixed?: boolean; disabled?: boolean; icon?: IconName; pict?: [PictName, number]; title: string; badge?: string; text?: ReactNode; small?: boolean; onChange: (on: boolean) => void; children?: ReactNode }) {
  return (
    <div className={`choice ${checked ? 'on' : ''} ${small ? 'small' : ''} ${disabled ? 'off' : ''}`}>
      <label>
        <input type={type} name={name} checked={checked} disabled={disabled} ref={(el) => void (el && (el.indeterminate = !!mixed))} onChange={(e) => onChange(e.target.checked)} />
        {pict ? (
          <Pict name={pict[0]} tint={pict[1]} />
        ) : (
          icon && (
            <span className="pict">
              <Icon name={icon} size={small ? 16 : 20} />
            </span>
          )
        )}
        <span className="choice-text">
          <strong>
            {title}
            {badge && <span className="badge">{badge}</span>}
          </strong>
          {text && <span className="meta">{text}</span>}
        </span>
        <span className={`mark ${type}`} aria-hidden="true" />
      </label>
      <Reveal open={checked && !!children}>{children}</Reveal>
    </div>
  );
}

/** A switch with its label; the label can be left to screen readers. */
export function Toggle({ label, hidden, checked, disabled, onChange }: { label: string; hidden?: boolean; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className={`toggle ${checked ? 'on' : ''}`}>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-label={hidden ? label : undefined} onChange={(e) => onChange(e.target.checked)} />
      <span className="track" aria-hidden="true" />
      {!hidden && <span>{label}</span>}
    </label>
  );
}

/** A switch on one line, with a hint behind (i); what it needs opens below it while it is on. */
export function Switch({ label, hint, checked, disabled, onChange, children }: { label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; children?: ReactNode }) {
  return (
    <div className="switch">
      <div className="switch-row">
        <Toggle label={label} checked={checked} disabled={disabled} onChange={onChange} />
        {hint && <Hint text={hint} />}
      </div>
      <Reveal open={checked && !!children}>{children}</Reveal>
    </div>
  );
}

/** (i) with one or two sentences that show on hover and focus. */
export function Hint({ text }: { text: string }) {
  return (
    <span className="hint" tabIndex={0} role="note" aria-label={text}>
      <Icon name="info" size={14} />
      <span className="hint-pop" aria-hidden="true">
        {text}
      </span>
    </span>
  );
}

/** Content that opens and closes with a short slide. Closed, it stays out of the tab order. */
export function Reveal({ open, children }: { open: boolean; children?: ReactNode }) {
  if (!children) return null;
  return (
    <div className={`reveal ${open ? 'open' : ''}`} inert={!open}>
      <div>{children}</div>
    </div>
  );
}

/** A modal dialog, open while it is rendered. */
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  // the window itself takes the focus, so no button starts out ringed
  useEffect(() => (ref.current?.showModal(), ref.current?.focus()), []);
  return (
    <dialog ref={ref} tabIndex={-1} className={wide ? 'wide' : ''} onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()} aria-label={title}>
      <div className="row between">
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={() => ref.current?.close()}>
          <Icon name="x" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

/** A question before a step that loses work: the safe answer is the default. */
export function Confirm({ title, text, yes, no, onYes, onNo, onClose }: { title: string; text: string; yes: string; no: string; onYes: () => void; onNo?: () => void; onClose: () => void }) {
  return (
    <Modal title={title} onClose={onClose}>
      <p className="meta">{text}</p>
      <div className="dialog-actions">
        <button className="btn" onClick={onYes}>
          {yes}
        </button>
        <button className="btn pri" autoFocus onClick={onNo ?? onClose}>
          {no}
        </button>
      </div>
    </Modal>
  );
}

/** The Antasar wordmark, as antasar.com draws it. */
export const Wordmark = () => (
  <svg className="wordmark" viewBox="0 2.28 1255 137.36" fill="currentColor" aria-hidden="true">
    <path d="M0 139.64L69.24 2.28H99.74L168.96 139.64H139.58L125.18 110.58H41.94L27.54 139.64H0ZM52.62 88.8H114.46L84.44 25.32H82.84L52.62 88.8ZM205.68 139.64V2.28H231.12L330.68 100.318V2.28H356.46V139.64H331.84L231.46 40.187V139.64H205.68ZM457.4 139.64V25.84H395.94V2.28H545.62V25.84H484.14V139.64H457.4ZM534 139.64L603.24 2.28H633.740L702.96 139.64H673.58L659.18 110.58H575.94L561.54 139.64H534ZM586.62 88.8H648.46L618.44 25.32H616.84L586.62 88.8ZM800.462 142.04C770.127 142.04 733.68 133.845 733.68 99.315V94.6H760.119V99.591C760.119 116.569 785.259 120.038 800.419 120.038C813.371 120.038 839.828 117.643 839.828 102.488C839.828 71.504 737.525 91.055 737.525 38.232C737.525 6.623 774.188 0 801.071 0C828.884 0 862.226 8.156 862.226 39.631V43.302H836.113V39.71C836.113 25.933 816.696 22.002 801.614 22.002C792.328 22.002 764.356 23.492 764.356 37.01C764.36 63.6 866.68 47.211 866.68 99.296C866.68 134.54 831.634 142.04 800.462 142.04ZM897.24 139.64L966.48 2.28H996.98L1066.2 139.64H1036.82L1022.42 110.58H939.18L924.78 139.64H897.24ZM949.86 88.8H1011.7L981.68 25.32H980.08L949.86 88.8ZM1102.9 139.64V2.28H1209.340C1235.4 2.28 1251.3 20.198 1251.3 44.54C1251.3 63.318 1241.84 76.745 1225.32 83.72L1254.74 139.64H1224.68L1198.62 88.7H1129.66V139.64H1102.9ZM1129.66 66.42H1202.34C1215.55 66.42 1223.92 58.138 1223.92 45.02C1223.92 31.462 1215.48 24.72 1202.34 24.72H1129.66V66.42Z" />
  </svg>
);

/** The Antasar mark alone. */
export const Mark = () => (
  <svg className="brandmark" viewBox="0 0 256 161" fill="currentColor" aria-hidden="true">
    <path d="M6.4 116.531H38.602C42.516 116.531 46.037 114.156 47.503 110.528L89.733 6.003C91.199 2.375 94.721 0 98.634 0H157.366C161.279 0 164.801 2.375 166.267 6.003L208.497 110.528C209.963 114.156 213.484 116.531 217.398 116.531H249.6C253.135 116.531 256 119.397 256 122.931V154.419C256 157.954 253.135 160.819 249.6 160.819H185.039C181.126 160.819 177.604 158.444 176.138 154.816L133.384 48.993C132.797 47.542 131.388 46.592 129.823 46.592H126.177C124.612 46.592 123.203 47.542 122.616 48.993L79.862 154.816C78.396 158.444 74.874 160.819 70.961 160.819H6.4C2.865 160.819 0 157.954 0 154.419V122.931C0 119.397 2.865 116.531 6.4 116.531Z" />
  </svg>
);

// ---- where the copy can go ---------------------------------------------------------------------------------------

/** Chrome and Edge write a folder file by file; Firefox and Safari can only download. */
export const canPickFolder = typeof window !== 'undefined' && 'showDirectoryPicker' in window;

/** A ZIP is built whole in the browser's own storage before it downloads, so it needs its size free twice over. */
export const zipFits = (bytes: number, free: number | undefined) =>
  (free === undefined || bytes * 2 <= free) && (bytes <= 512 * 1024 * 1024 || !!globalThis.navigator?.storage?.getDirectory);

/** Room left in the browser's own storage, once known. */
export function useFreeSpace(): number | undefined {
  const [free, setFree] = useState<number>();
  useEffect(() => {
    navigator.storage
      ?.estimate()
      .then((e) => e.quota !== undefined && e.usage !== undefined && setFree(e.quota - e.usage))
      .catch(() => {});
  }, []);
  return free;
}

/** Whether the browser can keep the screen on (Screen Wake Lock: Chrome, Edge, Safari, Firefox). */
export const canWake = typeof navigator !== 'undefined' && 'wakeLock' in navigator;

/** Keeps the screen on, so the computer does not go to sleep, while `on`. The browser lets go when the tab is
 * hidden; it is taken again when the tab is back. A refusal (battery saver) changes nothing. */
export function useWakeLock(on: boolean) {
  useEffect(() => {
    if (!on || !canWake) return;
    let lock: WakeLockSentinel | undefined;
    let asking = false;
    let done = false;
    const take = () => {
      if (lock || asking || document.visibilityState !== 'visible') return;
      asking = true;
      navigator.wakeLock.request('screen').then(
        (l) => {
          asking = false;
          if (done) return void l.release();
          lock = l;
          l.addEventListener('release', () => lock === l && (lock = undefined));
        },
        () => void (asking = false),
      );
    };
    take();
    document.addEventListener('visibilitychange', take);
    return () => {
      done = true;
      document.removeEventListener('visibilitychange', take);
      void lock?.release();
    };
  }, [on]);
}

/** Whether the browser has a network connection; it changes when Wi-Fi is turned off or on. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(navigator.onLine);
    addEventListener('online', on);
    addEventListener('offline', on);
    return () => (removeEventListener('online', on), removeEventListener('offline', on));
  }, []);
  return online;
}

/** Rows of a summary: what will happen, as a checkout lists it. */
/** A summary: what each choice comes to, shown as the result (chips, an example, a tick), not as a list of settings. */
export const Recap = ({ rows }: { rows: [string, ReactNode][] }) => (
  <dl className="recap">
    {rows.map(([k, v]) => (
      <div key={k}>
        <dt>{k}</dt>
        <dd>{v}</dd>
      </div>
    ))}
  </dl>
);

/** Small chips, one per item. */
export const Tags = ({ list }: { list: string[] }) => (
  <span className="tags">
    {list.map((t) => (
      <span key={t}>{t}</span>
    ))}
  </span>
);

/** A small green tick and a word: a step that is ready. */
export const Ready = ({ children }: { children: ReactNode }) => (
  <span className="ready">
    <span className="ok-dot">
      <Icon name="check" />
    </span>
    {children}
  </span>
);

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
/** Time left at the pace so far, and whether it is long enough that a reload or a sleeping laptop would cost much. */
export function useTimeLeft(phase: string | undefined, done: number, total: number): { text: string; long: boolean } {
  const start = useRef({ phase, t: Date.now(), done });
  if (start.current.phase !== phase) start.current = { phase, t: Date.now(), done };
  const secs = (Date.now() - start.current.t) / 1000;
  const rate = secs > 3 ? (done - start.current.done) / secs : 0;
  if (!(rate > 0) || done >= total) return { text: '', long: false };
  const left = (total - done) / rate;
  return { text: about(left, 'left'), long: left > 1800 };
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
  if (/Failed to fetch|NetworkError|network|load failed|ERR_|Importing a module script failed/i.test(raw)) return say('The download stopped. Check your connection, then try again.');
  if (/Not a restore file/i.test(raw)) return say('Not a recovery key. Those end in .antasar.');
  if (/out of memory|allocation failed|Array buffer allocation|could not allocate/i.test(raw)) return say(`The browser ran out of memory. Close other tabs, or ${IN_PARTS}.`);
  // a slip in the app's own code: the plain words first, the browser's underneath for a bug report
  if (/is not (a function|defined|iterable)|Cannot read propert|undefined|null\b|Unexpected token|Maximum call stack|^(TypeError|RangeError|ReferenceError|SyntaxError)/i.test(raw)) return say('Something went wrong in this step. Try again, or reload the page if it keeps happening. Your original files are untouched.');
  return { text: raw };
}

/** The way through for a folder too large for one go, in the middle of a sentence. */
export const IN_PARTS = 'mask the folder in parts and reuse the first part’s recovery key, so names stay the same';

export function Problem({ message, actions, onClose }: { message: string; actions?: ReactNode; onClose?: () => void }) {
  const e = explain(message);
  return (
    <Note tone="risk" actions={actions} onClose={onClose}>
      {e.text}
      {e.raw && <span className="meta block">{e.raw}</span>}
    </Note>
  );
}

// ---- files left out ---------------------------------------------------------------------------------------------

/** Why a file is left out, as a short group name and as one line for its preview. */
export const REASON: Record<string, [string, string]> = {
  image: ['Images', 'Image files aren’t scanned. Excluded.'],
  video: ['Audio & video', 'Media files aren’t scanned. Excluded.'],
  unsupported: ['Unsupported format', 'Unsupported file format. Excluded.'],
  'too-large': ['Over the size limit', 'Too large for this file type. Excluded.'],
  'zip-too-large': ['Large archive', 'The expanded archive exceeds the safety limit.'],
  'zip-corrupt': ['Damaged archive', 'The ZIP could not be checked.'],
  'recovery-key': ['Recovery keys', 'A recovery key contains original values. Keep it separate.'],
  'excluded-pictures': ['Unchecked images', 'Excluded because the file contains unchecked images.'],
  'output-name': ['Output path rejected', 'The destination rejected this file or folder name.'],
  'invalid-json': ['Damaged JSON', 'The JSON is incomplete or malformed.'],
  'invalid-csv': ['Damaged tables', 'The table has invalid quoting.'],
  'invalid-xml': ['Damaged XML', 'The XML could not be parsed.'],
  'unavailable': ['Unavailable files', 'Make the file available offline and select it again.'],
  'unavailable-folder': ['Unavailable folders', 'Could not list the entire folder. Its contents may be missing.'],
  encrypted: ['Password-protected', 'Password-protected file. Excluded.'],
  macros: ['Macro-enabled Office files', 'Macro-enabled files aren’t supported. Excluded.'],
  scanned: ['Scanned PDFs', 'Scanned PDF (no selectable text). Excluded.'],
  'zip-password': ['Password-protected ZIPs', 'Password-protected ZIP. Excluded.'],
  corrupt: ['Corrupted files', 'File is corrupted. Excluded.'],
  unsafe: ['Flagged by a check', 'A check flagged this file. Left out unless you save it anyway.'],
  error: ['Unreadable files', 'Couldn’t read file. Excluded.'],
};

/** The files left out, grouped by why, behind one line that says how many. A file that failed a check says what
 * failed: that can name a real value, so it is shown here, on this computer, and never in the list of changes.
 * With onSave, such a file can be saved anyway: the user reads what the check found and decides; with more than one,
 * all of them at once (onSave without a path). */
export function LeftOut({ list, title, onSave }: { list: FileResult[]; title?: string; onSave?: (path?: string) => void }) {
  if (!list.length) return null;
  const held = list.filter((f) => f.held).length;
  const by = new Map<string, FileResult[]>();
  for (const f of list) {
    const reason = f.reason ?? 'error';
    let group = by.get(reason);
    if (!group) by.set(reason, (group = []));
    group.push(f);
  }
  return (
    <details className="fold">
      <summary>
        <Icon name="ban" size={14} />
        <span>{title ?? `${plural(list.length, 'file', 'files')} excluded`}</span>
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
                <p className="meta">Only save a file if you’ve checked that the flagged text is safe to share.</p>
                {held > 1 && (
                  <button className="btn sm" onClick={() => onSave()}>
                    <Icon name="download" size={14} />
                    Save all {en(held)} anyway (ZIP)
                  </button>
                )}
                <Paths list={fs} onSave={onSave} />
              </>
            ) : (
              <Paths list={fs} />
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

/** Local details can show attachment names. The downloaded report contains only issue codes. */
export function formatNotes(f: FileResult) {
  return [f.path, ...f.issues.filter((i) => i.level === 'warn' && i.code !== SAVED_FLAGGED).map((i) =>
    i.code === 'attachment-removed' && i.part ? `Removed “${i.part}” because it could not be checked.` : i.message,
  )].join(' · ');
}

export function Paths({ list, onSave }: { list: (string | FileResult)[]; onSave?: (path: string) => void }) {
  const label = (f: string | FileResult) => typeof f === 'string' ? f : f.detail ? `${f.path}: ${f.detail}` : f.path;
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const needle = query.toLowerCase();
  const rows = needle ? list.filter((p) => label(p).toLowerCase().includes(needle)) : list;
  const at = offset < rows.length ? offset : 0;
  return (
    <>
      {list.length > 50 && <input type="search" aria-label="Search file paths" placeholder="Search file paths" value={query} onChange={(e) => { setQuery(e.target.value); setOffset(0); }} />}
      <ul className={onSave ? 'paths held' : 'paths'}>
        {rows.slice(at, at + 50).map((p, i) => (
          <li key={i}>
            <span>{typeof p === 'string' ? p : <><bdi>{p.path}</bdi>{p.detail && <span className="block">{p.detail}</span>}</>}</span>
            {onSave && typeof p !== 'string' && p.held && (
              <button className="link sm" onClick={() => onSave(p.path)}>Save anyway</button>
            )}
          </li>
        ))}
      </ul>
      {list.length > 50 && <div className="row between">
        <button className="link sm" disabled={!at} onClick={() => setOffset(at - 50)}>Previous</button>
        <span className="meta">{rows.length ? `${en(at + 1)}–${en(Math.min(at + 50, rows.length))} of ${en(rows.length)}` : 'No matches'}</span>
        <button className="link sm" disabled={at + 50 >= rows.length} onClick={() => setOffset(at + 50)}>Next</button>
      </div>}
    </>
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
                    {skipped.has(f) && <span className="meta">excluded</span>}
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
export function PickButton({ folder, primary, label, onFiles, onCount }: { folder?: boolean; primary?: boolean; label: string; onFiles: (f: Promise<InputFile[]>) => void; onCount?: Count }) {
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
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') onFiles(Promise.reject(e));
      return;
    }
    onFiles(filesFromHandle(dir, onCount));
  };
  return (
    <>
      <button type="button" className={primary ? 'btn pri' : 'btn'} onClick={pick}>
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

/** Told how many files a folder being listed has so far: a large folder or a network drive takes a while. */
export type Count = (n: number) => void;

/** Calls count with the files found so far, a few times a second. */
const counter = (out: unknown[], count?: Count) => {
  let last = 0;
  return () => {
    if (count && Date.now() - last > 100) (last = Date.now()), count(out.length);
  };
};

/** Every file below a folder chosen with the File System Access API, paths starting with the folder's name. */
export async function filesFromHandle(dir: FileSystemDirectoryHandle, count?: Count): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const tell = counter(out, count);
  const walk = async (d: FileSystemDirectoryHandle, path: string): Promise<void> => {
    // the files of one folder are asked for together: one at a time, the answers are most of the wait. Folders
    // still go one after the other, and the order here does not matter, as distinctFiles sorts by path
    const files: Promise<void>[] = [];
    try {
      for await (const h of (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        const name = path + h.name;
        const unreadable = () => void out.push({ path: name, file: new File([], h.name), unreadable: h.kind === 'file' ? 'file' : 'folder' });
        if (h.kind === 'directory') await walk(h as FileSystemDirectoryHandle, name + '/').catch(unreadable);
        else files.push((h as FileSystemFileHandle).getFile().then((file) => void out.push({ path: name, file }), unreadable).then(tell));
        tell();
      }
    } finally {
      await Promise.all(files);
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
export async function filesFromDrop(dt: DataTransfer, count?: Count): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const tell = counter(out, count);
  const walk = async (entry: FileSystemEntry, path: string): Promise<void> => {
    try {
      await read(entry, path);
    } catch {
      out.push({ path: path + entry.name, file: new File([], entry.name), unreadable: entry.isFile ? 'file' : 'folder' });
      tell();
    }
  };
  const read = async (entry: FileSystemEntry, path: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ path: path + entry.name, file });
      tell();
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

/** report.docx → report (real names).docx */
export function realNamesName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (real names)${name.slice(dot)}` : `${name} (real names)`;
}

/** The part of a key file the screens keep: its name and bytes, and what the worker said of it. */
export type Key = { name: string; bytes: ArrayBuffer; state?: 'ok' | 'invalid'; created?: string };

/** One line on a key file, as the slot shows it under its name. */
export function keyLine(k: Key): string {
  if (k.state === 'ok') return `Created ${new Date(k.created!).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}. Ready.`;
  if (k.state === 'invalid') return 'Invalid file. Select a .antasar recovery key.';
  return 'Checking';
}
