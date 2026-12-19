// The chosen folder as a tree to browse: folders open and close, a tick per folder and file says what goes into the
// scan and the copy. Pictures, videos and files over 512 MB are shown but cannot be picked.

import { memo, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { en, FileIcon, Icon, isMedia, MAX_SIZE } from './parts.tsx';
import type { InputFile } from './protocol.ts';

interface Dir {
  name: string;
  path: string;
  dirs: Dir[];
  files: InputFile[];
  /** Every file under it, at any depth: for its tick and its count. */
  all: InputFile[];
}

const out = new WeakMap<InputFile, boolean>();

/** Files the app leaves out whatever is ticked. Decided once a file: every tick asks about all of them again, and
 * reading the ending off 100,000 paths was most of that wait. */
export const leftOut = (f: InputFile) => {
  let is = out.get(f);
  if (is === undefined) out.set(f, (is = isMedia(f.path) || f.file.size > MAX_SIZE));
  return is;
};

const NONE = new Set<string>();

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
  // one collator for the whole sort: localeCompare with options sets one up per comparison (1.6 s for 100,000 files)
  const byName = new Intl.Collator(undefined, { numeric: true }).compare;
  const sort = (d: Dir) => {
    d.dirs.sort((a, b) => byName(a.name, b.name));
    d.files.sort((a, b) => byName(a.path, b.path));
    d.dirs.forEach(sort);
  };
  sort(root);
  return root;
}

const SHOWN = 200;

/** How many files the scan reads (ticked, not left out, not left out by the user's own rules) and their size, how
 * many are unticked, and how many it cannot mask whatever is ticked. One pass: a large folder has 100,000 files. */
export function counts(files: InputFile[], unpicked: Set<string>, ruled = NONE) {
  let read = 0;
  let bytes = 0;
  let cannot = 0;
  let rule = 0;
  for (const f of files) {
    if (leftOut(f)) cannot++;
    else if (ruled.has(f.path)) rule++;
    else if (!unpicked.has(f.path)) (read++, (bytes += f.file.size));
  }
  return { read, bytes, cannot, rule, unticked: files.length - read - cannot - rule };
}

interface Sum {
  /** Files under the folder that can be ticked, and how many of them are. */
  can: number;
  on: number;
  /** A rule of the user's leaves a file under it out. */
  ruled: boolean;
}

/** Every folder's tick and count, in one pass over the files. */
function tally(root: Dir, unpicked: Set<string>, ruled: Set<string>): Map<Dir, Sum> {
  const sums = new Map<Dir, Sum>();
  const walk = (d: Dir): Sum => {
    const s: Sum = { can: 0, on: 0, ruled: false };
    for (const c of d.dirs) {
      const t = walk(c);
      s.can += t.can;
      s.on += t.on;
      s.ruled ||= t.ruled;
    }
    for (const f of d.files) {
      if (ruled.has(f.path)) s.ruled = true;
      else if (!leftOut(f)) (s.can++, unpicked.has(f.path) || s.on++);
    }
    sums.set(d, s);
    return s;
  };
  walk(root);
  return sums;
}

/** Drawn again only for its own files, ticks and rules: any other setting leaves it as it is. */
export const FileTree = memo(function FileTree({ files, unpicked, ruled = NONE, onChange }: { files: InputFile[]; unpicked: Set<string>; ruled?: Set<string>; onChange: (next: Set<string>) => void }) {
  const [all, setAll] = useState(false);
  const root = useMemo(() => build(files), [files]);
  // counted when a tick or a rule changes, not when a folder opens
  const sums = useMemo(() => tally(root, unpicked, ruled), [root, unpicked, ruled]);
  // a folder with a few subfolders opens on its first level; one folder alone opens too
  const [open, setOpen] = useState<Set<string>>(() => new Set([root.path, ...(root.dirs.length === 1 && root.files.length === 0 ? [root.dirs[0]!.path] : [])]));
  const toggleOpen = (path: string) => {
    const next = new Set(open);
    if (!next.delete(path)) next.add(path);
    setOpen(next);
  };
  const pick = (list: InputFile[], on: boolean) => {
    const next = new Set(unpicked);
    for (const f of list) if (!leftOut(f) && !ruled.has(f.path)) on ? next.delete(f.path) : next.add(f.path);
    onChange(next);
  };

  const rows: ReactNode[] = [];
  const dirRow = (d: Dir, depth: number) => {
    const { can, on, ruled: rule } = sums.get(d)!;
    const isOpen = open.has(d.path);
    rows.push(
      <div key={d.path || '/'} className={`node ${can ? '' : 'off'} ${depth === 0 ? 'root' : ''}`} style={{ '--d': depth } as CSSProperties}>
        <button type="button" className="caret-btn" aria-label={isOpen ? `Close ${d.name}` : `Open ${d.name}`} aria-expanded={isOpen} onClick={() => toggleOpen(d.path)}>
          <Icon name="chevron" size={14} className="caret" />
        </button>
        <input
          type="checkbox"
          aria-label={`Include ${d.name}`}
          checked={can > 0 && on === can}
          disabled={!can}
          ref={(el) => void (el && (el.indeterminate = on > 0 && on < can))}
          onChange={() => pick(d.all, on < can)}
        />
        <button type="button" className="node-name" tabIndex={-1} onClick={() => toggleOpen(d.path)}>
          <Icon name="folder" />
          <span className="clip">{d.name}</span>
        </button>
        {/* the top folder's count is the heading's: shown here only while some files are unticked */}
        <span className="meta num">{!can ? (rule ? 'Excluded' : 'Unsupported') : on < can ? `${en(on)} of ${en(can)}` : depth ? en(on) : ''}</span>
      </div>,
    );
    if (!isOpen) return;
    for (const c of d.dirs) dirRow(c, depth + 1);
    for (const f of d.files.slice(0, SHOWN)) {
      const rule = ruled.has(f.path);
      const out = leftOut(f) || rule;
      rows.push(
        <label key={f.path} className={`node ${out ? 'off' : ''}`} style={{ '--d': depth + 1 } as CSSProperties}>
          <span />
          <input type="checkbox" checked={!out && !unpicked.has(f.path)} disabled={out} onChange={(e) => pick([f], e.target.checked)} />
          <span className="node-name">
            <FileIcon path={f.path} />
            <span className="clip">{f.path.slice(f.path.lastIndexOf('/') + 1)}</span>
          </span>
          <span className="meta">{f.unreadable ? 'Unavailable' : leftOut(f) ? 'Unsupported' : rule ? 'Excluded' : ''}</span>
        </label>,
      );
    }
    if (d.files.length > SHOWN) {
      rows.push(
        <div key={`${d.path}+more`} className="node more-files meta" style={{ '--d': depth + 1 } as CSSProperties}>
          +{en(d.files.length - SHOWN)} more files (controlled by folder checkbox)
        </div>,
      );
    }
  };
  dirRow(root, 0);

  const long = rows.length > 8;
  return (
    <div className="tree">
      <div className={`tree-list ${long && !all ? 'cut' : ''}`}>{rows}</div>
      {long && (
        <button type="button" className="link sm tree-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
});
