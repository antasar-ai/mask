// Small building blocks of the screens.

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Edit, PreviewSegment } from '@antasar/mask-core';
import type { InputFile } from './protocol.ts';

export const en = (n: number) => Math.round(n).toLocaleString('en-US');
export const mb = (n: number) => `${en(n / 1e6)} MB`;

export const MEDIA = /\.(png|jpe?g|gif|bmp|tiff?|webp|heic|ico|emf|wmf|svg|mp4|mov|avi|mkv|wmv|mp3|wav|m4a|webm)$/i;

/** Text with its edits: the originals marked (before) or the substitutes shown (after). */
export function Marked({ text, edits, mode }: { text: string; edits: Edit[]; mode: 'before' | 'after' }) {
  const out: ReactNode[] = [];
  let at = 0;
  edits.forEach((e, i) => {
    out.push(text.slice(at, e.start));
    out.push(mode === 'before' ? <mark key={i}>{text.slice(e.start, e.end)}</mark> : <span key={i} className={/^\[.*\]$/.test(e.text) ? 'blk' : 'sub'}>{e.text}</span>);
    at = e.end;
  });
  out.push(text.slice(at));
  return <>{out}</>;
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="group">
      {options.map(([v, label]) => (
        <button key={v} className={v === value ? 'on' : ''} aria-pressed={v === value} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function Bar({ done, total, big }: { done: number; total: number; big?: boolean }) {
  return (
    <div className={big ? 'prog big' : 'prog'} role="progressbar" aria-valuenow={total ? Math.round((100 * done) / total) : 0} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: `${total ? Math.min(100, (100 * done) / total) : 0}%` }} />
    </div>
  );
}

/** Rate and time left from the start of a phase. */
export function useRate(phase: string | undefined, done: number, total: number) {
  const start = useRef({ phase, t: Date.now(), done });
  if (start.current.phase !== phase) start.current = { phase, t: Date.now(), done };
  const secs = (Date.now() - start.current.t) / 1000;
  const rate = secs > 2 ? (done - start.current.done) / secs : 0;
  const left = rate > 0 ? (total - done) / rate : undefined;
  return { rate, left: left === undefined ? '' : left < 60 ? `${Math.max(1, Math.round(left))} s` : `${Math.round(left / 60)} min` };
}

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
    <div className="sheet tree">
      {root && (
        <div className="n">
          <Icon folder />
          <strong>{root}</strong>
          <span className="mut small num">{en(files.length)} files</span>
        </div>
      )}
      {rows.slice(0, 40).map(([name, e]) => (
        <div key={name} className={`n ${root ? 'child' : ''} ${e.media === e.n ? 'skip' : ''}`}>
          <Icon folder={name !== '' && (!!root || e.n > 1)} />
          <span>
            {name || 'Files in the top folder'} <span className="mut small num">{en(e.n)}</span>
          </span>
          {e.media === e.n && <span className="tag no">not read</span>}
        </div>
      ))}
      {rows.length > 40 && <div className="n child mut small">and {rows.length - 40} more folders</div>}
      <div className="sum">
        <span>
          <strong>{en(files.length - media)}</strong> files to read, {mb(bytes)}
        </span>
        {media > 0 && <span className="mut">{en(media)} pictures and videos are not read</span>}
      </div>
    </div>
  );
}

