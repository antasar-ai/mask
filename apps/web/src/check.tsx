// After the scan: the words the app is not sure about, then a look at the files before and after.

import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { Entry, PreviewSegment, Question } from '@antasar/mask-core';
import type { Scan, Ui } from './App.tsx';
import { BEFORE_AFTER, baseName, en, Example, FilePicker, Head, Icon, LeftOut, Note, Paths, plural, Segmented, Spinner, StandIn } from './parts.tsx';
import { NoPreview, Preview } from './preview.tsx';
import type { Added, InputFile, Overview } from './protocol.ts';
import { shown, words, type Settings } from './settings.ts';

/** Per kind in the overview: one, many, and what happens when there is no example. */
const OVERVIEW: Record<string, [string, string, string]> = {
  people: ['person', 'people', 'realistic names'],
  emails: ['email address', 'email addresses', 'realistic addresses'],
  phones: ['phone number', 'phone numbers', 'replaced by a tag'],
  companies: ['company', 'companies', 'realistic names'],
  addresses: ['street address', 'street addresses', 'another street'],
  ids: ['IBAN, ID or password', 'IBANs, IDs and passwords', 'replaced by a tag'],
  words: ['word you listed', 'words you listed', 'other words'],
};
const kindName = (kind: string, n: number) => OVERVIEW[kind]?.[n === 1 ? 0 : 1] ?? kind;
/** The colour group of each kind, as the preview tints its stand-ins. */
const KIND_GROUP: Record<string, string> = { people: 'person', emails: 'person', phones: 'person', companies: 'org', addresses: 'address', ids: 'ids', words: 'words' };

/** 3 people, 2 email addresses: what a text or folder has that changes. */
export const changed = (o: Overview) => o.map((r) => `${en(r.count)} ${kindName(r.kind, r.count)}`).join(', ');

export function Questions({ scan, error, onAnswer, onDone, onBack }: { scan: Scan; error: ReactNode; onAnswer: (key: string, d: 'mask' | 'keep') => void; onDone: () => void; onBack: () => void }) {
  const [q, setQ] = useState(0);
  const list = scan.questions;
  const now = list[Math.min(q, list.length - 1)]!;
  return (
    <div className="col">
      <Head title="Are these names?" lead={`The app is not sure about ${plural(list.length, 'word', 'words')}. Any you skip are masked.`} />
      {error}
      <Ask
        key={now.key}
        q={now}
        n={q}
        total={list.length}
        chosen={scan.answers[now.key]}
        onAnswer={(d) => {
          onAnswer(now.key, d);
          if (q + 1 < list.length) setQ(q + 1);
          else onDone();
        }}
      />
      <div className="row between">
        <button className="btn ghost back" onClick={() => (q > 0 ? setQ(q - 1) : onBack())}>
          <Icon name="back" size={14} />
          {q > 0 ? 'Back' : 'Back to set up'}
        </button>
        <button className="link" onClick={onDone}>
          Skip the rest: mask them all
        </button>
      </div>
    </div>
  );
}

function Ask({ q, n, total, chosen, onAnswer }: { q: Question; n: number; total: number; chosen?: 'mask' | 'keep'; onAnswer: (d: 'mask' | 'keep') => void }) {
  // the next question appears under the pointer: a double click or a quick second click must not answer it too
  const shownAt = useRef(Date.now());
  const answer = (e: MouseEvent, d: 'mask' | 'keep') => e.detail <= 1 && Date.now() - shownAt.current > 400 && onAnswer(d);
  return (
    <div className="ask">
      <div className="row between">
        <span className="meta num">
          {n + 1} of {total}
        </span>
        <span className="meta">
          {plural(q.mentions, 'time', 'times')} in {plural(q.files, 'file', 'files')}
        </span>
      </div>
      <span className="term">{q.text}</span>
      {q.contexts.slice(0, 2).map((c, i) => (
        <blockquote key={i}>
          …{c.text.slice(Math.max(0, c.at - 70), c.at).replace(/^\S*\s/, '')}
          <mark className="point">{c.text.slice(c.at, c.at + q.text.length)}</mark>
          {c.text.slice(c.at + q.text.length, c.at + q.text.length + 70).replace(/\s\S*$/, '')}…
        </blockquote>
      ))}
      <p className="ask-q">{q.kind === 'org' ? 'Is this a company?' : 'Is this a person’s name?'}</p>
      <div className="row">
        <button className="btn pri" autoFocus onClick={(e) => answer(e, 'mask')}>
          {chosen === 'mask' && <Icon name="check" size={14} />}
          Mask it
        </button>
        <button className="btn outline" onClick={(e) => answer(e, 'keep')}>
          {chosen === 'keep' && <Icon name="check" size={14} />}
          Keep it
        </button>
      </div>
    </div>
  );
}

