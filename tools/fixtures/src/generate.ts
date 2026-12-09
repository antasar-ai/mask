// Test corpus generator: a German/English IT programme folder with planted personal data and ground-truth.json.
// Usage: node tools/fixtures/src/generate.ts --seed 1 --out fixtures-out/s1 [--scale N]

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { zipSync } from 'fflate';
import { buildCast, loadPools, scramblePools, translit, type Cast, type Person } from './cast.ts';
import { writeDocx, writePdf, writePng, writePptx, writeXlsx, type DocxBlock, type SheetSpec } from './office.ts';
import { Rng } from './rng.ts';
import {
  accountId,
  actionItem,
  adoMention,
  guid,
  issueDescription,
  issueSummary,
  jiraComment,
  mailBody,
  plainSentence,
  salutation,
  signature,
  statusParagraph,
  statusSentence,
} from './templates.ts';
import { Ctx, finishTruthFile } from './text.ts';
import type { GroundTruth, TruthFile } from './truth.ts';
import type { MailAttachment, MailSpec } from './writers/types.ts';
import { writeEmlFallback } from './eml-fallback.ts';

export interface GenerateOptions {
  seed: number;
  out: string;
  scale?: number;
  /** Remove the output folder first (default true). */
  clean?: boolean;
  quiet?: boolean;
  /** Self-test only: same seed, scrambled names and shifted numbers, i.e. what a perfect masker would write. */
  perfectMask?: boolean;
}

type Lang = 'de' | 'en';

const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

class Corpus {
  readonly root: string;
  readonly cast: Cast;
  readonly rng: Rng;
  readonly files: TruthFile[] = [];
  readonly notes: string[] = [];
  readonly bytes = new Map<string, Uint8Array>();

  constructor(root: string, cast: Cast, rng: Rng) {
    this.root = root;
    this.cast = cast;
    this.rng = rng;
  }

  /** Strings the caller knows are in the file and must survive. */
  keep(c: Ctx, words: string[]): void {
    c.file?.keep.push(...words);
  }

  lang(rng: Rng): Lang {
    return rng.chance(0.3) ? 'en' : 'de';
  }

  ctx(format: string, lang: Lang, rng: Rng, team?: Person[]): Ctx {
    const file: TruthFile = { path: '', format, lang, planted: [], keep: [] };
    return new Ctx(this.cast, rng, lang, file, team);
  }

  put(c: Ctx, path: string, bytes: Uint8Array): void {
    const f = c.file as TruthFile;
    f.path = path;
    if (f.format === 'pdf') {
      // Helvetica/WinAnsi cannot draw every character; record the value as it was drawn.
      for (const p of f.planted) p.value = winAnsi(p.value);
    }
    // Values that ended up in the file name (mail subjects, contract parties) also count as file-name plantings.
    const base = path.split('/').pop() ?? path;
    const inName = f.planted.filter((p) => p.where !== 'filename' && p.value.length > 2 && base.includes(p.value));
    for (const p of inName) {
      if (!f.planted.some((q) => q.where === 'filename' && q.value === p.value)) f.planted.push({ ...p, where: 'filename' });
    }
    this.files.push(finishTruthFile(f));
    this.bytes.set(path, bytes);
    const abs = join(this.root, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  }
}

function winAnsi(s: string): string {
  return s.replace(/[„“]/g, '"').replace(/[‚‘’]/g, "'").replace(/[–—]/g, '-').replace(/→/g, '->').replace(/[^\x20-\x7e -ÿ€\n]/g, '?');
}

const enc = new TextEncoder();

function utf8(s: string, bom = false): Uint8Array {
  const b = enc.encode(s);
  if (!bom) return b;
  const out = new Uint8Array(b.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(b, 3);
  return out;
}

/** windows-1252 when every character fits, otherwise UTF-8. */
function cp1252(s: string): Uint8Array {
  const special: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '–': 0x96, '—': 0x97 };
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    const code = ch.charCodeAt(0);
    const sp = special[ch];
    if (sp !== undefined) out[i] = sp;
    else if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) out[i] = code;
    else return enc.encode(s);
  }
  return out;
}

// ---------- generic document → md / txt / docx ----------

function toMarkdown(blocks: DocxBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'h') out.push(`${b.level === 2 ? '##' : '#'} ${b.text}`, '');
    else if (b.kind === 'p') out.push(b.text.replace(/\n/g, '  \n'), '');
    else if (b.kind === 'table') {
      const [head, ...rows] = b.rows;
      if (!head) continue;
      out.push(`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`);
      for (const r of rows) out.push(`| ${r.join(' | ')} |`);
      out.push('');
    } else out.push(`${b.before}${b.ins}${b.after}`, '');
  }
  return out.join('\n');
}

function toText(blocks: DocxBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'h') out.push(b.text, (b.level === 2 ? '-' : '=').repeat(Math.min(60, b.text.length)), '');
    else if (b.kind === 'p') out.push(b.text, '');
    else if (b.kind === 'table') {
      const widths = (b.rows[0] ?? []).map((_, i) => Math.max(...b.rows.map((r) => (r[i] ?? '').length)));
      for (const r of b.rows) out.push(r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ').trimEnd());
      out.push('');
    } else out.push(`${b.before}${b.ins}${b.after}`, '');
  }
  return out.join('\r\n');
}

function csvField(v: string, sep: string): string {
  return v.includes(sep) || v.includes('"') || v.includes('\n') || v.includes('\r') ? `"${v.replace(/"/g, '""')}"` : v;
}

function csv(rows: string[][], sep: string): string {
  return rows.map((r) => r.map((v) => csvField(v, sep)).join(sep)).join('\r\n') + '\r\n';
}

