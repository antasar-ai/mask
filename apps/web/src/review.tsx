// After the scan, one page: what was found, what could not be checked, a look at any file before and after, the
// words the app is not sure about, more options (names, where the copy goes, the recovery key), and a summary.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent, type ReactNode, type SetStateAction } from 'react';
import type { Entry, PreviewSegment, Question } from '@antasar/mask-core';
import type { Scan, Ui } from './App.tsx';
import { baseName, canPickFolder, Confirm, en, FilePicker, Icon, mb, Modal, Note, Paths, Pict, plural, Ready, REASON, Recap, Spinner, StandIn, suggestPassword, Switch, today, Toggle, useFreeSpace, zipFits, type PictName } from './parts.tsx';
import { NoPreview, Preview } from './preview.tsx';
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
export const tooBig = (bytes: number) => `${mb(bytes)} is too big for one download in this browser. Open it in Chrome or Edge to save into a folder, or choose fewer files.`;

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
  const where = toFolder ? (parent ? `${parent.name} › masked-${today()}` : `New folder, masked-${today()}`) : 'ZIP file to download';
  return (
    <div className="page">
      <h1 tabIndex={-1}>{scan.overview.length ? 'Check the result' : 'Nothing to mask found'}</h1>
      {p.error}
      {!scan.usedModel && <Note tone="watch">The AI model could not start, so names inside sentences can be missed. Look through a few files below.</Note>}
      {scan.usedModel && scan.gpuError && <Note tone="watch">The graphics card failed, so the processor ran the AI model. Same result, but slower.</Note>}
      <Numbers scan={scan} files={files.length - scan.skipped.length} onDetails={scan.overview.length ? showNames : undefined} />
      <NotChecked skipped={scan.skipped} pics={pics} drop={dropPics} setDrop={setDropPics} />
      <Check {...p} version={names ? opened.current : scan.version} />
      {scan.questions.length > 0 && <Questions scan={scan} onAnswer={p.onDecide} />}
      <section className="sect">
        <h2>More options</h2>
        <div className="switches">
          <Switch label="Mask more names" hint="Names the app missed. Each is masked in every file." checked={more} onChange={setMore}>
            <AddName where="these files" onAdd={p.onAdd} />
          </Switch>
          {canPickFolder && (
            <Switch label="Save into a folder" hint={zipOk ? `A new folder, masked-${today()}, goes inside the folder you choose. Off: one ZIP file to download.` : `${mb(bytes)} is too big for one ZIP download, so it goes into a folder.`} checked={toFolder} disabled={!zipOk} onChange={(on) => choose({ folder: on })}>
              <button type="button" className="slot" onClick={() => void pick()}>
                <Pict name="folder" tint={1} />
                <span className="slot-text">
                  <strong>{parent ? parent.name : 'Choose a folder'}</strong>
                  <span className="meta">{parent ? `masked-${today()} goes inside it` : 'Or choose it when you save'}</span>
                </span>
                <span className="btn sm">{parent ? 'Change' : 'Choose'}</span>
              </button>
            </Switch>
          )}
          <Switch label="Create a recovery key" hint="It brings the real names back into an AI answer. Without it, they can’t come back." checked={keep.on} onChange={(on) => p.setKeep({ ...keep, on })}>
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
              <span className="meta">{keep.password ? 'Write it down. Without it, the key can’t be opened.' : 'Without a password, anyone with the key can read the real names.'}</span>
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
            ['Files', `${plural(out, 'file', 'files')} masked${gone ? `, ${en(gone)} left out` : ''}`],
            ['Replaced', found ? plural(found, 'name or detail', 'names and details') : 'Nothing'],
            ...(scan.questions.length ? ([['Questions', open ? `${en(open)} open, masked if skipped` : <Ready>All answered</Ready>]] as [string, ReactNode][]) : []),
            ['Saved to', where],
            ['Recovery key', keep.on ? <Ready>{keep.password ? 'With password' : 'Without password'}</Ready> : 'None'],
          ]}
        />
        {stuck && <Note tone="risk">{tooBig(bytes)}</Note>}
        <button className="btn pri big" disabled={!out || stuck} onClick={() => p.onSave(toFolder, parent, leaveOut)}>
          Save masked copy
        </button>
        <p className="meta">Your original files stay as they are.</p>
      </section>
      {names && <Names entries={scan.entries} settings={p.settings} onDecide={p.onDecide} onClose={() => setNames(false)} />}
      {leaving && <Confirm title="Change the setup?" text="Masking runs again. Your answers and added names on this page are lost." yes="Change setup" no="Stay here" onYes={() => p.ui.dispatch({ type: 'back' })} onClose={() => setLeaving(false)} />}
    </div>
  );
}

/** Pictograms for the kinds of data found. */
const KIND_PICT: Record<string, PictName> = { people: 'person', emails: 'mail', phones: 'phone', companies: 'company', addresses: 'address', ids: 'bank', words: 'words' };

