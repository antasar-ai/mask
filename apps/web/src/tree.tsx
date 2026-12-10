// The chosen folder as a tree to browse: folders open and close, a tick per folder and file says what goes into the
// scan and the copy. Pictures, videos and files over 512 MB are shown but cannot be picked.

import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { en, FileIcon, Icon, isMedia, MAX_SIZE, plural } from './parts.tsx';
import type { InputFile } from './protocol.ts';

interface Dir {
  name: string;
  path: string;
  dirs: Dir[];
  files: InputFile[];
  /** Every file under it, at any depth: for its tick and its count. */
  all: InputFile[];
}

/** Files the app leaves out whatever is ticked. */
export const leftOut = (f: InputFile) => isMedia(f.path) || f.file.size > MAX_SIZE;

/** The files a scan reads: ticked, and not left out. */
export const picked = (files: InputFile[], unpicked: Set<string>) => files.filter((f) => !unpicked.has(f.path) && !leftOut(f));

/** Folders as the paths name them; a folder chosen whole is the root, loose files get one of their own. */
function build(files: InputFile[]): Dir {
  const root: Dir = { name: 'Your files', path: '', dirs: [], files: [], all: [] };
  const top = files[0]?.path.split('/')[0];
  const shared = files.length > 0 && files.every((f) => f.path.includes('/') && f.path.split('/')[0] === top);
  if (shared) Object.assign(root, { name: top, path: `${top}/` });
  const byPath = new Map<string, Dir>([[root.path, root]]);
  for (const f of files) {
    const parts = f.path.slice(root.path.length).split('/');
    let dir = root;
    root.all.push(f);
    for (let i = 0; i < parts.length - 1; i++) {
      const path = `${dir.path}${parts[i]}/`;
      let next = byPath.get(path);
      if (!next) {
        next = { name: parts[i]!, path, dirs: [], files: [], all: [] };
        byPath.set(path, next);
        dir.dirs.push(next);
      }
      next.all.push(f);
      dir = next;
    }
    dir.files.push(f);
  }
  const sort = (d: Dir) => {
    d.dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    d.files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    d.dirs.forEach(sort);
  };
  sort(root);
  return root;
}

const SHOWN = 200;

export function FileTree({ files, unpicked, onChange, onOther }: { files: InputFile[]; unpicked: Set<string>; onChange: (next: Set<string>) => void; onOther: () => void }) {
  const root = useMemo(() => build(files), [files]);
  // a folder with a few subfolders opens on its first level; one folder alone opens too
  const [open, setOpen] = useState<Set<string>>(() => new Set([root.path, ...(root.dirs.length === 1 && root.files.length === 0 ? [root.dirs[0]!.path] : [])]));
  const toggleOpen = (path: string) => {
    const next = new Set(open);
    if (!next.delete(path)) next.add(path);
    setOpen(next);
  };
  const pick = (list: InputFile[], on: boolean) => {
    const next = new Set(unpicked);
    for (const f of list) if (!leftOut(f)) on ? next.delete(f.path) : next.add(f.path);
    onChange(next);
  };

  const rows: ReactNode[] = [];
  const dirRow = (d: Dir, depth: number) => {
    const can = d.all.filter((f) => !leftOut(f));
    const on = can.filter((f) => !unpicked.has(f.path)).length;
    const isOpen = open.has(d.path);
    rows.push(
      <div key={d.path || '/'} className={`node ${can.length ? '' : 'off'} ${depth === 0 ? 'root' : ''}`} style={{ '--d': depth } as CSSProperties}>
        <input
          type="checkbox"
          aria-label={`Include ${d.name}`}
          checked={can.length > 0 && on === can.length}
          disabled={!can.length}
          ref={(el) => void (el && (el.indeterminate = on > 0 && on < can.length))}
          onChange={() => pick(can, on < can.length)}
        />
        <button type="button" className="node-name" aria-expanded={isOpen} onClick={() => toggleOpen(d.path)}>
          <Icon name="chevron" size={14} className="caret" />
          <Icon name="folder" />
          <span className="clip">{d.name}</span>
        </button>
        <span className="meta num">{!can.length ? 'left out' : on === can.length ? en(on) : `${en(on)} of ${en(can.length)}`}</span>
      </div>,
    );
    if (!isOpen) return;
    for (const c of d.dirs) dirRow(c, depth + 1);
    for (const f of d.files.slice(0, SHOWN)) {
      const out = leftOut(f);
      rows.push(
        <label key={f.path} className={`node ${out ? 'off' : ''}`} style={{ '--d': depth + 1 } as CSSProperties}>
          <input type="checkbox" checked={!out && !unpicked.has(f.path)} disabled={out} onChange={(e) => pick([f], e.target.checked)} />
          <span className="node-name">
            <span className="caret-space" />
            <FileIcon path={f.path} />
            <span className="clip">{f.path.slice(f.path.lastIndexOf('/') + 1)}</span>
          </span>
          <span className="meta">{out ? 'left out' : ''}</span>
        </label>,
      );
    }
    if (d.files.length > SHOWN) {
      rows.push(
        <div key={`${d.path}+more`} className="node more-files meta" style={{ '--d': depth + 1 } as CSSProperties}>
          and {en(d.files.length - SHOWN)} more files: their folder’s tick covers them
        </div>,
      );
    }
  };
  dirRow(root, 0);

  const media = files.filter((f) => isMedia(f.path)).length;
  const large = files.filter((f) => !isMedia(f.path) && f.file.size > MAX_SIZE).length;
  const read = picked(files, unpicked).length;
  const off = files.length - media - large - read;
  return (
    <section className="filetree" aria-label="Files">
      <div className="tree-list">{rows}</div>
      <footer className="tree-foot">
        <span>
          <strong className="num">{en(read)}</strong> {read === 1 ? 'file' : 'files'} will be read
        </span>
        <span className="meta">
          {[off > 0 && `${en(off)} not ticked`, media > 0 && plural(media, 'picture or video', 'pictures and videos'), large > 0 && `${plural(large, 'file', 'files')} over 512 MB`].filter(Boolean).join(', ')}
          {media + large > 0 && ' left out'}
        </span>
        <button className="link sm" onClick={onOther}>
          Choose other files
        </button>
      </footer>
    </section>
  );
}