function count(base: number, scale: number): number {
  return Math.max(1, Math.round(base * scale));
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// ---------- 01 Steering committee ----------

async function steering(k: Corpus, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    const rng = k.rng.fork(`steer${i}`);
    const lang = k.lang(rng);
    const c = k.ctx('docx', lang, rng);
    const de = lang === 'de';
    const attendees = rng.sample(c.team, rng.int(5, 8));
    const [chair, writer, commenter, a1, a2] = rng.sample(c.team, 5) as [Person, Person, Person, Person, Person];
    const code = c.t(c.code(), 'free');
    const blocks: DocxBlock[] = [
      { kind: 'h', text: de ? `Protokoll Lenkungskreis ${i} – ${code}` : `Steering Committee minutes ${i} – ${code}` },
      { kind: 'p', text: c.t(de ? `Datum: ${c.date()}, Ort: ${c.city()}, Leitung: ${c.p('title', chair)}` : `Date: ${c.date()}, location: ${c.city()}, chair: ${c.p('title', chair)}`, 'free') },
      { kind: 'h', level: 2, text: de ? 'Teilnehmer' : 'Attendees' },
      {
        kind: 'table',
        rows: [
          de ? ['Name', 'Rolle', 'Organisation', 'Kürzel'] : ['Name', 'Role', 'Organisation', 'Initials'],
          ...attendees.map((p) => [
            c.t(c.p(rng.chance(0.2) ? 'last-first' : 'full', p), 'structured'),
            rng.pick(de ? ['Auftraggeber', 'Projektleitung', 'Fachbereich', 'IT-Architektur', 'PMO'] : ['Sponsor', 'Project lead', 'Business', 'IT architecture', 'PMO']),
            c.t(c.orgOf(p), 'structured'),
            c.t(c.p('initials', p), 'structured'),
          ]),
        ],
      },
      { kind: 'h', level: 2, text: de ? 'Beschlüsse' : 'Decisions' },
      {
        kind: 'p',
        text: c.t(statusParagraph(c, 3), 'free'),
        comment: {
          author: c.t(c.name(commenter), 'author'),
          initials: c.t(c.p('initials', commenter), 'author'),
          text: c.t(de ? `Bitte mit ${c.p('full', a1)} abstimmen, ${c.p('first', a2)} hat Bedenken.` : `Please check with ${c.p('full', a1)}, ${c.p('first', a2)} has concerns.`, 'comment'),
        },
      },
      { kind: 'p', text: c.t(statusParagraph(c), 'free') },
      {
        kind: 'tracked',
        before: de ? 'Die Verantwortung für das Arbeitspaket Datenmigration liegt bei ' : 'Ownership of the data migration work package lies with ',
        delAuthor: c.t(c.name(writer), 'author'),
        del: c.t(c.p('full', a2), 'hidden-part'),
        insAuthor: c.t(c.name(chair), 'author'),
        ins: c.t(c.p('full', a1), 'free'),
        after: '.',
      },
      { kind: 'h', level: 2, text: de ? 'Aufgaben' : 'Action items' },
      {
        kind: 'table',
        rows: [
          de ? ['Aufgabe', 'Verantwortlich', 'Termin'] : ['Task', 'Owner', 'Due'],
          ...[0, 1, 2, 3].map(() => [
            c.t(plainSentence(c), 'free'),
            c.t(c.p(rng.pick(['full', 'last', 'initials', 'last-first'] as const)), 'structured'),
            c.date(),
          ]),
        ],
      },
      { kind: 'p', text: c.t(de ? `Protokoll: ${c.p('full', writer)}` : `Minutes: ${c.p('full', writer)}`, 'structured') },
    ];
    const bytes = await writeDocx({
      title: de ? `Lenkungskreis ${i}` : `Steering Committee ${i}`,
      creator: c.t(c.name(writer), 'metadata'),
      lastModifiedBy: c.t(c.name(chair), 'metadata'),
      header: c.t(de ? `Vertraulich – ${c.org('short')}` : `Confidential – ${c.org('short')}`, 'hidden-part'),
      footer: c.t(de ? `Erstellt von ${c.p('full', writer)}` : `Prepared by ${c.p('full', writer)}`, 'hidden-part'),
      custom: [{ name: 'Owner', value: c.t(c.name(chair), 'metadata') }],
      blocks,
    });
    const name = de ? `LK${pad(i)}_Protokoll_${c.dateStr().split('.').reverse().join('-')}.docx` : `SteerCo_${pad(i)}_minutes.docx`;
    k.put(c, `01 Steering committee/${name}`, bytes);
  }
}

// ---------- 02 Status reports ----------

function statusBlocks(c: Ctx, week: number): DocxBlock[] {
  const de = c.de;
  const rng = c.rng;
  const author = rng.pick(c.team);
  const contacts = rng.sample(c.team, rng.int(2, 4));
  const blocks: DocxBlock[] = [
    { kind: 'h', text: c.t(de ? `Statusbericht KW ${week} – ${c.code()}` : `Status report week ${week} – ${c.code()}`, 'free') },
    { kind: 'p', text: c.t(de ? `Berichtszeitraum: ${c.date()} – ${c.date()} | Verfasser: ${c.p('full', author)}` : `Period: ${c.date()} – ${c.date()} | Author: ${c.p('full', author)}`, 'structured') },
    { kind: 'h', level: 2, text: de ? 'Zusammenfassung' : 'Summary' },
    { kind: 'p', text: c.t(statusParagraph(c, rng.int(3, 5)), 'free') },
    { kind: 'p', text: c.t(statusParagraph(c), 'free') },
    { kind: 'h', level: 2, text: de ? 'Ampel' : 'RAG status' },
    {
      kind: 'table',
      rows: [
        de ? ['Bereich', 'Status', 'Verantwortlich'] : ['Area', 'Status', 'Owner'],
        ...(de ? ['Budget', 'Termine', 'Qualität', 'Ressourcen'] : ['Budget', 'Schedule', 'Quality', 'Resources']).map((area) => [
          area,
          rng.pick(de ? ['grün', 'gelb', 'rot'] : ['green', 'amber', 'red']),
          c.t(c.p(rng.pick(['initials', 'initials', 'last', 'full'] as const)), 'structured'),
        ]),
      ],
    },
    { kind: 'h', level: 2, text: de ? 'Risiken' : 'Risks' },
    { kind: 'p', text: c.t(`- ${statusSentence(c)}\n- ${statusSentence(c)}\n- ${plainSentence(c)}`, 'free') },
    { kind: 'h', level: 2, text: de ? 'Kontakte' : 'Contacts' },
    {
      kind: 'p',
      text: contacts.map((p) => c.t(`${c.p('full', p)}, ${c.orgOf(p, rng.chance(0.5) ? 'short' : 'full')}, ${c.email(p)}, ${c.phone(p)}`, 'structured')).join('\n'),
    },
  ];
  if (rng.chance(0.4)) blocks.push({ kind: 'p', text: c.t(de ? `Rechnungsanschrift: ${c.org('full')}, ${c.address('line')}, IBAN ${c.iban()}` : `Billing: ${c.org('full')}, ${c.address('line')}, IBAN ${c.iban()}`, 'free') });
  blocks.push({ kind: 'p', text: c.t(signature(c, author, rng.chance(0.5)), 'structured') });
  return blocks;
}

