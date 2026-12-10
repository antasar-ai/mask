// Previews: one file before and after, drawn the way its own program would show it.
//
// Limits, so every file type behaves the same way each time:
// - text, Word, Markdown, PDF text, mails and JSON: the text as a page, the replacements marked
// - CSV, Excel and the tables inside documents: a small table, the first 50 rows
// - PowerPoint: one card per slide, its notes folded
// - anything else: no preview, one line on what happened to the file

import { useState, type ReactNode } from 'react';
import type { PreviewSegment } from '@antasar/mask-core';
import { applied, en, extOf, fileKind, Icon, Marked, plural, REASON, type IconName } from './parts.tsx';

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
            <span>{plural(hidden.length, 'more change', 'more changes')} in document properties, comments and links</span>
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
export const NoPreview = ({ reason }: { reason?: string }) => <Empty icon="ban" line={`No preview for this file. ${REASON[reason ?? 'error']?.[1] ?? 'It is left out.'}`} />;

type Block = { type: 'p' | 'h' | 'li'; s: Seg; level?: number } | { type: 'table'; cells: Seg[] };

/** Where a cell's table is: the record or location without its row (and cell) part. */
const tableOf = (s: Seg) => (s.record ?? s.loc ?? '').replace(/(!r\d+(c\d+)?|\/r\d+|^row\d+|!?[A-Z]{1,3}\d+)$/, '');

/** The segment without its first n characters (a Markdown # or a list dash), edits moved along. */
const cut = (s: Seg, n: number): Seg => ({ ...s, text: s.text.slice(n), edits: s.edits.map((e) => ({ ...e, start: e.start - n, end: e.end - n })).filter((e) => e.start >= 0) });

function blocks(segs: Seg[], markdown = false): Block[] {
  const out: Block[] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    const bullet = /^\s*[-*•–]\s+/.exec(s.text);
    if (isCell(s)) {
      if (last?.type === 'table' && tableOf(last.cells[0]!) === tableOf(s)) last.cells.push(s);
      else out.push({ type: 'table', cells: [s] });
    } else if (s.kind === 'subject') out.push({ type: 'h', s, level: 1 });
    else if (markdown && /^#{1,6}\s/.test(s.text)) out.push({ type: 'h', s: cut(s, /^#+\s+/.exec(s.text)![0].length), level: s.text.startsWith('##') ? 2 : 1 });
    else if (bullet && !s.text.includes('\n')) out.push({ type: 'li', s: cut(s, bullet[0].length) });
    else out.push({ type: 'p', s });
  }
  return out;
}

function Flow({ segs, mode, markdown }: { segs: Seg[]; mode: Mode; markdown?: boolean }) {
  const out: ReactNode[] = [];
  let list: ReactNode[] = [];
  const m = (s: Seg) => <Marked text={s.text} edits={s.edits} mode={mode} />;
  // list items in a row make one list
  const close = () => list.length && (out.push(<ul key={`u${out.length}`}>{list}</ul>), (list = []));
  blocks(segs, markdown).forEach((b, i) => {
    if (b.type === 'li') return void list.push(<li key={i}>{m(b.s)}</li>);
    close();
    if (b.type === 'table') out.push(<MiniTable key={i} cells={b.cells} mode={mode} />);
    else if (b.type === 'h') out.push(<h3 key={i} className={b.level === 1 ? 'doc-h1' : 'doc-h2'}>{m(b.s)}</h3>);
    else out.push(<p key={i}>{m(b.s)}</p>);
  });
  close();
  return <>{out}</>;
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
      <article className="paper">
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

const NUMBER = /^\s*[-+]?[\d.,' ]*\d[\d.,' ]*\s*(%|€|EUR|\$)?\s*$/;

/** A table without editing: the header row stays in view, columns fit their content up to a width, full text on hover. */
function MiniTable({ cells, mode, numbers }: { cells: Seg[]; mode: Mode; numbers?: boolean }) {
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
      <Tag key={k} className={s && !th && NUMBER.test(s.text) ? 'num' : undefined} tabIndex={s && !th ? 0 : undefined} title={s && (mode === 'before' ? s.text : applied(s.text, s.edits))}>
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
              <details className="fold">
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