function Numbers({ scan, files, onDetails }: { scan: Scan; files: number; onDetails?: () => void }) {
  return (
    <section className="numbers" aria-label="Found">
      {scan.overview.length > 0 && (
        <ul>
          {scan.overview.map((r) => (
            <li key={r.kind}>
              <Pict name={KIND_PICT[r.kind] ?? 'person'} tint={0} />
              <span>
                <strong className="num">{en(r.count)}</strong>
                <span className="meta block">{kindName(r.kind, r.count)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="row between">
        <span className="meta">
          In {plural(files, 'file', 'files')}. {scan.overview.length ? 'Each gets a replacement.' : ''}
        </span>
        {onDetails && (
          <button className="link sm" onClick={onDetails}>
            Details
          </button>
        )}
      </div>
    </section>
  );
}

/** What the scan could not look into: files it could not read, and pictures nobody checked. */
function NotChecked({ skipped, pics, drop, setDrop }: { skipped: Scan['skipped']; pics: string[]; drop: boolean; setDrop: (on: boolean) => void }) {
  if (!skipped.length && !pics.length) return null;
  return (
    <section className="sect">
      <h2>
        Not checked. <span>Check these before you share.</span>
      </h2>
      <div className="unchecked">
        {skipped.length > 0 && (
          <div className="unchecked-row">
            <Pict name="off" tint={0} />
            <div className="grow">
              <strong>{plural(skipped.length, 'file', 'files')} left out</strong>
              <span className="meta block">{skipped.length === 1 ? (REASON[skipped[0]!.reason ?? '']?.[1] ?? 'It could not be read, so it is left out.') : 'They are not in the copy. The list says why.'}</span>
              <details className="fold">
                <summary>
                  <span>Show the files</span>
                  <Icon name="chevron" size={14} className="caret" />
                </summary>
                <ul className="paths">
                  {skipped.slice(0, 50).map((f) => (
                    <li key={f.path}>
                      {f.path} <span className="meta">{REASON[f.reason ?? '']?.[0] ?? ''}</span>
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          </div>
        )}
        {pics.length > 0 && (
          <div className="unchecked-row">
            <Pict name="picture" tint={0} />
            <div className="grow">
              <strong>Pictures inside {plural(pics.length, 'file', 'files')}</strong>
              <span className="meta block">Nobody checked what they show, such as a scanned ID.</span>
              <details className="fold">
                <summary>
                  <span>Show the files</span>
                  <Icon name="chevron" size={14} className="caret" />
                </summary>
                <Paths list={pics} />
              </details>
              <Toggle label="Leave these files out of the copy" checked={drop} onChange={setDrop} />
            </div>
          </div>
        )}
      </div>
    </section>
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
  const [mode, setMode] = useState<'before' | 'after'>('after');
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
  useLayoutEffect(() => setLong(!!body.current && body.current.scrollHeight > 400), [doc, mode]);
  const before = mode === 'before';
  return (
    <section className="sect">
      <h2>Preview</h2>
      <div className="viewer">
        <div className="viewer-bar">
          <FilePicker files={paths} value={path} onPick={setPath} skipped={skipped} pictures={scan.pictures} />
          <button className="icon-btn" aria-label="Random file" title="Random file" onClick={() => setPath(paths[Math.floor(Math.random() * paths.length)]!)}>
            <Icon name="shuffle" />
          </button>
          <button type="button" className={`btn sm peek ${before ? 'on' : ''}`} aria-pressed={before} onClick={() => setMode(before ? 'after' : 'before')}>
            <Icon name="eye" size={14} />
            Show original
          </button>
        </div>
        <div ref={body} className={`viewer-body ${long && !whole ? 'cut' : ''}`}>
          {doc && doc.outPath !== doc.path && <p className="meta renamed">Saved as {baseName(doc.outPath)}</p>}
          {skipped.has(path) ? (
            <NoPreview reason={scan.skipped.find((f) => f.path === path)?.reason} />
          ) : doc ? (
            <Preview key={doc.path} path={doc.path} segments={doc.segments} mode={mode} more={doc.more} />
          ) : (
            <div className="empty">
              <Spinner />
            </div>
          )}
        </div>
        {long && (
          <button type="button" className="link sm viewer-more" onClick={() => setWhole(!whole)}>
            {whole ? 'Show less' : 'Show the whole file'}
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
        {plural(list.length, 'question', 'questions')}. <span>Skipped ones are masked.</span>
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
              Skip the rest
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
      <p className="ask-q">{q.kind === 'org' ? 'Is this a company?' : 'Is this a person’s name?'}</p>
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
          Yes, mask it
        </button>
        <button className="btn" onClick={(e) => answer(e, 'keep')}>
          No, keep it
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
    <Modal title="What gets replaced" wide onClose={onClose}>
      <p className="meta">{entries ? `${plural(entries.length, 'name', 'names')}. Keep one, and it stays in every file.` : 'Loading the names'}</p>
      <label className="search">
        <Icon name="search" size={14} />
        <input type="search" aria-label="Find a name" placeholder="Find a name" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </label>
      <div className="grid names">
        <table>
          <thead>
            <tr>
              <th>In your files</th>
              <th>Becomes</th>
              <th className="num">Times</th>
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