function Icon({ folder }: { folder?: boolean }) {
  return folder ? (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1 3.5h5l1.5 1.5H15v8.5H1z" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 1.5h6.5L13 5v9.5H3z" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

/** One file before and after: cells of a row become a table row, everything else a paragraph. */
const HIDDEN = new Set(['metadata', 'author', 'attribute', 'file-name', 'json-key']);

/** The file as a reader sees it: mail headers, paragraphs and tables in order. Document properties, comment authors
 * and link targets are not on the page; the ones that change are listed at the end. */
export function Page({ segments, mode }: { segments: PreviewSegment[]; mode: 'before' | 'after' }) {
  const blocks: ({ type: 'p'; s: PreviewSegment } | { type: 'table'; rows: PreviewSegment[][] })[] = [];
  const hidden = segments.filter((s) => (HIDDEN.has(s.kind) || (s.kind === 'text' && s.field && s.field !== 'sheet')) && s.edits.length);
  for (const s of segments) {
    if (HIDDEN.has(s.kind) || (s.kind === 'text' && s.field && s.field !== 'sheet')) continue;
    const last = blocks[blocks.length - 1];
    // From: name and address on one line
    if (s.kind === 'mail-header' && last?.type === 'p' && last.s.kind === 'mail-header' && last.s.field === s.field) {
      // Name <address>, Name <address>
      const address = s.text.includes('@') && !/[@>]$/.test(last.s.text);
      const gap = address ? ' <' : ', ';
      const at = last.s.text.length + gap.length;
      last.s = { ...last.s, text: last.s.text + gap + s.text + (address ? '>' : ''), edits: [...last.s.edits, ...s.edits.map((e) => ({ ...e, start: e.start + at, end: e.end + at }))] };
      continue;
    }
    const cell = s.kind === 'cell' || s.kind === 'header-cell';
    if (!cell) blocks.push({ type: 'p', s });
    else if (last?.type === 'table') {
      const row = last.rows[last.rows.length - 1]!;
      if (row[0]!.record === s.record && s.record !== undefined) row.push(s);
      else last.rows.push([s]);
    } else blocks.push({ type: 'table', rows: [[s]] });
  }
  const text = (s: PreviewSegment) => <Marked text={s.text} edits={s.edits} mode={mode} />;
  return (
    <>
      {blocks.map((b, i) =>
        b.type === 'table' ? (
          <div key={i} className="scroll">
            <table>
              <tbody>
                {b.rows.slice(0, 200).map((r, j) => (
                  <tr key={j}>
                    {r.map((c, k) => (
                      <Fragment key={k}>{c.kind === 'header-cell' ? <th>{text(c)}</th> : <td>{text(c)}</td>}</Fragment>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : b.s.field === 'sheet' ? (
          <h4 key={i}>{text(b.s)}</h4>
        ) : b.s.kind === 'subject' ? (
          <p key={i}>
            <strong>{text(b.s)}</strong>
          </p>
        ) : (
          <p key={i}>
            {(b.s.kind === 'mail-header' || b.s.kind === 'json-value') && b.s.field && <span className="mut small">{b.s.field.replace(/^.*\./, '')}: </span>}
            {text(b.s)}
          </p>
        ),
      )}
      {hidden.length > 0 && (
        <details className="hidden-parts">
          <summary className="small">Also changed outside the page: {hidden.length} in properties, comments and links</summary>
          {hidden.slice(0, 100).map((s, i) => (
            <p key={i} className="small">
              <span className="mut">{s.field ?? s.kind}: </span>
              {text(s)}
            </p>
          ))}
        </details>
      )}
    </>
  );
}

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
      <button type="button" className={primary ? 'pri' : 'ghost'} onClick={pick}>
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

export function useToast(): [string, (s: string) => void] {
  const [msg, setMsg] = useState('');
  const timer = useRef<number>(undefined);
  return [
    msg,
    (s: string) => {
      setMsg(s);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setMsg(''), 2400);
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

/** Four words from a short list and a number: easy to type, hard to guess. */
export function suggestPassword(): string {
  const words = 'Ahorn Birke Dachs Eule Fichte Garten Hafen Insel Jade Kiesel Linde Mond Nebel Otter Pinie Quelle Regen Salbei Tanne Ufer Veilchen Wolke Zeder Anker Brise Delta Erle Falke Gipfel Hirsch'.split(' ');
  const r = crypto.getRandomValues(new Uint32Array(5));
  return `${[0, 1, 2, 3].map((i) => words[r[i]! % words.length]).join('-')}-${10 + (r[4]! % 90)}`;
}