type Doc = { path: string; outPath: string; segments: PreviewSegment[]; more: boolean };

/** A mail or document shows best what masking does; archives and data dumps come last. */
function firstPreview(fs: InputFile[]): string {
  const rank = (p: string) => ['eml', 'msg', 'docx', 'pptx', 'txt', 'md', 'xlsx', 'csv', 'pdf', 'json'].indexOf(p.split('.').pop()!.toLowerCase()) + 1 || 99;
  return [...fs].sort((a, b) => rank(a.path) - rank(b.path))[0]?.path ?? '';
}

export function Check({ ui, files, scan, settings, error, onDecide, onAdd, onNames }: { ui: Ui; files: InputFile[]; scan: Scan; settings: Settings; error: ReactNode; onDecide: (key: string, d: 'mask' | 'keep') => void; onAdd: (texts: string[]) => Promise<Added[]>; onNames: () => void }) {
  const paths = useMemo(() => files.map((f) => f.path), [files]);
  const skipped = useMemo(() => new Set(scan.skipped.map((f) => f.path)), [scan.skipped]);
  const [path, setPath] = useState(() => firstPreview(files.filter((f) => !skipped.has(f.path))) || paths[0]!);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [mode, setMode] = useState<'before' | 'after'>('after');
  const [names, setNames] = useState(false);
  // while the list of names is open, the preview behind it waits: it is made again once, when the list closes
  const opened = useRef(scan.version);
  const version = names ? opened.current : scan.version;
  // a decision changes the copy: the preview is made again
  useEffect(() => {
    setDoc((d) => (d?.path === path ? d : null));
    if (skipped.has(path)) return;
    let live = true;
    ui.call({ type: 'preview', path }).then((d) => live && setDoc(d), (e) => live && ui.fail(e));
    return () => void (live = false);
  }, [path, version]);
  const nothing = files.length === scan.skipped.length;
  const off = [!settings.groups.amount && 'amounts', !settings.groups.person && 'people', !settings.groups.org && 'companies', !settings.groups.address && 'street addresses', !settings.groups.ids && 'IBANs, IDs and passwords'].filter(Boolean);
  const kept = [...off, 'product names such as SAP and Jira', 'city names', ...words(settings.keep).slice(0, 6)].join(', ');
  const rescan = (
    <button className="btn ghost back" onClick={() => ui.dispatch({ type: 'back' })}>
      <Icon name="back" size={14} />
      Change settings and scan again
    </button>
  );
  const questions = scan.questions.length > 0 && (
    <button className="btn ghost" onClick={() => ui.dispatch({ type: 'questions' })}>
      Questions
    </button>
  );
  const next = (
    <button className="btn pri" disabled={nothing} onClick={() => ui.dispatch({ type: 'continue' })}>
      Continue
    </button>
  );
  return (
    <div className="wide">
      <Head title="Check that no real names are left" lead="Open 3 or 4 files. Before is your original, After is what you share.">
        <div className="head-end">
          {rescan}
          {questions}
          {next}
        </div>
      </Head>
      {error}
      {!scan.usedModel && (
        <Note tone="watch">
          {scan.modelError ? 'The AI model could not start' : 'The AI model was not used'}, so names inside sentences can be missed. Open 3 or 4 files, look for real names, and add any you find below.
          {scan.modelError && <span className="meta block">{scan.modelError}</span>}
        </Note>
      )}
      {scan.usedModel && scan.gpuError && (
        <Note tone="watch">
          The graphics card did not work, so the AI model ran on the processor. The result is the same, the scan took longer.
          <span className="meta block">{scan.gpuError}</span>
        </Note>
      )}
      <div className="split">
        <section className="viewer">
          <div className="viewer-bar">
            <FilePicker files={paths} value={path} onPick={setPath} skipped={skipped} pictures={scan.pictures} />
            <button className="btn ghost sm" onClick={() => setPath(paths[Math.floor(Math.random() * paths.length)]!)}>
              <Icon name="shuffle" size={14} />
              Random file
            </button>
            <Segmented label="Show" value={mode} options={BEFORE_AFTER} onChange={setMode} />
          </div>
          <div className="viewer-body">
            {doc && doc.outPath !== doc.path && <p className="meta renamed">The file name becomes {baseName(doc.outPath)}</p>}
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
        </section>
        <aside className="panel">
          {nothing && <Note tone="risk">None of the files could be read, so there is nothing to copy. Go back and choose other files.</Note>}
          <div className="row between">
            <h2>What changes</h2>
            {scan.overview.length > 0 && (
              <button className="link sm" onClick={() => (onNames(), (opened.current = scan.version), setNames(true))}>
                See all names
              </button>
            )}
          </div>
          <div className="rules">
            {scan.overview.map((r) => (
              <div key={r.kind} className="rule">
                <span className="count num">{en(r.count)}</span>
                <span>{kindName(r.kind, r.count)}</span>
                {r.before && r.after ? <Example was={r.before} group={KIND_GROUP[r.kind]} now={shown(settings, r.kind, r.after)} /> : <span className="ex">{settings.style === 'placeholder' && /people|companies|addresses|words/.test(r.kind) ? 'placeholders' : OVERVIEW[r.kind]?.[2]}</span>}
              </div>
            ))}
            {!scan.overview.length && <p className="meta">Nothing to mask was found.</p>}
          </div>
          <AddName where="these files" onAdd={onAdd} />
          <p className="meta">Stays as it is: {kept}.</p>
          <LeftOut list={scan.skipped} />
          {scan.pictures.size > 0 && <Pictures list={[...scan.pictures]} />}
        </aside>
      </div>
      <div className="row between check-foot">
        {rescan}
        <div className="row">
          {questions}
          {next}
        </div>
      </div>
      {names && <Names entries={scan.entries} settings={settings} onDecide={onDecide} onClose={() => setNames(false)} />}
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

/** A name the scan missed. The answer says where it was found, or why it was not taken. */
export function AddName({ where, disabled, onAdd }: { where: string; disabled?: boolean; onAdd: (texts: string[]) => Promise<Added[]> }) {
  const [text, setText] = useState('');
  const [said, setSaid] = useState('');
  const say = (a: Added) =>
    a.refused === 'word'
      ? `“${a.text}” is an ordinary word, so it stays. Type the full name.`
      : a.refused === 'short'
        ? `“${a.text}” is too short to mask safely.`
        : a.partial
          ? `“${a.text}” is masked wherever it occurs${a.count ? `, in at least ${plural(a.count, 'place', 'places')}` : ''}.`
          : a.count
            ? `“${a.text}” is masked in ${plural(a.count, 'place', 'places')}.`
            : `“${a.text}” is not in ${where}.`;
  return (
    <form
      className="add"
      onSubmit={async (e) => {
        e.preventDefault();
        const list = words(text);
        if (!list.length || disabled) return;
        setText('');
        setSaid((await onAdd(list)).map(say).join(' '));
      }}
    >
      <div className="row tight">
        <input type="text" className="grow" aria-label="A name the scan missed" placeholder="Missed a name? Type it here" value={text} onChange={(e) => (setText(e.target.value), setSaid(''))} />
        <button className="btn outline" disabled={disabled || !text.trim()}>
          Mask it
        </button>
      </div>
      {said && (
        <p className="meta" role="status">
          {said}
        </p>
      )}
    </form>
  );
}

/** Every name found, with its stand-in: Mask or Keep per row. */
function Names({ entries, settings, onDecide, onClose }: { entries: Entry[] | null; settings: Settings; onDecide: (key: string, d: 'mask' | 'keep') => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState('');
  useEffect(() => ref.current?.showModal(), []);
  const f = filter.toLowerCase();
  const rows = (entries ?? []).filter((e) => !f || e.text.toLowerCase().includes(f) || e.substitute.toLowerCase().includes(f));
  const kind = { first: 'first name', last: 'surname', org: 'company' };
  return (
    <dialog ref={ref} className="names" onClose={onClose} aria-labelledby="names-h">
      <div className="row between">
        <h2 id="names-h">All names found</h2>
        <button className="icon-btn" aria-label="Close" onClick={() => ref.current?.close()}>
          <Icon name="x" size={14} />
        </button>
      </div>
      <p className="meta">{entries ? `${plural(entries.length, 'first name, surname or company', 'first names, surnames and companies')}, each on its own row. Keep one, and it stays in every file.` : 'Loading the names'}</p>
      <label className="search">
        <Icon name="search" size={14} />
        <input type="search" aria-label="Find a name" placeholder="Find a name" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </label>
      <div className="grid">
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
                <td>{e.decision === 'keep' ? <span className="meta">stays</span> : <StandIn group={e.kind === 'org' ? 'org' : 'person'} text={shown(settings, e.kind === 'org' ? 'org' : 'person', e.substitute)} />}</td>
                <td className="num">{en(e.mentions)}</td>
                <td className="end">
                  <Segmented
                    label={`${e.text}: mask or keep`}
                    value={e.decision === 'keep' ? 'keep' : 'mask'}
                    options={[
                      ['mask', 'Mask'],
                      ['keep', 'Keep'],
                    ]}
                    onChange={(d) => onDecide(e.key, d)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {entries && !rows.length && <p className="meta grid-more">{entries.length ? 'No names match.' : 'No names were found.'}</p>}
      </div>
      {rows.length > 300 && <p className="meta">The list shows 300 of {en(rows.length)}. Type to find the others.</p>}
    </dialog>
  );
}
