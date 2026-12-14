// How it works: what happens to a whole project, one small drawing and one line each, for people deciding whether to use it.
// The drawings follow the Antasar pictograms: flat greys, white cards with square corners, skeleton bars for text,
// one readable line, a shadow only where one card lies on another, red once, on what needs a person.

import type { ReactNode } from 'react';
import type { Ui } from './App.tsx';
import { Icon } from './parts.tsx';
import { BackLink } from './start.tsx';

// ---- drawing parts, on a 240 x 160 canvas ----------------------------------------------------------------------

type Box = { x: number; y: number; w: number; h: number };
const Card = ({ x, y, w, h, lift }: Box & { lift?: boolean }) => <rect className={`cd ${lift ? 'lift' : ''}`} x={x} y={y} width={w} height={h} />;
/** A line of text nobody needs to read. */
const Bar = ({ x, y, w, h = 6, grey }: { x: number; y: number; w: number; h?: number; grey?: boolean }) => <rect className={grey ? 'gr' : 'sk'} x={x} y={y} width={w} height={h} />;
const Bars = ({ x, y, ws, gap = 14 }: { x: number; y: number; ws: number[]; gap?: number }) => (
  <>
    {ws.map((w, i) => (
      <Bar key={i} x={x} y={y + i * gap} w={w} />
    ))}
  </>
);
const Text = ({ x, y, size = 14, weight = 500, anchor, children }: { x: number; y: number; size?: number; weight?: number; anchor?: 'end' | 'middle'; children: ReactNode }) => (
  <text x={x} y={y} fontSize={size} fontWeight={weight} textAnchor={anchor}>
    {children}
  </text>
);
/** A person: the only round shape. */
const Avatar = ({ cx, cy, initials }: { cx: number; cy: number; initials: string }) => (
  <>
    <circle className="av" cx={cx} cy={cy} r={9} />
    <text className="on" x={cx} y={cy + 3} fontSize={8} fontWeight={500} textAnchor="middle">
      {initials}
    </text>
  </>
);
/** Antasar itself: the dark square with two eyes. */
const Anchor = ({ x, y, s = 22 }: { x: number; y: number; s?: number }) => (
  <>
    <rect className="ink" x={x} y={y} width={s} height={s} />
    <rect className="blank" x={x + s * 0.28} y={y + s * 0.42} width={s * 0.14} height={s * 0.14} />
    <rect className="blank" x={x + s * 0.58} y={y + s * 0.42} width={s * 0.14} height={s * 0.14} />
  </>
);
const Envelope = ({ x, y }: { x: number; y: number }) => <path className="line" d={`M${x} ${y}h16v12H${x}zM${x} ${y}l8 6 8-6`} />;

const Drawing = ({ children }: { children: ReactNode }) => (
  <svg className="ill" viewBox="0 0 240 160" aria-hidden="true">
    <rect className="cv" width={240} height={160} />
    {children}
  </svg>
);

// ---- one drawing per row ---------------------------------------------------------------------------------------

const COPY = (
  <Drawing>
    <Card x={14} y={14} w={128} h={100} />
    <Bar x={26} y={26} w={60} h={7} grey />
    {[70, 56, 64, 48].map((w, i) => (
      <g key={i}>
        <Bar x={26} y={46 + i * 16} w={8} h={8} />
        <Bar x={40} y={47 + i * 16} w={w} />
      </g>
    ))}
    <Card x={92} y={44} w={134} h={102} lift />
    <Text x={106} y={68}>Masked copy</Text>
    {[80, 62, 72].map((w, i) => (
      <g key={i}>
        <Bar x={106} y={84 + i * 17} w={9} h={9} grey />
        <Bar x={121} y={85.5 + i * 17} w={w} />
      </g>
    ))}
  </Drawing>
);

const NESTED = (
  <Drawing>
    <Card x={14} y={14} w={140} h={100} />
    <Envelope x={26} y={27} />
    <Bar x={50} y={30} w={70} grey />
    <Bars x={26} y={54} ws={[110, 90, 60]} />
    <Card x={96} y={58} w={130} h={88} lift />
    <Text x={110} y={80}>Budget.xlsx</Text>
    {[0, 1, 2].map((r) =>
      [0, 1, 2].map((c) => <rect key={`${r}${c}`} className={r ? 'sk' : 'gr'} x={110 + c * 36} y={92 + r * 14} width={32} height={10} />),
    )}
  </Drawing>
);

