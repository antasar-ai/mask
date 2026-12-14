// After the scan, one page: what was found, what could not be checked, a look at any file before and after, the
// words the app is not sure about, where the copy goes, more options (names, the recovery key), and a summary.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent, type PointerEvent, type ReactNode, type SetStateAction } from 'react';
import type { Entry, PreviewSegment, Question } from '@antasar/mask-core';
import type { Scan, Ui } from './App.tsx';
import { Boundary } from './fallback.tsx';
import { canPickFolder, Choice, Confirm, en, explain, FilePicker, Icon, IN_PARTS, mb, Modal, Note, Paths, Pict, plural, Ready, REASON, Recap, Spinner, Split, StandIn, suggestPassword, Switch, today, Toggle, useFreeSpace, zipFits } from './parts.tsx';
import { Empty, NoPreview, Preview } from './preview.tsx';
import type { Added, InputFile, Overview } from './protocol.ts';
import { shown, words, type Settings } from './settings.ts';

/** Per kind in the overview: one and many. */
const KINDS: Record<string, [string, string]> = {
  people: ['person', 'people'],
  emails: ['email address', 'email addresses'],
  phones: ['phone number', 'phone numbers'],
  companies: ['company', 'companies'],
  addresses: ['street address', 'street addresses'],
  ids: ['ID, IBAN or password', 'IDs, IBANs and passwords'],
  words: ['own word', 'own words'],
};
const kindName = (kind: string, n: number) => KINDS[kind]?.[n === 1 ? 0 : 1] ?? kind;

/** 3 people, 2 email addresses: what a text or folder has that changes. */
export const changed = (o: Overview) => o.map((r) => `${en(r.count)} ${kindName(r.kind, r.count)}`).join(', ');

/** The size of the masked copy: the chosen files without the ones left out. */
export const copySize = (files: InputFile[], skipped: { path: string }[]) => {
  const out = new Set(skipped.map((f) => f.path));
  return files.reduce((n, f) => (out.has(f.path) ? n : n + f.file.size), 0);
};

/** Why Firefox and Safari can't save this copy, and what helps. */
export const tooBig = (bytes: number) => `${mb(bytes)} exceeds this browser’s ZIP download limit. Use Chrome or Edge to save directly to a folder, or ${IN_PARTS}.`;

export type Keep = { on: boolean; password: string };

type DirPicker = { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> };

/** Where the copy goes and what stays out of it: kept by the app, so a cancelled save comes back to the same choices. */
export type CopyChoice = { folder: boolean; parent?: FileSystemDirectoryHandle; dropPics: boolean };