async function statusReports(k: Corpus, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    const rng = k.rng.fork(`status${i}`);
    const lang = k.lang(rng);
    const fmt = i % 3 === 0 ? 'txt' : i % 3 === 1 ? 'md' : 'docx';
    const c = k.ctx(fmt, lang, rng);
    const week = 2 + ((i * 3) % 48);
    const blocks = statusBlocks(c, week);
    let base = lang === 'de' ? `Statusbericht_KW${pad(week)}` : `Status_report_wk${pad(week)}`;
    if (i % 5 === 0) {
      const p = rng.pick(c.team);
      base += '_' + c.t(c.pv(p, translit(p.last), 'translit'), 'filename');
    } else if (i % 7 === 0) {
      base += '_' + c.t(c.code(), 'filename');
    }
    base += `_${pad(i)}`;
    let bytes: Uint8Array;
    if (fmt === 'md') bytes = utf8(toMarkdown(blocks));
    else if (fmt === 'txt') bytes = i % 2 === 0 ? cp1252(toText(blocks)) : utf8(toText(blocks));
    else {
      const p = rng.pick(c.team);
      bytes = await writeDocx({ title: base, creator: c.t(c.name(p), 'metadata'), lastModifiedBy: c.t(c.name(rng.pick(c.team)), 'metadata'), blocks });
    }
    k.put(c, `02 Status reports/${base}.${fmt}`, bytes);
  }
}

// ---------- 03 Jira and Azure DevOps ----------

function jiraDate(rng: Rng): string {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'][rng.int(0, 5)];
  return `${pad(rng.int(1, 28))}/${m}/26 ${rng.int(1, 12)}:${pad(rng.int(0, 59))} ${rng.pick(['AM', 'PM'])}`;
}

async function jira(k: Corpus, nCsv: number, nJson: number, nAdo: number): Promise<void> {
  const variants: { sep: string; bom: boolean; label: string }[] = [
    { sep: ',', bom: false, label: '' },
    { sep: ';', bom: true, label: '_excel-de' },
    { sep: ',', bom: true, label: '_bom' },
  ];
  for (let i = 1; i <= nCsv; i++) {
    const rng = k.rng.fork(`jiracsv${i}`);
    const lang = k.lang(rng);
    const c = k.ctx('csv', lang, rng);
    const v = variants[(i - 1) % variants.length] as (typeof variants)[number];
    const head = ['Issue key', 'Issue Type', 'Summary', 'Status', 'Priority', 'Assignee', 'Reporter', 'Creator', 'Created', 'Updated', 'Description', 'Comment', 'Comment'];
    const rows: string[][] = [head];
    const nIssues = rng.int(8, 16);
    for (let j = 0; j < nIssues; j++) {
      const assignee = rng.pick(c.team);
      const reporter = rng.pick(c.team);
      const comments = [0, 1].map(() =>
        rng.chance(0.75) ? c.t(`${jiraDate(rng)};${accountId(c)};`, 'structured') + c.t(jiraComment(c, assignee), 'free') : '',
      );
      rows.push([
        c.ticket(),
        rng.pick(['Story', 'Bug', 'Task', 'Epic']),
        c.t(issueSummary(c), 'free'),
        rng.pick(['To Do', 'In Progress', 'Done', 'In Review']),
        rng.pick(['High', 'Medium', 'Low']),
        rng.chance(0.1) ? '' : c.t(c.name(assignee), 'structured'),
        c.t(c.name(reporter), 'structured'),
        c.t(c.name(rng.chance(0.5) ? reporter : rng.pick(c.team)), 'structured'),
        jiraDate(rng),
        jiraDate(rng),
        c.t(issueDescription(c).replace(/\. /, '.\n'), 'free'),
        comments[0] as string,
        comments[1] as string,
      ]);
    }
    k.put(c, `03 Jira and Azure DevOps exports/Jira_${c.projectKey}_export_${pad(i)}${v.label}.csv`, utf8(csv(rows, v.sep), v.bom));
  }

  for (let i = 1; i <= nJson; i++) {
    const rng = k.rng.fork(`jirajson${i}`);
    const c = k.ctx('json', k.lang(rng), rng);
    const server = rng.fork('server');
    const user = (p: Person) => {
      const acc = accountId(c);
      // every third user comes from Jira Server: user name and JIRAUSER key instead of an account ID
      if (server.chance(0.33)) {
        const key = c.id('JIRAUSER', String(10000 + server.int(0, 8999)));
        const name = c.username(p);
        return {
          self: c.t(`https://jira.example.com/rest/api/2/user?username=${name}`, 'structured'),
          name: c.t(name, 'structured'),
          key: c.t(key, 'structured'),
          displayName: c.t(c.name(p), 'structured'),
          emailAddress: c.t(c.email(p), 'structured'),
          avatarUrls: { '48x48': c.t(`https://jira.example.com/secure/useravatar?ownerId=${name}&avatarId=10341`, 'structured') },
          active: true,
        };
      }
      return {
        self: c.t(`https://example.atlassian.net/rest/api/2/user?accountId=${acc}`, 'structured'),
        accountId: c.t(acc, 'structured'),
        displayName: c.t(c.name(p), 'structured'),
        emailAddress: c.t(c.email(p), 'structured'),
        avatarUrls: { '48x48': c.t(`https://avatar-management.example/${acc}/48`, 'structured') },
        active: true,
        timeZone: 'Europe/Berlin',
      };
    };
    const issues = [];
    for (let j = 0; j < rng.int(6, 12); j++) {
      const a = rng.pick(c.team);
      const key = c.ticket();
      issues.push({
        id: String(10000 + rng.int(0, 89999)),
        key,
        self: `https://example.atlassian.net/rest/api/2/issue/${key}`,
        fields: {
          summary: c.t(issueSummary(c), 'free'),
          issuetype: { name: rng.pick(['Story', 'Bug', 'Task']) },
          status: { name: rng.pick(['To Do', 'In Progress', 'Done']) },
          assignee: user(a),
          reporter: user(rng.pick(c.team)),
          created: `2026-0${rng.int(1, 6)}-${pad(rng.int(1, 28))}T10:${pad(rng.int(0, 59))}:00.000+0100`,
          description: c.t(issueDescription(c), 'free'),
          labels: [c.t(c.code(), 'structured').toLowerCase()],
          comment: {
            comments: [0, 1].slice(0, rng.int(1, 2)).map(() => ({
              author: user(rng.pick(c.team)),
              body: c.t(jiraComment(c, a), 'free'),
              created: '2026-03-14T09:30:00.000+0100',
            })),
          },
        },
      });
    }
    // labels are lower-cased: record that spelling too
    for (const p of c.file?.planted ?? []) if (p.type === 'custom' && p.where === 'structured') p.value = p.value.toLowerCase();
    k.put(c, `03 Jira and Azure DevOps exports/jira-issues-${pad(i)}.json`, utf8(JSON.stringify({ expand: 'names,schema', startAt: 0, maxResults: 50, total: issues.length, issues }, null, 2)));
  }

  for (let i = 1; i <= nAdo; i++) {
    const rng = k.rng.fork(`ado${i}`);
    const c = k.ctx('csv', k.lang(rng), rng);
    const rows: string[][] = [['ID', 'Work Item Type', 'Title', 'Assigned To', 'State', 'Created By', 'Changed By', 'Area Path', 'Iteration Path', 'Tags', 'Description', 'History']];
    for (let j = 0; j < rng.int(8, 14); j++) {
      const a = rng.pick(c.team);
      const cb = rng.pick(c.team);
      rows.push([
        String(4000 + rng.int(0, 5000)),
        rng.pick(['User Story', 'Bug', 'Task', 'Feature']),
        c.t(issueSummary(c), 'free'),
        c.t(`${c.name(a)} <${c.email(a)}>`, 'structured'),
        rng.pick(['New', 'Active', 'Resolved', 'Closed']),
        c.t(`${c.name(cb)} <${c.email(cb)}>`, 'structured'),
        c.t(c.name(rng.pick(c.team)), 'structured'),
        c.t(`${c.code()}\\Finance`, 'structured'),
        `Sprint ${rng.int(1, 30)}`,
        rng.chance(0.4) ? c.t(`${c.p('last', a)}; Migration`, 'structured') : 'Migration',
        c.t(`<div>${rng.fork(`m${j}`).chance(0.5) ? `${adoMention(c, rng.pick(c.team), rng.fork(`g${j}`))} ` : ''}${issueDescription(c)}</div>`, 'free'),
        c.t(statusSentence(c), 'free'),
      ]);
    }
    k.put(c, `03 Jira and Azure DevOps exports/AzureDevOps_workitems_${pad(i)}${i % 2 === 0 ? '_bom' : ''}.csv`, utf8(csv(rows, ','), i % 2 === 0));
  }

  // Azure DevOps REST export: identity objects and @mentions in HTML fields
  {
    const rng = k.rng.fork('adojson');
    const c = k.ctx('json', k.lang(rng), rng);
    const identity = (p: Person) => {
      const id = guid(c);
      const descriptor = c.id('aad.', '', btoa(c.scramble(rng.hex(24))).replace(/=+$/, ''));
      return {
        displayName: c.t(c.name(p), 'structured'),
        url: c.t(`https://spsprodweu5.vssps.visualstudio.com/A0000/_apis/Identities/${id}`, 'structured'),
        id: c.t(id, 'structured'),
        uniqueName: c.t(c.email(p), 'structured'),
        imageUrl: c.t(`https://dev.azure.com/example/_apis/GraphProfile/MemberAvatars/${descriptor}`, 'structured'),
        descriptor: c.t(descriptor, 'structured'),
      };
    };
    const value = [];
    for (let j = 0; j < 4; j++) {
      const a = rng.pick(c.team);
      value.push({
        id: 4000 + rng.int(0, 5000),
        fields: {
          'System.Title': c.t(issueSummary(c), 'free'),
          'System.State': rng.pick(['New', 'Active', 'Resolved']),
          'System.AssignedTo': identity(a),
          'System.CreatedBy': identity(rng.pick(c.team)),
          'System.Description': c.t(`<div>${adoMention(c, rng.pick(c.team))} ${issueDescription(c)}</div>`, 'free'),
        },
      });
    }
    k.put(c, '03 Jira and Azure DevOps exports/AzureDevOps_workitems_api.json', utf8(JSON.stringify({ count: value.length, value }, null, 2)));
  }
}