const HIDDEN = (
  <Drawing>
    <Card x={14} y={14} w={150} h={132} />
    <Bars x={28} y={30} ws={[120, 100, 112, 70]} />
    <Bar x={28} y={86} w={50} h={10} grey />
    <Bars x={28} y={108} ws={[110, 90]} />
    <Card x={100} y={66} w={126} h={64} lift />
    <Avatar cx={118} cy={85} initials="JB" />
    <Text x={134} y={89} size={12.5}>
      Jonas Becker
    </Text>
    <Bars x={112} y={104} ws={[96, 60]} gap={12} />
  </Drawing>
);

const RELATIONS = (
  <Drawing>
    <Card x={14} y={16} w={128} h={72} />
    <Avatar cx={32} cy={36} initials="JB" />
    <Text x={48} y={40} size={12.5}>
      Jonas Becker
    </Text>
    <Bars x={26} y={56} ws={[100, 70]} />
    <Card x={98} y={72} w={128} h={72} lift />
    <rect className="box" x={110} y={86} width={10} height={10} />
    <Bar x={126} y={88} w={70} />
    <Avatar cx={118} cy={120} initials="JB" />
    <Text x={134} y={124} size={12.5}>
      Jonas Becker
    </Text>
  </Drawing>
);

const SHAPE = (
  <Drawing>
    <Card x={14} y={30} w={212} h={100} />
    <Text x={30} y={67} size={16}>
      Frau Dr.
    </Text>
    <Bar x={104} y={56} w={92} h={13} grey />
    <Bar x={30} y={90} w={82} h={13} grey />
    <Text x={120} y={101} size={16}>
      GmbH
    </Text>
  </Drawing>
);

const CALENDAR = (
  <Drawing>
    <Card x={14} y={14} w={212} h={132} />
    <Text x={30} y={40}>Go-live 15 March</Text>
    {[
      [80, 54],
      [112, 62],
      [150, 40],
    ].map(([x, w], i) => (
      <g key={i}>
        <Bar x={30} y={62 + i * 20} w={36} />
        <Bar x={x!} y={59 + i * 20} w={w!} h={12} grey />
      </g>
    ))}
    <rect className="ink" x={196} y={118} width={12} height={12} />
    <rect className="ink" x={201} y={56} width={2} height={60} />
  </Drawing>
);

const LABEL = (
  <Drawing>
    <Card x={14} y={24} w={212} h={112} />
    <Bar x={30} y={44} w={40} />
    <rect className="well" x={92} y={36} width={72} height={22} />
    <Text x={100} y={51.5} size={13}>
      [[phone]]
    </Text>
    <Bar x={30} y={78} w={34} />
    <rect className="well" x={92} y={70} width={62} height={22} />
    <Text x={100} y={85.5} size={13}>
      [[iban]]
    </Text>
    <Bar x={30} y={112} w={44} />
    <Bar x={92} y={112} w={100} />
  </Drawing>
);

const PICTURE = (
  <Drawing>
    <Card x={14} y={14} w={150} h={132} />
    <Bars x={28} y={28} ws={[110, 80]} />
    <rect className="gr" x={28} y={56} width={122} height={64} />
    <circle className="ghost" cx={89} cy={79} r={9} />
    <path className="ghost" d="M70 120c0-14 8-21 19-21s19 7 19 21z" />
    <Bar x={28} y={130} w={90} />
    <Card x={108} y={96} w={118} h={36} lift />
    <svg x={119} y={106} width={16} height={16} viewBox="0 0 24 24" className="line-icon">
      <path d="M10.73 5.08a10.74 10.74 0 0 1 11.2 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49M14.08 14.16a3 3 0 0 1-4.24-4.24M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14M2 2l20 20" />
    </svg>
    <Text x={141} y={118.5} size={12.5}>
      Not checked
    </Text>
  </Drawing>
);

const LEFT_OUT = (
  <Drawing>
    <Card x={14} y={14} w={212} h={132} />
    <Text x={30} y={40}>3 files left out</Text>
    {[70, 56, 64].map((w, i) => (
      <g key={i}>
        <rect className="rule" x={30} y={54 + i * 28} width={180} height={1} />
        <Bar x={30} y={63 + i * 28} w={12} h={14} grey />
        <Bar x={50} y={67 + i * 28} w={w} />
        <rect className="well" x={150} y={63 + i * 28} width={60} height={14} />
      </g>
    ))}
  </Drawing>
);