export function Review(p: { ui: Ui; files: InputFile[]; scan: Scan; settings: Settings; keep: Keep; setKeep: (k: Keep) => void; choice: CopyChoice; setChoice: Dispatch<SetStateAction<CopyChoice>>; error: ReactNode; onDecide: (key: string, d: 'mask' | 'keep') => void; onAdd: (texts: string[]) => Promise<Added[]>; onNames: () => void; onSave: (toFolder: boolean, parent: FileSystemDirectoryHandle | undefined, leaveOut: string[]) => void }) {
  const { scan, files, keep } = p;
  const skipped = useMemo(() => new Set(scan.skipped.map((f) => f.path)), [scan.skipped]);
  // files with pictures inside: nobody checked them, so they can stay out of the copy
  const pics = useMemo(() => [...scan.pictures].filter((f) => !skipped.has(f)), [scan.pictures, skipped]);
  const { folder, parent, dropPics } = p.choice;
  const choose = (patch: Partial<CopyChoice>) => p.setChoice((c) => ({ ...c, ...patch }));
  const setDropPics = (on: boolean) => choose({ dropPics: on });
  const leaveOut = dropPics ? pics : [];
  const out = files.length - scan.skipped.length - leaveOut.length;
  const bytes = copySize(files, [...scan.skipped, ...leaveOut.map((path) => ({ path }))]);
  const zipOk = zipFits(bytes, useFreeSpace());
  const toFolder = canPickFolder && (folder || !zipOk);
  const stuck = !canPickFolder && !zipOk;
  const pick = async () => {
    try {
      choose({ parent: await (window as unknown as DirPicker).showDirectoryPicker({ mode: 'readwrite', id: 'masked' }) });
    } catch (e) {
      if ((e as DOMException).name !== 'AbortError') p.ui.fail(e);
    }
  };
  // while the list of names is open, the preview behind it waits: it is made again once, when the list closes
  const [names, setNames] = useState(false);
  const opened = useRef(scan.version);
  const showNames = () => (p.onNames(), (opened.current = scan.version), setNames(true));
  const [more, setMore] = useState(scan.added > 0);
  const [leaving, setLeaving] = useState(false);
  const open = scan.questions.filter((q) => !scan.answers[q.key]).length;
  const found = scan.overview.reduce((n, r) => n + r.count, 0);
  const gone = scan.skipped.length + leaveOut.length;
  // no folder chosen above: the save button asks for one
  const where = toFolder ? (parent ? `${parent.name} › masked-${today()}` : 'New folder') : 'ZIP file';
  return (
    <div className="page">
      <h1 tabIndex={-1}>{scan.overview.length ? 'Review before saving' : 'No personal data found'}</h1>
      {p.error}
      {!scan.usedModel && (
        <Note tone="watch">
          Local AI couldn’t start, so names in prose may be missed. Spot-check a few files below.
          {scan.modelError && <span className="meta block">{explain(scan.modelError).text}</span>}
        </Note>
      )}
      {scan.usedModel && scan.gpuError && <Note tone="watch">Switched from GPU to CPU. Same accuracy, slower speed.</Note>}
      <Numbers scan={scan} files={files.length - scan.skipped.length} onDetails={scan.overview.length ? showNames : undefined} />
      <NotChecked skipped={scan.skipped} pics={pics} drop={dropPics} setDrop={setDropPics} />
      <Check {...p} version={names ? opened.current : scan.version} />
      {scan.questions.length > 0 && <Questions scan={scan} onAnswer={p.onDecide} />}
      <section className="sect">
        <h2>Where to save</h2>
        <div className="choices" role="radiogroup" aria-label="Where to save">
          <Choice type="radio" name="save-to" pict={['zip', 4]} title="One ZIP file" text={zipOk ? undefined : `${mb(bytes)} is too big for one download.`} checked={!toFolder} disabled={!zipOk} onChange={() => choose({ folder: false })} />
          <Choice type="radio" name="save-to" pict={['folder', 1]} title="Into a folder" text={!canPickFolder ? 'Needs Chrome or Edge.' : parent ? `${parent.name} › masked-${today()}` : undefined} checked={toFolder} disabled={!canPickFolder} onChange={() => choose({ folder: true })}>
            <div className="choice-act">
              <button type="button" className="btn sm" onClick={() => void pick()}>
                <Icon name="folder" size={14} />
                {parent ? 'Change folder' : 'Choose folder'}
              </button>
            </div>
          </Choice>
        </div>
      </section>
      <section className="sect">
        <h2>More options</h2>
        <div className="switches">
          <Switch label="Add missed names" hint="Mask additional terms across all files." checked={more} onChange={setMore}>
            <AddName where="these files" onAdd={p.onAdd} />
          </Switch>
          <Switch label="Create recovery key" hint="Required to restore real names in AI responses later." checked={keep.on} onChange={(on) => p.setKeep({ ...keep, on })}>
            <label className="field">
              <span>Password for the key</span>
              <div className="row tight">
                <input className="pw grow" type="text" autoComplete="off" spellCheck={false} value={keep.password} onChange={(e) => p.setKeep({ ...keep, password: e.target.value })} />
                <button type="button" className="icon-btn" aria-label="Copy password" title="Copy" disabled={!keep.password} onClick={() => p.ui.copy(keep.password, 'Password copied')}>
                  <Icon name="copy" />
                </button>
                <button type="button" className="icon-btn" aria-label="New password" title="New password" onClick={() => p.setKeep({ ...keep, password: suggestPassword() })}>
                  <Icon name="retry" />
                </button>
              </div>
              <span className="meta">{keep.password ? 'Save this password. The key can’t be unlocked without it.' : 'Unencrypted: anyone with this key file can see the real names.'}</span>
            </label>
          </Switch>
        </div>
      </section>
      <section className="summary" aria-label="Summary">
        <div className="sect-head">
          <h2>Summary</h2>
          <button className="link sm" onClick={() => setLeaving(true)}>
            Change setup
          </button>
        </div>
        <Recap
          rows={[
            ['Files', `${plural(out, 'file', 'files')} masked${gone ? `, ${en(gone)} excluded` : ''}`],
            ['Replaced', found ? plural(found, 'name or detail', 'names and details') : 'Nothing'],
            ...(scan.questions.length ? ([['Questions', open ? `${en(open)} open, masked if skipped` : <Ready>All answered</Ready>]] as [string, ReactNode][]) : []),
            ['Recovery key', keep.on ? <Ready>{keep.password ? 'With password' : 'Without password'}</Ready> : 'None'],
            ['Saved to', where],
          ]}
        />
        {stuck && <Note tone="risk">{tooBig(bytes)}</Note>}
        <button className="btn pri big" disabled={!out || stuck} onClick={() => p.onSave(toFolder, parent, leaveOut)}>
          Save masked copy
        </button>
        <p className="meta">Original files are never modified.</p>
      </section>
      {names && <Names entries={scan.entries} settings={p.settings} onDecide={p.onDecide} onClose={() => setNames(false)} />}
      {leaving && <Confirm title="Change the setup?" text="Masking runs again. Your answers and added names on this page are lost." yes="Change setup" no="Stay here" onYes={() => p.ui.dispatch({ type: 'back' })} onClose={() => setLeaving(false)} />}
    </div>
  );
}