// ---------- 04 Mail ----------

interface MailWriters {
  eml: (s: MailSpec) => Uint8Array;
  msg: ((s: MailSpec) => Uint8Array) | null;
}

async function loadMailWriters(notes: string[]): Promise<MailWriters> {
  let eml: (s: MailSpec) => Uint8Array = writeEmlFallback;
  try {
    const emlModule = './writers/eml.ts'; // owned by the mail work stream, may not exist yet
    const mod = (await import(emlModule)) as { writeEml?: (s: MailSpec) => Uint8Array };
    if (typeof mod.writeEml === 'function') eml = mod.writeEml;
    else notes.push('writers/eml.ts has no writeEml; used eml-fallback.ts');
  } catch (e) {
    notes.push(`writers/eml.ts not usable (${(e as Error).message.split('\n')[0]}); used eml-fallback.ts`);
  }
  let msg: ((s: MailSpec) => Uint8Array) | null = null;
  try {
    const mod = (await import('./writers/msg.ts')) as { writeMsg?: (s: MailSpec) => Uint8Array };
    if (typeof mod.writeMsg === 'function') msg = mod.writeMsg;
  } catch (e) {
    notes.push(`writers/msg.ts not importable (${(e as Error).message.split('\n')[0]})`);
  }
  return { eml, msg };
}

function addr(c: Ctx, p: Person, where: 'header'): { name: string; email: string } {
  return { name: c.t(c.name(p), where), email: c.t(c.email(p), where) };
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');
}