const CONTEXT = (
  <Drawing>
    <Card x={14} y={30} w={212} h={100} />
    <Bar x={30} y={50} w={150} />
    <Text x={30} y={86} size={16} weight={400}>
      Signed by our <tspan className="red">CFO</tspan>
    </Text>
    <Bar x={30} y={104} w={110} />
  </Drawing>
);

const QUESTION = (
  <Drawing>
    <Card x={14} y={20} w={212} h={120} />
    <Anchor x={28} y={34} />
    <Text x={60} y={50} size={14.5}>
      Is “<tspan className="red">Mark</tspan>” a name?
    </Text>
    <rect className="ink" x={60} y={70} width={62} height={26} />
    <text className="on" x={91} y={87} fontSize={12} fontWeight={500} textAnchor="middle">
      Mask
    </text>
    <rect className="box" x={130} y={71} width={60} height={24} />
    <Text x={160} y={87} size={12} anchor="middle">
      Keep
    </Text>
    <Bar x={60} y={114} w={120} />
  </Drawing>
);

const COMPARE = (
  <Drawing>
    {(['Before', 'After'] as const).map((tag, i) => (
      <g key={tag}>
        <Card x={14 + i * 112} y={18} w={100} h={124} />
        <text className="tag" x={26 + i * 112} y={36} fontSize={10}>
          {tag}
        </text>
        <Bars x={26 + i * 112} y={48} ws={[74, 60, 70]} />
        <Text x={26 + i * 112} y={106} size={12.5} weight={400}>
          Thanks, {i ? <tspan className="red">Max</tspan> : 'Max'}
        </Text>
        <Bar x={26 + i * 112} y={120} w={50} />
      </g>
    ))}
  </Drawing>
);

const KEY = (
  <Drawing>
    <Card x={14} y={24} w={212} h={112} />
    <path className="ink" d="M30 40h18l6 6v26H30z" />
    <Text x={66} y={54} size={14.5}>
      Recovery key
    </Text>
    <Bar x={66} y={64} w={64} />
    <rect className="box" x={30} y={92} width={180} height={28} />
    {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
      <rect key={i} className="ink" x={42 + i * 11} y={103.5} width={5} height={5} />
    ))}
  </Drawing>
);

const LINKS = (
  <Drawing>
    <Card x={14} y={20} w={96} h={120} />
    <Avatar cx={32} cy={42} initials="JB" />
    <Text x={46} y={46} size={11.5}>
      Jonas B.
    </Text>
    <Bars x={24} y={66} ws={[72, 54, 64]} />
    <Card x={130} y={20} w={96} h={120} />
    <Bars x={140} y={38} ws={[68, 52]} />
    <Text x={140} y={84} size={13} weight={500}>
      <tspan className="red">“J.B.”</tspan>
    </Text>
    <Bars x={140} y={98} ws={[64, 46]} />
    <path className="line" strokeDasharray="3 3" d="M110 80h20" />
  </Drawing>
);

const EDGE = (
  <Drawing>
    <Card x={14} y={24} w={212} h={112} />
    {[0, 1, 2].map((r) =>
      [0, 1, 2].map((c) => {
        const miss = r === 2 && c === 1;
        const x = 28 + c * 64;
        const y = 40 + r * 30;
        return miss ? (
          <g key={`${r}${c}`}>
            <rect className="well" x={x} y={y} width={56} height={20} />
            <Text x={x + 28} y={y + 14} size={11.5} anchor="middle">
              <tspan className="red">M. M.</tspan>
            </Text>
          </g>
        ) : (
          <rect key={`${r}${c}`} className={r === 0 ? 'gr' : 'sk'} x={x} y={y} width={56} height={20} />
        );
      }),
    )}
  </Drawing>
);

const DRIFT = (
  <Drawing>
    <Card x={14} y={16} w={152} h={74} />
    <rect className="well" x={26} y={32} width={118} height={22} />
    <Text x={34} y={47} size={12.5}>
      [[Jonas Becker]]
    </Text>
    <Bar x={26} y={66} w={90} />
    <Card x={92} y={70} w={134} h={74} lift />
    <Bars x={106} y={86} ws={[92]} />
    <Text x={106} y={114} size={13.5} weight={400}>
      Ask <tspan className="red">Jonas</tspan> next
    </Text>
    <Bar x={106} y={126} w={64} />
  </Drawing>
);