function Numbers({ scan, files, onDetails }: { scan: Scan; files: number; onDetails?: () => void }) {
  const total = scan.overview.reduce((n, r) => n + r.count, 0);
  if (!total) return <p className="meta">In {plural(files, 'file', 'files')}.</p>;
  return (
    <section className="numbers" aria-label="Found">
      <div className="numbers-total">
        <strong className="hero num">{en(total)}</strong>
        <span>{total === 1 ? 'personal detail to replace' : 'personal details to replace'}</span>
        <span className="meta">In {plural(files, 'file', 'files')}</span>
      </div>
      <div className="numbers-split">
        <Pie parts={scan.overview.map((r, i) => ({ key: r.kind, label: `${en(r.count)} ${kindName(r.kind, r.count)}`, value: r.count, slot: i }))} />
        <ul className="legend">
          {scan.overview.map((r, i) => (
            <li key={r.kind}>
              <i className="swatch" data-slot={slot(i)} aria-hidden="true" />
              <strong className="num">{en(r.count)}</strong>
              <span className="meta">{kindName(r.kind, r.count)}</span>
            </li>
          ))}
        </ul>
      </div>
      {onDetails && (
        <button className="link sm quiet numbers-more" onClick={onDetails}>
          View all replacements
        </button>
      )}
    </section>
  );
}

/** The slice colour for the n-th kind found: six hues that stay apart for colour-blind eyes, next to each other and
 * round the circle, then grey. Checked with the dataviz palette validator on the light and the dark panel. */
const slot = (i: number) => Math.min(i, 6);

