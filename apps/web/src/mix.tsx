// What the chosen files are, before the scan: one bar by type, how many can be masked, and what happens to the rest.
// Told from the file names alone: reading can still turn up a few more (a scanned PDF, a password-protected file).

import { useMemo, useState, type CSSProperties } from 'react';
import { en, extOf, Icon, isMedia, MAX_SIZE, Modal, Paths, plural } from './parts.tsx';
import type { InputFile } from './protocol.ts';

/** Types the app masks, then types it can't. */
export type Kind = 'word' | 'excel' | 'slides' | 'pdf' | 'mail' | 'data' | 'zip' | 'media' | 'legacy' | 'other' | 'large';

/** Each type: its name, and for the types the app masks, its colour slot (the review's palette). */
const KINDS: Record<Kind, { label: string; slot?: number }> = {
  word: { label: 'Word', slot: 0 },
  excel: { label: 'Excel', slot: 5 },
  slides: { label: 'PowerPoint', slot: 1 },
  pdf: { label: 'PDF', slot: 4 },
  mail: { label: 'Mail', slot: 3 },
  data: { label: 'Text & data', slot: 2 },
  zip: { label: 'ZIP', slot: 6 },
  media: { label: 'Images & video' },
  legacy: { label: 'Older Office' },
  other: { label: 'Other' },
  large: { label: 'Over 512 MB' },
};

/** Why a type can't be masked, in the dialog: what the user gets out of it, not how reading works. */
const WHY: Partial<Record<Kind, string>> = {
  media: 'Names in pictures and recordings can’t be found.',
  legacy: 'Save them as .docx, .xlsx or .pptx to mask them.',
  other: 'Not a format the app can read.',
  large: 'Too big to read in the browser. Always left out.',
};

const EXT: Record<string, Kind> = {};
const add = (k: Kind, list: string) => list.split(' ').forEach((e) => (EXT[e] = k));
// macro-enabled Office files (.docm, .xlsm) are left out by the scan, so they count with the older ones
add('word', 'docx dotx rtf');
add('excel', 'xlsx xltx csv tsv tab');
add('slides', 'pptx potx ppsx');
add('pdf', 'pdf');
add('mail', 'msg oft eml mbox emlx mht mhtml');
add('data', 'txt text log md markdown json jsonl ndjson geojson har ipynb xml bpmn bpmn2 dmn cmmn svg xlf xliff resx html htm xhtml ics ical vcf vcard yaml yml ini cfg conf toml properties sql');
add('zip', 'zip');
add('legacy', 'doc dot docm dotm xls xlt xla xlsm xltm xlam ppt pot pps pptm potm ppsm ppam odt ods odp');

export function kindOf(f: InputFile): Kind {
  if (f.file.size > MAX_SIZE) return 'large';
  if (isMedia(f.path)) return 'media';
  return EXT[extOf(f.path)] ?? 'other';
}

export const masks = (k: Kind) => KINDS[k].slot !== undefined;

const ORDER = Object.keys(KINDS) as Kind[];

export type Mix = { kinds: [Kind, number][]; masked: number; rest: InputFile[] };

/** The files the scan gets (not unticked, not left out by a rule), by type: the maskable types by size, then the rest. */
export function mixOf(files: InputFile[], unpicked: Set<string>, ruled: Set<string>): Mix {
  const by = new Map<Kind, number>();
  const rest: InputFile[] = [];
  let masked = 0;
  for (const f of files) {
    if (ruled.has(f.path) || unpicked.has(f.path)) continue;
    const k = kindOf(f);
    by.set(k, (by.get(k) ?? 0) + 1);
    if (masks(k)) masked++;
    else rest.push(f);
  }
  const kinds = [...by].sort(([a, x], [b, y]) => Number(masks(b)) - Number(masks(a)) || y - x || ORDER.indexOf(a) - ORDER.indexOf(b));
  return { kinds, masked, rest };
}

/** What including the files that can't be masked means for the copy: said once the box is ticked. */
export const REST_WHY = 'They may still hold personal data. Check them before sharing.';

/** Include the files that can't be masked in the copy, as they are. Off by default: the copy holds only masked files. */
export function RestCheck({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span>Include files we can’t mask</span>
    </label>
  );
}