const LAYOUT = (
  <Drawing>
    <Card x={14} y={14} w={212} h={132} />
    <text className="tag" x={28} y={34} fontSize={10}>
      PDF
    </text>
    <Bars x={28} y={44} ws={[156, 124]} />
    <rect className="well" x={28} y={74} width={114} height={20} />
    <Text x={36} y={88} size={11.5}>
      [[Jonas Becker]]
    </Text>
    <Bar x={150} y={81} w={48} />
    <rect className="rule" x={28} y={108} width={184} height={1} />
    <Text x={28} y={128} size={12} weight={400}>
      <tspan className="red">×</tspan> Signature removed
    </Text>
  </Drawing>
);

type Row = [string, ReactNode, string];
type Section = { title: string; rows: Row[] };

/** What happens to your files, grouped so a reader can quickly see what changes, what isn't masked, what to check, and the trade-offs. */
const SECTIONS: Section[] = [
  {
    title: 'What gets masked',
    rows: [
      ['copy', COPY, 'Your original files stay untouched. You get a masked copy with the same folders and file formats.'],
      ['relations', RELATIONS, 'Each person gets the same replacement in every file, so you can still follow who wrote to whom.'],
      ['shape', SHAPE, 'Replacements keep titles, gender and company types: Frau Dr. stays Frau Dr., GmbH stays GmbH.'],
      ['labels', LABEL, 'Phone numbers, IBANs, IDs and passwords become labels like [[phone]] or [[iban]]. They are not saved in the recovery key and cannot be restored.'],
      ['hidden', HIDDEN, 'Hidden places are checked too: comments, tracked changes, speaker notes, document authors and file names.'],
      ['nested', NESTED, 'Email attachments and files inside ZIPs are masked like any other file. Unreadable attachments are removed.'],
    ],
  },
  {
    title: 'What isn’t masked',
    rows: [
      ['dates', CALENDAR, 'Dates stay as written, and amounts do too unless you choose to round them. Timelines and budgets still match.'],
      ['context', CONTEXT, 'Roles and context stay. “Our CFO” still identifies one person, so masked files are not anonymous.'],
      ['pictures', PICTURE, 'Pictures inside documents are not checked. Screenshots or scans inside a file stay visible unless you leave those files out.'],
      ['left-out', LEFT_OUT, 'Image files, scanned PDFs, videos and password-protected files are left out of the copy. Each one is listed with the reason.'],
    ],
  },
  {
    title: 'Before you share',
    rows: [
      ['compare', COMPARE, 'Check a few files side by side before saving. If a name was missed, add it once to replace it in every file.'],
      ['questions', QUESTION, 'A word like “Mark” is masked only where the AI model reads it as a name. Every replacement is listed before you save, and you can keep any of them.'],
      ['key', KEY, 'The recovery key puts real names back later, for example in an AI’s answer. Protect it with a password and keep it separate from the masked copy.'],
    ],
  },
  {
    title: 'Trade-offs',
    rows: [
      ['links', LINKS, 'An AI reading the copy cannot use what it knows about real companies or people. Typos or nicknames may also get a different replacement, which makes links harder to follow.'],
      ['edge', EDGE, 'Automatic masking is never 100%. Short abbreviations, unusual spellings or text split across table cells and line breaks can still be missed.'],
      ['drift', DRIFT, 'Replacements use [[ ]] brackets by default so an AI keeps them as written. If it shortens a name or removes the brackets, you have to change it yourself.'],
      ['layout', LAYOUT, 'Masked PDFs can look slightly different because replaced text is drawn in a plain font, and digital signatures are removed.'],
    ],
  },
];

export function How({ ui }: { ui: Ui }) {
  return (
    <div className="page">
      <BackLink ui={ui} />
      <h1 tabIndex={-1}>What happens to your files</h1>
      <p className="lead">Names, contacts, IBANs, IDs and passwords are masked by default. Companies, addresses and rounded amounts are optional.</p>
      {SECTIONS.map(({ title, rows }) => (
        <section className="sect" key={title}>
          <h2>{title}</h2>
          <ul className="how">
            {rows.map(([key, drawing, text]) => (
              <li key={key}>
                {drawing}
                <p>{text}</p>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <div className="row how-end">
        <button className="btn pri" onClick={() => ui.dispatch({ type: 'back' })}>
          Mask files
          <Icon name="arrow" size={16} />
        </button>
      </div>
    </div>
  );
}