/** How the kinds found split the whole: one slice each, a hairline of the panel between them. */
function Pie({ parts }: { parts: { key: string; label: string; value: number; slot: number }[] }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  const r = 48;
  const at = (share: number) => {
    const a = 2 * Math.PI * share - Math.PI / 2;
    return `${(r + r * Math.cos(a)).toFixed(2)} ${(r + r * Math.sin(a)).toFixed(2)}`;
  };
  let done = 0;
  return (
    <svg className="pie" viewBox={`-1 -1 ${2 * r + 2} ${2 * r + 2}`} role="img" aria-label={parts.map((p) => p.label).join(', ')}>
      {parts.map((p) => {
        const from = done / total;
        done += p.value;
        const to = done / total;
        const title = <title>{p.label}</title>;
        if (parts.length === 1) return <circle key={p.key} cx={r} cy={r} r={r} data-slot={slot(p.slot)}>{title}</circle>;
        return (
          <path key={p.key} d={`M${r} ${r}L${at(from)}A${r} ${r} 0 ${to - from > 0.5 ? 1 : 0} 1 ${at(to)}Z`} data-slot={slot(p.slot)}>
            {title}
          </path>
        );
      })}
    </svg>
  );
}

/** What the scan could not look into: files it could not read, and pictures nobody checked. */
function NotChecked({ skipped, pics, drop, setDrop }: { skipped: Scan['skipped']; pics: string[]; drop: boolean; setDrop: (on: boolean) => void }) {
  if (!skipped.length && !pics.length) return null;
  return (
    <section className="sect">
      <h2>
        {skipped.length > 0 && pics.length > 0 ? (
          <>
            Not scanned. <span>Excluded files and embedded images need a quick look.</span>
          </>
        ) : skipped.length > 0 ? (
          <>
            Excluded files. <span>Unsupported or skipped files stay out of the masked copy.</span>
          </>
        ) : (
          <>
            Unscanned images. <span>Text inside images is not masked. Check before sharing.</span>
          </>
        )}
      </h2>
      <div className="unchecked">
        {skipped.length > 0 && (
          <div className="unchecked-row">
            <Pict name="off" tint={0} />
            <div className="grow">
              <strong>{plural(skipped.length, 'file', 'files')} excluded</strong>
              <span className="meta block">{skipped.length === 1 ? (REASON[skipped[0]!.reason ?? '']?.[1] ?? 'Couldn’t read file. Excluded.') : 'Not included in the masked copy.'}</span>
              <FewFiles list={skipped.map((f) => ({ path: f.path, why: REASON[f.reason ?? '']?.[0] }))} />
            </div>
          </div>
        )}
        {pics.length > 0 && (
          <div className="unchecked-row">
            <Pict name="picture" tint={0} />
            <div className="grow">
              <strong>Embedded images in {plural(pics.length, 'file', 'files')}</strong>
              <span className="meta block">Image contents aren’t scanned (e.g. screenshots or scanned IDs).</span>
              <FewFiles list={pics.map((path) => ({ path }))} />
              <Toggle label="Exclude these files" checked={drop} onChange={setDrop} />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** The first five files on view, the rest on request. */
function FewFiles({ list }: { list: { path: string; why?: string }[] }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul className="paths few">
        {(all ? list : list.slice(0, 5)).map((f) => (
          <li key={f.path}>
            {f.path} {f.why && <span className="meta">{f.why}</span>}
          </li>
        ))}
      </ul>
      {list.length > 5 && (
        <button type="button" className="link sm quiet" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${en(list.length)}`}
        </button>
      )}
    </>
  );
}

type Doc = { path: string; outPath: string; segments: PreviewSegment[]; more: boolean };

/** A mail or document shows best what masking does; archives and data dumps come last. */
function firstPreview(fs: InputFile[]): string {
  const rank = (p: string) => ['eml', 'msg', 'docx', 'pptx', 'txt', 'md', 'xlsx', 'csv', 'pdf', 'json'].indexOf(p.split('.').pop()!.toLowerCase()) + 1 || 99;
  return [...fs].sort((a, b) => rank(a.path) - rank(b.path))[0]?.path ?? '';
}

/** One file before and after, any file to pick, a name to add, and every name found. */
/** One file before and after, any file to pick, and the words left unchanged on request. */
function Check({ ui, files, scan, settings, version }: Parameters<typeof Review>[0] & { version: number }) {
  const paths = useMemo(() => files.map((f) => f.path), [files]);
  const skipped = useMemo(() => new Set(scan.skipped.map((f) => f.path)), [scan.skipped]);
  const [path, setPath] = useState(() => firstPreview(files.filter((f) => !skipped.has(f.path))) || paths[0]!);
  const [doc, setDoc] = useState<Doc | null>(null);
  // where the slider stands, from 0 (all masked) to 1 (all original)
  const [x, setX] = useState(0.5);
  // a long file shows its start; the rest opens on request
  const [whole, setWhole] = useState(false);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setDoc((d) => (d?.path === path ? d : null));
    setWhole(false);
    if (skipped.has(path)) return;
    let live = true;
    ui.call({ type: 'preview', path }).then((d) => live && setDoc(d), (e) => live && ui.fail(e));
    return () => void (live = false);
  }, [path, version]);
  useLayoutEffect(() => setLong(!!body.current && body.current.scrollHeight > 400), [doc]);
  // only a file with changes gets the slider
  const split = !!doc && doc.path === path && !skipped.has(path) && doc.segments.some((s) => s.edits.length > 0);
  // each change knows where it sits, so the slider shows its original left of the line and its stand-in right of it
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !split) return;
    const measure = () => {
      const b = el.getBoundingClientRect();
      el.style.setProperty('--bw', `${b.width}px`);
      for (const p of el.querySelectorAll<HTMLElement>('.pair')) {
        const r = p.getBoundingClientRect();
        p.style.setProperty('--l', `${r.left - b.left}px`);
        p.style.setProperty('--w', `${r.width}px`);
      }
    };
    measure();
    const size = new ResizeObserver(measure);
    size.observe(el);
    // a sheet tab, a fold opened, a table scrolled sideways: the changes move
    const change = new MutationObserver(measure);
    change.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    el.addEventListener('scroll', measure, true);
    return () => (size.disconnect(), change.disconnect(), el.removeEventListener('scroll', measure, true));
  }, [doc, split]);
  const drag = (e: PointerEvent<HTMLElement>) => {
    const b = body.current!.getBoundingClientRect();
    setX(Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)));
  };
  return (
    <section className="sect">
      <h2>Preview</h2>
      <div className="viewer">
        <div className="viewer-bar">
          <FilePicker files={paths} value={path} onPick={setPath} skipped={skipped} pictures={scan.pictures} />
          <button className="icon-btn" aria-label="Random file" title="Random file" onClick={() => setPath(paths[Math.floor(Math.random() * paths.length)]!)}>
            <Icon name="shuffle" />
          </button>
        </div>
        {/* the slider of the home page, on the file itself: the original left of the line, the masked copy right */}
        {split && (
          <div className="viewer-tags" aria-hidden="true">
            <span>Original</span>
            <span>Masked</span>
          </div>
        )}
        <div ref={body} className={`viewer-body ${long && !whole ? 'cut' : ''} ${split ? 'split' : ''}`} style={split ? ({ '--sx': x } as React.CSSProperties) : undefined}>
          {skipped.has(path) ? (
            <NoPreview reason={scan.skipped.find((f) => f.path === path)?.reason} />
          ) : doc ? (
            // a file the preview cannot draw stays one file: the page, the scan and the copy go on
            <Boundary key={`${doc.path} ${version}`} fallback={() => <Empty icon="warn" line="This file’s preview can’t be shown. Its masked copy isn’t affected." />}>
              <Split.Provider value={split}>
                <Preview key={doc.path} path={doc.path} segments={doc.segments} mode="after" more={doc.more} />
              </Split.Provider>
            </Boundary>
          ) : (
            <div className="empty">
              <Spinner />
            </div>
          )}
          {split && (
            <div className="split-handle" onPointerDown={(e) => (e.currentTarget.setPointerCapture(e.pointerId), drag(e))} onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && drag(e)}>
              <input type="range" className="sr-only" min={0} max={100} value={Math.round(x * 100)} aria-label="Slide between the original and the masked file" onChange={(e) => setX(+e.target.value / 100)} />
            </div>
          )}
        </div>
        {long && (
          <button type="button" className="link sm viewer-more" onClick={() => setWhole(!whole)}>
            {whole ? 'Show less' : 'Show full file'}
          </button>
        )}
      </div>
      {settings.keepOn && words(settings.keep).length > 0 && <p className="meta">Unchanged as you asked: {words(settings.keep).join(', ')}.</p>}
    </section>
  );
}

/** The words the app is not sure about, one card at a time. Skipped ones are masked. */
function Questions({ scan, onAnswer }: { scan: Scan; onAnswer: (key: string, d: 'mask' | 'keep') => void }) {
  const list = scan.questions;
  const first = list.findIndex((q) => !scan.answers[q.key]);
  const [at, setAt] = useState(first < 0 ? list.length : first);
  const [gone, setGone] = useState<'mask' | 'keep' | ''>('');
  const answered = list.filter((q) => scan.answers[q.key]);
  const answer = (d: 'mask' | 'keep') => {
    onAnswer(list[at]!.key, d);
    setGone(d);
    setTimeout(() => (setGone(''), setAt(at + 1)), 180);
  };
  return (
    <section className="sect">
      <h2>
        Confirm {plural(list.length, 'uncertain match', 'uncertain matches')}. <span>Decide what to mask or keep. Skipped items are masked.</span>
      </h2>
      {at < list.length ? (
        <>
          <Ask key={list[at]!.key} q={list[at]!} out={gone} onAnswer={answer} />
          <div className="row between">
            <button className="link sm" disabled={at === 0} onClick={() => setAt(at - 1)}>
              <Icon name="back" size={14} />
              Previous
            </button>
            <span className="meta num">
              {at + 1} of {list.length}
            </span>
            <button className="link sm" onClick={() => setAt(list.length)}>
              Mask remaining
            </button>
          </div>
        </>
      ) : (
        <div className="asked">
          <Icon name="check" size={20} />
          <span className="grow">
            {answered.length === list.length ? 'All answered' : `${en(answered.length)} answered, ${en(list.length - answered.length)} masked`}: {en(answered.filter((q) => scan.answers[q.key] === 'keep').length)} kept as they are.
          </span>
          <button className="link sm" onClick={() => setAt(0)}>
            Change answers
          </button>
        </div>
      )}
    </section>
  );
}

function Ask({ q, out, onAnswer }: { q: Question; out: string; onAnswer: (d: 'mask' | 'keep') => void }) {
  // the next card appears under the pointer: a double click or a quick second click must not answer it too
  const shownAt = useRef(Date.now());
  const answer = (e: MouseEvent, d: 'mask' | 'keep') => e.detail <= 1 && Date.now() - shownAt.current > 400 && onAnswer(d);
  return (
    <div className={`ask ${out ? `out-${out}` : ''}`}>
      <p className="ask-q">{q.kind === 'org' ? 'Mask as company?' : 'Mask as person?'}</p>
      <span className="term">{q.text}</span>
      {q.contexts.slice(0, 2).map((c, i) => (
        <blockquote key={i}>
          …{c.text.slice(Math.max(0, c.at - 70), c.at).replace(/^\S*\s/, '')}
          <mark className="point">{c.text.slice(c.at, c.at + q.text.length)}</mark>
          {c.text.slice(c.at + q.text.length, c.at + q.text.length + 70).replace(/\s\S*$/, '')}…
        </blockquote>
      ))}
      <span className="meta">
        {plural(q.mentions, 'time', 'times')} in {plural(q.files, 'file', 'files')}
      </span>
      <div className="row">
        <button className="btn pri" autoFocus onClick={(e) => answer(e, 'mask')}>
          Mask
        </button>
        <button className="btn" onClick={(e) => answer(e, 'keep')}>
          Keep
        </button>
      </div>
    </div>
  );
}

/** Files with pictures inside: nobody checked what the pictures show. */
export function Pictures({ list, children }: { list: string[]; children?: ReactNode }) {
  return (
    <details className="fold">
      <summary>
        <Icon name="image" size={14} />
        <span>{children ?? `Pictures inside ${plural(list.length, 'file', 'files')} are not checked`}</span>
        <Icon name="chevron" size={14} className="caret" />
      </summary>
      <div className="fold-body">
        <Paths list={list} />
      </div>
    </details>
  );
}

/** Names the scan missed, as chips: each says how often it was found, or why it was not taken. */
export function AddName({ where, disabled, onAdd }: { where: string; disabled?: boolean; onAdd: (texts: string[]) => Promise<Added[]> }) {
  const [text, setText] = useState('');
  const [taken, setTaken] = useState<Added[]>([]);
  const [said, setSaid] = useState('');
  const say = (a: Added) =>
    a.refused === 'word' ? `“${a.text}” is an ordinary word, so it stays. Type the full name.` : a.refused === 'short' ? `“${a.text}” is too short to mask safely.` : `“${a.text}” is not in ${where}.`;
  const add = async () => {
    const list = words(text);
    if (!list.length || disabled) return;
    setText('');
    const r = await onAdd(list);
    const ok = r.filter((a) => !a.refused && (a.count || a.partial));
    setTaken((t) => [...t.filter((x) => !ok.some((a) => a.text === x.text)), ...ok]);
    setSaid(r.filter((a) => !ok.includes(a)).map(say).join(' '));
  };
  return (
    <div className="add">
      <div className="chips" onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement | null)?.focus()}>
        {taken.map((a) => (
          <span key={a.text} className="chip-word done" title={a.partial ? 'Masked wherever it occurs' : undefined}>
            {a.text}
            <span className="num">{a.count ? `${en(a.count)}×` : ''}</span>
          </span>
        ))}
        <input
          type="text"
          aria-label="A name the app missed"
          placeholder={taken.length ? 'Add more' : 'Type a name, then Enter'}
          disabled={disabled}
          value={text}
          onChange={(e) => (setText(e.target.value), setSaid(''))}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), void add())}
        />
      </div>
      {said && (
        <p className="meta" role="status">
          {said}
        </p>
      )}
    </div>
  );
}

/** Every name found, with its stand-in: Mask or Keep per row. */
function Names({ entries, settings, onDecide, onClose }: { entries: Entry[] | null; settings: Settings; onDecide: (key: string, d: 'mask' | 'keep') => void; onClose: () => void }) {
  const [filter, setFilter] = useState('');
  const f = filter.toLowerCase();
  const rows = (entries ?? []).filter((e) => !f || e.text.toLowerCase().includes(f) || e.substitute.toLowerCase().includes(f));
  const kind = { first: 'first name', last: 'surname', org: 'company' };
  return (
    <Modal title="All replacements" wide onClose={onClose}>
      <p className="meta">{entries ? `${plural(entries.length, 'entry', 'entries')}. Toggle off to keep a term unchanged everywhere.` : 'Loading replacements'}</p>
      <label className="search">
        <Icon name="search" size={14} />
        <input type="search" aria-label="Find a name" placeholder="Find a name" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </label>
      <div className="grid names">
        <table>
          <thead>
            <tr>
              <th>Original</th>
              <th>Replacement</th>
              <th className="num">Mentions</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 300).map((e) => (
              <tr key={e.key}>
                <td>
                  {e.text} <span className="meta">{kind[e.kind]}</span>
                </td>
                <td>{e.decision === 'keep' || e.substitute === e.text ? <span className="meta">stays</span> : <StandIn group={e.kind === 'org' ? 'org' : 'person'} text={shown(settings, e.kind === 'org' ? 'org' : 'person', e.substitute)} />}</td>
                <td className="num">{en(e.mentions)}</td>
                <td className="end">
                  <Toggle hidden label={`Mask ${e.text}`} checked={e.decision !== 'keep'} onChange={(on) => onDecide(e.key, on ? 'mask' : 'keep')} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {entries && !rows.length && <p className="meta grid-more">{entries.length ? 'No names match.' : 'No names found.'}</p>}
      </div>
      {rows.length > 300 && <p className="meta">Showing 300 of {en(rows.length)}. Type to find the others.</p>}
    </Modal>
  );
}