function html(text: string): string {
  return `<html><body>${text
    .split('\n\n')
    .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`)
    .join('')}</body></html>`;
}

async function mails(k: Corpus, nThreads: number): Promise<void> {
  const writers = await loadMailWriters(k.notes);
  let msgFailed = false;
  for (let i = 1; i <= nThreads; i++) {
    const rng = k.rng.fork(`mail${i}`);
    const lang = k.lang(rng);
    const c = k.ctx('eml', lang, rng);
    const de = lang === 'de';
    const [from, to, cc1, cc2] = rng.sample(c.team, 4) as [Person, Person, Person, Person];
    const subjBase = c.t(
      rng.pick(
        de
          ? [`Statusbericht KW ${c.week()}`, `Freigabe Testkonzept ${c.code()}`, `Eskalation Schnittstelle ${c.org('short')}`, `Rechnung ${c.org('short')} – Rückfrage`, `Termin Lenkungskreis`]
          : [`Status report week ${c.week()}`, `Sign-off test concept ${c.code()}`, `Escalation: interface ${c.org('short')}`, `Invoice ${c.org('short')} – question`, `Steering Committee date`],
      ),
      'header',
    );
    const reply = rng.chance(0.6);
    const firstBody = `${salutation(c, to)}\n\n${mailBody(c, to)}\n\n${signature(c, from)}`;
    let bodyText: string;
    let subject = subjBase;
    let sender = from;
    let recipient = to;
    if (reply) {
      // to answers from
      sender = to;
      recipient = from;
      const date = c.date();
      const intro = de ? `Am ${date} um 09:14 schrieb ${c.name(from)} <${c.email(from)}>:` : `On ${date} at 09:14, ${c.name(from)} <${c.email(from)}> wrote:`;
      const replyBody = `${salutation(c, from)}\n\n${mailBody(c, from)}\n\n${signature(c, to, rng.chance(0.5))}`;
      bodyText = c.t(`${replyBody}\n\n${intro}\n${quote(firstBody)}`, 'free');
      subject = `${de ? 'AW' : 'RE'}: ${subjBase}`;
    } else bodyText = c.t(firstBody, 'free');
    // Signatures sit inside the body; mark nothing extra, they were recorded as free text above.

    const attachments: MailAttachment[] = [];
    if (i % 3 === 0) {
      const p = rng.pick(c.team);
      const attName = c.t(de ? `Protokoll_${c.pv(p, translit(p.last), 'translit')}.docx` : `Notes_${c.pv(p, translit(p.last), 'translit')}.docx`, 'filename');
      const bytes = await writeDocx({
        title: 'Protokoll',
        creator: c.t(c.name(p), 'metadata'),
        lastModifiedBy: c.t(c.name(p), 'metadata'),
        blocks: [
          { kind: 'h', text: de ? 'Protokoll' : 'Notes' },
          { kind: 'p', text: c.t(`${de ? 'Teilnehmer' : 'Attendees'}: ${c.p('full')}, ${c.p('full')}, ${c.p('full', p)}`, 'structured') },
          { kind: 'p', text: c.t(statusParagraph(c), 'free') },
        ],
      });
      attachments.push({ name: attName, mime: MIME_DOCX, bytes });
    } else if (i % 3 === 1) {
      const bytes = await writeXlsx({
        creator: c.t(c.name(sender), 'metadata'),
        lastModifiedBy: c.t(c.name(sender), 'metadata'),
        sheets: [
          {
            name: de ? 'Aufwände' : 'Effort',
            rows: [
              de ? ['Name', 'Rolle', 'PT', 'Tagessatz'] : ['Name', 'Role', 'Days', 'Rate'],
              ...rng.sample(c.team, 4).map((p) => [c.t(c.name(p), 'structured'), 'Consultant', rng.int(2, 40), rng.pick([950, 1100, 1250, 1400])]),
            ],
          },
        ],
      });
      attachments.push({ name: de ? 'Aufwandsschaetzung.xlsx' : 'Effort_estimate.xlsx', mime: MIME_XLSX, bytes });
    }

    const cc = rng.chance(0.7) ? [addr(c, cc1, 'header'), addr(c, cc2, 'header')] : [];
    const spec: MailSpec = {
      from: addr(c, sender, 'header'),
      to: [addr(c, recipient, 'header')],
      cc,
      subject,
      date: new Date(Date.UTC(2026, 2, 1 + (i % 27), 8 + (i % 9), 15)),
      bodyText,
      messageId: `${rng.hex(12)}@mail.example.com`,
    };
    if (rng.chance(0.5)) spec.bodyHtml = html(bodyText);
    if (reply) spec.inReplyTo = `${rng.hex(12)}@mail.example.com`;
    if (attachments.length) spec.attachments = attachments;

    const slugSubj = subject.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').slice(0, 60);
    const base = `04 Mail/${pad(i)} ${slugSubj}`;
    const truth = c.file as TruthFile;
    const msgTruth: TruthFile = { ...truth, format: 'msg', planted: truth.planted.map((p) => ({ ...p })), keep: truth.keep.slice() };
    k.put(c, `${base}.eml`, writers.eml(spec));
    if (writers.msg && !msgFailed) {
      try {
        const bytes = writers.msg(spec);
        const mc = new Ctx(k.cast, rng, lang, msgTruth, c.team);
        k.put(mc, `${base}.msg`, bytes);
      } catch (e) {
        msgFailed = true;
        k.notes.push(`.msg skipped: writeMsg threw "${(e as Error).message}"`);
      }
    }
  }
}

// ---------- 05 Budget ----------

async function budget(k: Corpus, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    const rng = k.rng.fork(`budget${i}`);
    const lang = k.lang(rng);
    const c = k.ctx('xlsx', lang, rng);
    const de = lang === 'de';
    const owner = rng.pick(c.team);
    const sheetPerson = rng.pick(c.team);
    const overview: (string | number)[][] = [de ? ['Position', 'Kostenstelle', 'Plan (EUR)', 'Ist (EUR)', 'Verantwortlich', 'Bemerkung'] : ['Item', 'Cost centre', 'Plan (EUR)', 'Actual (EUR)', 'Owner', 'Comment']];
    const items = de
      ? ['Externe Beratung', 'Lizenzen', 'Hardware', 'Schulung', 'Datenmigration', 'Testmanagement', 'Reisekosten', 'Hypercare']
      : ['External consulting', 'Licences', 'Hardware', 'Training', 'Data migration', 'Test management', 'Travel', 'Hypercare'];
    for (const it of items) {
      const plan = rng.int(10, 900) * 1000;
      overview.push([
        it,
        `CC-${rng.digits(4)}`,
        plan,
        Math.round(plan * (0.6 + rng.next() * 0.6)),
        c.t(c.p(rng.pick(['full', 'full', 'last-first', 'initials'] as const)), 'structured'),
        rng.chance(0.4) ? c.t(statusSentence(c), 'free') : '',
      ]);
    }
    const notes: Record<string, string> = {};
    for (const ref of ['D3', 'E5', 'F7']) {
      const a = rng.pick(c.team);
      notes[ref] = c.t(`${c.name(a)}:\n${de ? `Bitte mit ${c.p('first')} klären.` : `Please check with ${c.p('first')}.`}`, 'comment');
    }
    const staff: (string | number)[][] = [de ? ['Name', 'Rolle', 'Firma', 'E-Mail', 'Telefon', 'Tagessatz', 'PT'] : ['Name', 'Role', 'Company', 'Email', 'Phone', 'Daily rate', 'Days']];
    for (const p of rng.sample(c.team, rng.int(6, 10))) {
      staff.push([c.t(c.name(p), 'structured'), rng.pick(['Consultant', 'Architect', 'PM', 'Developer']), c.t(c.orgOf(p), 'structured'), c.t(c.email(p), 'structured'), c.t(c.phone(p), 'structured'), rng.pick([950, 1100, 1250]), rng.int(5, 120)]);
    }
    const sheetName = c.t(de ? `Team ${c.p('last', sheetPerson)}` : `${c.p('genitive', sheetPerson)} team`, 'metadata').slice(0, 31);
    const sheets: SheetSpec[] = [
      { name: de ? 'Übersicht' : 'Overview', rows: overview, notes, widths: [24, 12, 14, 14, 24, 50] },
      { name: de ? 'Personal' : 'Staff', rows: staff, widths: [24, 14, 30, 34, 20, 10, 8] },
      {
        name: sheetName,
        rows: [
          [de ? 'Arbeitspaket' : 'Work package', de ? 'Aufwand PT' : 'Effort days', de ? 'Lead' : 'Lead'],
          ...[1, 2, 3].map((j) => [`AP ${j}`, rng.int(5, 60), c.t(c.p('first'), 'structured')]),
        ],
      },
    ];
    if (i % 2 === 1) {
      // a staff list: numbers as Excel numbers (the phone has lost its leading zero), birth dates as text
      const sr = rng.fork('stafflist');
      const list: (string | number)[][] = [de ? ['Name', 'Personalnummer', 'Telefon', 'Geburtsdatum'] : ['Name', 'Employee ID', 'Phone', 'Date of birth']];
      for (const p of sr.sample(c.team, 5)) {
        const nr = c.id('', String(1_000_000 + sr.int(0, 8_999_999)));
        const phone = String(Number(p.phoneDigits));
        const [d, m, y] = [sr.int(1, 28), sr.int(1, 12), sr.int(1960, 2000)];
        const dob = c.id('', de ? `${pad(d)}.${pad(m)}.${y}` : `${y}-${pad(m)}-${pad(d)}`);
        list.push([c.t(c.name(p), 'structured'), Number(c.t(nr, 'structured')), Number(c.t(c.raw('phone', p.id, phone), 'structured')), c.t(dob, 'structured')]);
      }
      sheets.push({ name: de ? 'Mitarbeiterliste' : 'Staff list', rows: list, widths: [24, 16, 16, 14] });
    }
    if (i % 2 === 0) {
      sheets.push({
        name: de ? 'Zahlungen' : 'Payments',
        rows: [
          [de ? 'Empfänger' : 'Payee', 'IBAN', de ? 'Betrag' : 'Amount', de ? 'Anschrift' : 'Address'],
          ...c.cast.orgs.slice(0, 3).map((o) => {
            const iban = c.cast.orgIban.get(o.id) ?? (c.cast.ibans[0] as string);
            const a = c.cast.addresses.find((x) => x.id === c.cast.orgAddress.get(o.id));
            return [c.t(c.org('full', o), 'structured'), c.t(c.iban(false, iban), 'structured'), rng.int(1000, 90000), a ? c.t(c.address('line', a), 'structured') : ''];
          }),
        ],
      });
    }
    const bytes = await writeXlsx({
      creator: c.t(c.name(owner), 'metadata'),
      lastModifiedBy: c.t(c.name(rng.pick(c.team)), 'metadata'),
      title: de ? 'Budgetplanung' : 'Budget plan',
      company: c.t(c.org('full', c.cast.orgs[0]), 'metadata'),
      sheets,
    });
    k.keep(c, ['Hypercare']);
    k.put(c, `05 Budget/${de ? 'Budget' : 'Budget'}_${2026}_${de ? 'Planung' : 'plan'}_${pad(i)}.xlsx`, bytes);
  }
  // a responsibility matrix whose header row holds the people
  const rng = k.rng.fork('raci');
  const lang = k.lang(rng);
  const c = k.ctx('csv', lang, rng);
  const people = rng.sample(c.team, 4);
  const tasks = lang === 'de' ? ['Fachkonzept', 'Datenmigration', 'Abnahme', 'Schulung', 'Hypercare'] : ['Business concept', 'Data migration', 'Acceptance', 'Training', 'Hypercare'];
  const rows = [[lang === 'de' ? 'Aufgabe' : 'Task', ...people.map((p) => c.t(c.name(p), 'structured'))], ...tasks.map((t) => [t, ...people.map(() => rng.pick(['R', 'A', 'C', 'I', '']))])];
  k.keep(c, ['Hypercare']);
  k.put(c, `05 Budget/${lang === 'de' ? 'RACI_Matrix' : 'RACI_matrix'}.csv`, utf8(csv(rows, lang === 'de' ? ';' : ',')));
}

// ---------- 06 Contracts ----------

async function contracts(k: Corpus, nPdf: number, nDocx: number): Promise<void> {
  for (let i = 1; i <= nPdf + nDocx; i++) {
    const isPdf = i <= nPdf;
    const rng = k.rng.fork(`contract${i}`);
    const lang = k.lang(rng);
    const c = k.ctx(isPdf ? 'pdf' : 'docx', lang, rng);
    const de = lang === 'de';
    const client = c.cast.orgs[0] as (typeof c.cast.orgs)[number];
    const vendor = c.cast.orgs[1 + (i % (c.cast.orgs.length - 1))] as (typeof c.cast.orgs)[number];
    const signClient = c.cast.people.find((p) => p.org === client.id && p !== c.cast.people[0]) ?? rng.pick(c.team);
    const signVendor = c.cast.people.find((p) => p.org === vendor.id) ?? rng.pick(c.team);
    const addrOf = (o: typeof client) => c.cast.addresses.find((a) => a.id === c.cast.orgAddress.get(o.id)) ?? c.cast.addresses[0];
    const iban = c.cast.orgIban.get(vendor.id) ?? (c.cast.ibans[0] as string);
    const lines: string[] = [];
    const L = (s: string, where: 'free' | 'structured' = 'free') => lines.push(c.t(s, where));
    if (de) {
      L(`zwischen`);
      L(`${c.org('full', client)}, ${c.address('line', addrOf(client))}, vertreten durch ${c.p('title', signClient)} – nachfolgend „Auftraggeber“ –`, 'structured');
      L(`und`);
      L(`${c.org('full', vendor)}, ${c.address('line', addrOf(vendor))}, vertreten durch ${c.p('full', signVendor)} – nachfolgend „Auftragnehmer“ –`, 'structured');
      L('');
      L(`§ 1 Gegenstand: Beratungsleistungen im Programm ${c.code()} (Datenmigration, Testmanagement, Cutover).`);
      L(`§ 2 Vergütung: ${c.amount()} zzgl. USt. Zahlung innerhalb von 30 Tagen auf das Konto IBAN ${c.iban(true, iban)}.`);
      L(`§ 3 Ansprechpartner des Auftragnehmers ist ${c.p('salutation', signVendor)} (${c.email(signVendor)}, ${c.phone(signVendor)}).`);
      L(`§ 4 ${statusSentence(c)}`);
      L('');
      L(`${c.city()}, den ${c.date()}`);
      L(`${c.p('full', signClient)}                                ${c.p('full', signVendor)}`, 'structured');
    } else {
      L(`between`);
      L(`${c.org('full', client)}, ${c.address('line', addrOf(client))}, represented by ${c.p('title', signClient)} ("Client")`, 'structured');
      L(`and`);
      L(`${c.org('full', vendor)}, ${c.address('line', addrOf(vendor))}, represented by ${c.p('full', signVendor)} ("Contractor")`, 'structured');
      L('');
      L(`1. Scope: consulting services in programme ${c.code()} (data migration, test management, cutover).`);
      L(`2. Fees: ${c.amount()} plus VAT, payable within 30 days to IBAN ${c.iban(true, iban)}.`);
      L(`3. Contractor contact: ${c.p('salutation', signVendor)} (${c.email(signVendor)}, ${c.phone(signVendor)}).`);
      L(`4. ${statusSentence(c)}`);
      L('');
      L(`${c.city()}, ${c.date()}`);
      L(`${c.p('full', signClient)}                                ${c.p('full', signVendor)}`, 'structured');
    }
    const title = de ? `Dienstleistungsvertrag ${i}` : `Services agreement ${i}`;
    const author = rng.pick(c.team);
    if (isPdf) {
      const bytes = await writePdf({ title, author: c.t(c.name(author), 'metadata'), subject: c.t(c.org('full', vendor), 'metadata'), lines });
      k.put(c, `06 Contracts/${de ? 'Vertrag' : 'Contract'}_${pad(i)}_${c.t(c.raw('org', vendor.id, (vendor.distinctive[0] ?? vendor.name).replace(/[^\p{L}\p{N}]+/gu, '_')), 'filename')}.pdf`, bytes);
    } else {
      const bytes = await writeDocx({
        title,
        creator: c.t(c.name(author), 'metadata'),
        lastModifiedBy: c.t(c.name(signVendor), 'metadata'),
        blocks: [{ kind: 'h', text: title }, ...lines.map((t): DocxBlock => ({ kind: 'p', text: t }))],
      });
      k.put(c, `06 Contracts/${de ? 'Vertrag' : 'Contract'}_${pad(i)}_Entwurf.docx`, bytes);
    }
  }
}

// ---------- 07 Slides ----------

async function slides(k: Corpus, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    const rng = k.rng.fork(`slides${i}`);
    const lang = k.lang(rng);
    const c = k.ctx('pptx', lang, rng);
    const de = lang === 'de';
    const presenter = rng.pick(c.team);
    const team = rng.sample(c.team, 5);
    const bytes = await writePptx({
      author: c.t(c.name(presenter), 'metadata'),
      company: c.t(c.orgOf(presenter), 'metadata'),
      title: c.t(de ? `Lenkungskreis ${c.code()}` : `Steering Committee ${c.code()}`, 'metadata'),
      slides: [
        { title: c.t(de ? `Lenkungskreis ${c.code()} – ${c.p('full', presenter)}` : `Steering Committee ${c.code()} – ${c.p('full', presenter)}`, 'free'), bullets: [c.date()] },
        {
          title: c.t(de ? `Status aus Sicht von ${c.p('salutation')}` : `Status from ${c.p('genitive')} view`, 'free'),
          bullets: [0, 1, 2, 3].map(() => c.t(rng.chance(0.75) ? statusSentence(c) : plainSentence(c), 'free')),
          notes: c.t(de ? `Sprechernotiz: ${c.p('first')} nach Budget fragen. ${statusSentence(c)}` : `Speaker notes: ask ${c.p('first')} about budget. ${statusSentence(c)}`, 'hidden-part'),
        },
        {
          title: de ? 'Team' : 'Team',
          table: [
            de ? ['Name', 'Rolle', 'Firma'] : ['Name', 'Role', 'Company'],
            ...team.map((p) => [c.t(c.p(rng.chance(0.2) ? 'last-first' : 'full', p), 'structured'), rng.pick(['PL', 'TPL', 'Architekt', 'PMO']), c.t(c.orgOf(p, 'short'), 'structured')]),
          ],
          notes: c.t(`${c.p('initials')}/${c.p('initials')}`, 'hidden-part'),
        },
        {
          title: de ? 'Risiken und Entscheidungen' : 'Risks and decisions',
          bullets: [c.t(statusSentence(c), 'free'), c.t(plainSentence(c), 'free')],
          table: [
            ['ID', de ? 'Risiko' : 'Risk', 'Owner'],
            [c.ticket(), de ? 'Verzug Schnittstelle' : 'Interface delay', c.t(c.p('initials'), 'structured')],
            [c.ticket(), de ? 'Ressourcen' : 'Resources', c.t(c.p('last'), 'structured')],
          ],
        },
      ],
    });
    k.put(c, `07 Slides/${de ? 'LK' : 'SteerCo'}_${c.dateStr().replace(/\./g, '-')}_${pad(i)}.pptx`, bytes);
  }
}

// ---------- 08 Meeting notes ----------

async function minutes(k: Corpus, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    const rng = k.rng.fork(`minutes${i}`);
    const lang = k.lang(rng);
    const fmt = ['md', 'txt', 'docx'][i % 3] as string;
    const c = k.ctx(fmt, lang, rng);
    const de = lang === 'de';
    const one = i % 4 === 0;
    const people = one ? rng.sample(c.team, 2) : rng.sample(c.team, rng.int(4, 7));
    const [lead, other] = people as [Person, Person];
    const blocks: DocxBlock[] = [
      { kind: 'h', text: c.t(one ? (de ? `1:1 ${c.p('first', lead)} / ${c.p('first', other)}` : `1:1 ${c.p('first', lead)} / ${c.p('first', other)}`) : de ? `Jour fixe ${c.code()}` : `Weekly ${c.code()}`, 'free') },
      { kind: 'p', text: c.t(`${de ? 'Datum' : 'Date'}: ${c.date()}`, 'free') },
      { kind: 'p', text: c.t(`${de ? 'Teilnehmer' : 'Attendees'}: ${people.map((p) => c.p(rng.chance(0.25) ? 'last' : rng.chance(0.15) ? 'initials' : 'full', p)).join(', ')}`, 'structured') },
      { kind: 'p', text: c.t(`${de ? 'Protokoll' : 'Minutes'}: ${c.p('full', lead)}`, 'structured') },
      { kind: 'h', level: 2, text: de ? 'Themen' : 'Topics' },
      { kind: 'p', text: c.t(statusParagraph(c, rng.int(2, 4)), 'free') },
      { kind: 'p', text: c.t(`${c.p('initials', other)}: ${plainSentence(c)}`, 'free') },
      { kind: 'h', level: 2, text: de ? 'Aufgaben' : 'Action items' },
      { kind: 'p', text: c.t(people.slice(0, 4).map((p) => actionItem(c, p)).join('\n'), 'structured') },
    ];
    let name: string;
    if (one && i % 8 === 0) {
      // a surname glued to a word: ProtokollMueller_08
      name = c.t(`${de ? 'Protokoll' : 'Notes'}${c.pv(other, translit(other.last).replace(/\s+/g, ''), 'translit')}_${pad(i)}`, 'filename');
    } else if (one) {
      const sep = rng.pick(['_', ' ', '-']);
      name = c.t(`1on1${sep}${c.pv(other, translit(other.last), 'translit')}${sep}${c.pv(other, translit(other.first), 'translit')}`, 'filename');
    } else name = de ? `Jour_fixe_${c.dateStr().split('.').reverse().join('-')}_${pad(i)}` : `Weekly_${c.dateStr()}_${pad(i)}`;
    let bytes: Uint8Array;
    if (fmt === 'md') bytes = utf8(toMarkdown(blocks));
    else if (fmt === 'txt') bytes = rng.chance(0.4) ? cp1252(toText(blocks)) : utf8(toText(blocks));
    else bytes = await writeDocx({ title: name, creator: c.t(c.name(lead), 'metadata'), lastModifiedBy: c.t(c.name(lead), 'metadata'), blocks });
    k.put(c, `08 Meeting notes/${name}.${fmt}`, bytes);
  }
}

// ---------- 09 Media and archive ----------

function media(k: Corpus): void {
  const pics: [string, [number, number, number]][] = [
    ['Architektur_Uebersicht.png', [40, 90, 160]],
    ['Screenshot_Dashboard.png', [230, 230, 230]],
    ['logo_programm.png', [200, 60, 40]],
  ];
  for (const [name, rgb] of pics) {
    const c = k.ctx('png', 'de', k.rng.fork(name));
    k.put(c, `09 Media/${name}`, writePng(16, 16, rgb));
  }
}

function archive(k: Corpus): void {
  const rng = k.rng.fork('archive');
  const candidates = k.files.filter((f) => /\.(docx|md|txt|xlsx|csv)$/.test(f.path) && !f.path.startsWith('archive'));
  const chosen = rng.sample(candidates, 4);
  const nestedChosen = rng.sample(
    candidates.filter((f) => !chosen.includes(f)),
    2,
  );
  const inner: Record<string, Uint8Array> = {};
  const nested: Record<string, Uint8Array> = {};
  const planted = [];
  const keep: string[] = [];
  for (const f of chosen) {
    inner[`Archiv 2025/Q4/${f.path}`] = k.bytes.get(f.path) as Uint8Array;
    planted.push(...f.planted);
    keep.push(...f.keep);
  }
  for (const f of nestedChosen) {
    nested[`alt/${f.path.split('/').pop()}`] = k.bytes.get(f.path) as Uint8Array;
    planted.push(...f.planted);
    keep.push(...f.keep);
  }
  inner['Archiv 2025/Backup/altdaten.zip'] = zipSync(nested, { level: 6, mtime: new Date('2026-01-15T10:00:00Z') });
  // what macOS leaves in an archive: .DS_Store and AppleDouble files that still carry a name
  const c = k.ctx('zip', 'de', rng);
  const mac = rng.fork('mac');
  const who = mac.pick(c.cast.people);
  const ds = c.t(`Bud1 ${c.pv(who, who.last, 'last')} Ilocblob`, 'hidden-part');
  inner['Archiv 2025/.DS_Store'] = new TextEncoder().encode(ds);
  inner['__MACOSX/Archiv 2025/._Notizen.txt'] = new TextEncoder().encode(c.t(`com.apple.metadata:kMDItemWhereFroms ${c.email(who)}`, 'hidden-part'));
  const bytes = zipSync(inner, { level: 6, mtime: new Date('2026-01-15T10:00:00Z') });
  const f = c.file as TruthFile;
  f.planted.push(...planted.map((p) => ({ ...p })));
  f.keep = keep;
  k.put(c, 'archive.zip', bytes);
}

// ---------- main ----------

export async function generate(opts: GenerateOptions): Promise<GroundTruth> {
  const scale = opts.scale ?? 1;
  const root = resolve(opts.out);
  if (opts.clean !== false) rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const pools = opts.perfectMask ? scramblePools(loadPools()) : loadPools();
  const rng = new Rng(opts.seed);
  const cast = buildCast(pools, rng.fork('cast'), 40, opts.perfectMask === true);
  const k = new Corpus(root, cast, rng);
  if (pools.stubbed.length) k.notes.push(`stub name pools used: ${pools.stubbed.join(', ')}`);

  await steering(k, count(8, scale));
  await statusReports(k, count(34, scale));
  await jira(k, count(5, scale), count(3, scale), count(3, scale));
  await mails(k, count(12, scale));
  await budget(k, count(4, scale));
  await contracts(k, count(6, scale), count(2, scale));
  await slides(k, count(6, scale));
  await minutes(k, count(20, scale));
  media(k);
  archive(k);

  const truth: GroundTruth = {
    version: 1,
    seed: opts.seed,
    scale,
    generatedBy: 'tools/fixtures/src/generate.ts',
    people: cast.people.map(({ phoneParts: _pp, ...p }) => p),
    orgs: cast.orgs,
    addresses: cast.addresses,
    ibans: cast.ibans,
    codenames: cast.codenames,
    files: k.files,
    notes: k.notes,
  };
  writeFileSync(join(root, 'ground-truth.json'), JSON.stringify(truth, null, 2));
  if (!opts.quiet) {
    const byFmt = new Map<string, number>();
    for (const f of k.files) byFmt.set(f.format, (byFmt.get(f.format) ?? 0) + 1);
    const planted = k.files.reduce((n, f) => n + f.planted.length, 0);
    console.log(`Wrote ${k.files.length} files (${[...byFmt].map(([f, n]) => `${f} ${n}`).join(', ')}), ${planted} planted values → ${root}`);
    for (const n of k.notes) console.log(`note: ${n}`);
  }
  return truth;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const seed = Number(arg('seed') ?? '1');
  const out = arg('out') ?? `fixtures-out/s${seed}`;
  const scale = Number(arg('scale') ?? '1');
  await generate({ seed, out, scale, perfectMask: process.argv.includes('--perfect-mask') });
}