/** The box under the file count: the bar, its legend, and the choice for the rest. */
export function MixBox({ mix, copyRest, setCopyRest }: { mix: Mix; copyRest: boolean; setCopyRest: (on: boolean) => void }) {
  const [which, setWhich] = useState(false);
  const total = mix.masked + mix.rest.length;
  // a single file the app masks needs no split
  if (!total || (total === 1 && mix.masked === 1)) return null;
  const n = mix.rest.length;
  const label = mix.kinds.map(([k, c]) => `${KINDS[k].label} ${en(c)}`).join(', ');
  return (
    <div className="mix">
      {/* one file is its own legend: no bar to split */}
      {total > 1 && (
        <>
          <div className="mix-bar" role="img" aria-label={label}>
            {mix.kinds.map(([k, c]) => (
              <i key={k} className={masks(k) ? '' : 'rest'} data-slot={KINDS[k].slot} style={{ '--n': c } as CSSProperties} title={`${KINDS[k].label}: ${en(c)}`} />
            ))}
          </div>
          <ul className="mix-legend" aria-hidden="true">
            {mix.kinds.map(([k, c]) => (
              <li key={k} className={masks(k) ? '' : 'rest'}>
                <i className="swatch" data-slot={KINDS[k].slot} />
                {KINDS[k].label}
                <span className="num">{en(c)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="mix-rows">
        <div className="mix-row">
          <span className={`mix-mark ${mix.masked ? 'ok' : ''}`}>
            <Icon name={mix.masked ? 'check' : 'x'} size={14} />
          </span>
          <span>
            <strong className="num">{en(mix.masked)}</strong> {mix.masked === 1 ? 'file' : 'files'} to mask
          </span>
        </div>
        {n > 0 && (
          <div className="mix-row">
            <span className="mix-mark">
              <Icon name="ban" size={14} />
            </span>
            <div className="grow">
              <span>
                <strong className="num">{en(n)}</strong> can’t be masked{' '}
                <button type="button" className="link sm quiet" onClick={() => setWhich(true)}>
                  Which {n === 1 ? 'one' : 'ones'}?
                </button>
              </span>
              <RestCheck on={copyRest} onChange={setCopyRest} />
              {copyRest && <span className="meta block mix-warn">{REST_WHY}</span>}
            </div>
          </div>
        )}
      </div>
      {which && <RestDetails rest={mix.rest} copyRest={copyRest} setCopyRest={setCopyRest} onClose={() => setWhich(false)} />}
    </div>
  );
}

/** The files that can't be masked, by type with why, and the same choice once more. */
function RestDetails({ rest, copyRest, setCopyRest, onClose }: { rest: InputFile[]; copyRest: boolean; setCopyRest: (on: boolean) => void; onClose: () => void }) {
  const groups = useMemo(() => {
    const by = new Map<Kind, InputFile[]>();
    for (const f of rest) {
      const k = kindOf(f);
      by.get(k)?.push(f) ?? by.set(k, [f]);
    }
    return [...by].sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b));
  }, [rest]);
  return (
    <Modal title={`${plural(rest.length, 'file', 'files')} can’t be masked`} onClose={onClose}>
      <div className="rest-groups">
        {groups.map(([k, fs]) => {
          const exts = [...new Set(fs.map((f) => extOf(f.path)).filter(Boolean))].slice(0, 6);
          return (
            <details key={k} className="fold">
              <summary>
                <i className="swatch rest" />
                <span className="grow">
                  <strong>{KINDS[k].label}</strong>
                  {exts.length > 0 && k !== 'large' && <span className="meta"> · {exts.map((e) => `.${e}`).join(' ')}</span>}
                  <span className="meta block">{WHY[k]}</span>
                </span>
                <span className="meta num">{en(fs.length)}</span>
                <Icon name="chevron" size={14} className="caret" />
              </summary>
              <Paths list={fs.map((f) => f.path)} />
            </details>
          );
        })}
      </div>
      <div className="rest-choice">
        <RestCheck on={copyRest} onChange={setCopyRest} />
        {copyRest && <p className="meta mix-warn">{REST_WHY}</p>}
        <p className="meta">Reading can turn up a few more, such as scanned PDFs or password-protected files. They follow the same choice.</p>
      </div>
    </Modal>
  );
}
