// What a job replaces, word by word, for a person to review. Run on fixtures/no-names (the default), where no file
// names a person or a company, every entry is a false positive. Run on a real folder, it is the review list: each
// name and company the job would replace, with the place it was found, the ones that are also ordinary words first.
//
//   node probes/review.ts [folder ...] [--no-model] [--threshold 0.3] [--all]
//
// --all lists every entry; without it a real folder lists the entries that are also ordinary words, cities or
// compounds, the place where a wrong decision hides. The default folder also gets a slide deck built here, with
// shape names, a table under "Name" and an author field that are no people.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { HandlerRegistry, LEXICON_FILES, Lexicon, MaskJob, parseLexiconFiles, textFallbackHandler, textFamilyHandlers, type FormatHandler, type JobFile, type LexiconFiles, type NerModel } from '@antasar/mask-core';
import { APP, contentTypes, CORE, CT, NS, rels, XML_DECL, zipParts } from '../packages/core/src/formats/ooxml/testkit.ts';

const ROOT = join(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv.splice(i, 2)[1] : undefined;
};
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv.splice(i, 1), true) : false;
};
const threshold = Number(opt('threshold') ?? '0.3');
const noModel = flag('no-model');
const all = flag('all');
const folders = argv.length ? argv.map((a) => resolve(a)) : [join(ROOT, 'fixtures/no-names')];
const noNames = !argv.length;

const files: JobFile[] = [];
for (const dir of folders) {
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n !== 'README.md' || !noNames) files.push({ path: relative(dir, p), size: statSync(p).size, read: async () => new Uint8Array(readFileSync(p)) });
    }
  };
  walk(dir);
}
if (noNames) {
  const deck = timeline();
  files.push({ path: 'Zeitachse.pptx', size: deck.length, read: async () => deck });
}

const handlers: FormatHandler[] = [];
for (const m of ['docx', 'xlsx', 'pptx', 'eml', 'msg/msg']) handlers.push(...(Object.values(await import(join(ROOT, `packages/core/src/formats/${m}.ts`))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
handlers.push(...(Object.values(await import(join(ROOT, 'packages/pdf/src/index.ts'))) as FormatHandler[]).filter((h) => h && typeof h === 'object' && 'accepts' in h));
const lex = new Lexicon(parseLexiconFiles(Object.fromEntries(LEXICON_FILES.map((f) => [f, readFileSync(join(ROOT, 'packages/core/data', f), 'utf8')])) as LexiconFiles));

let model: NerModel | undefined;
if (!noModel) {
  const { PiiModel } = await import(join(ROOT, 'packages/model/src/index.ts'));
  model = await PiiModel.load({ localModelPath: join(ROOT, 'models') + '/' });
}
const job = new MaskJob(lex, new HandlerRegistry([...handlers, ...textFamilyHandlers, textFallbackHandler]), { seed: 'review', threshold });
for (const f of files) await job.scanFile(f);
await job.classify(model);
job.skipQuestions();

const word = (t: string) => t.split(/[\s-]+/).some((w) => lex.isOrdinary(w) || lex.isCity(w));
const rows: { kind: string; text: string; mentions: number; files: number; word: boolean; sources: string; where: string }[] = [];
for (const [kind, map] of [['first', job.reg.first], ['last', job.reg.last], ['org', job.reg.orgs]] as const) {
  for (const e of map.values()) {
    if (e.decision === 'keep') continue;
    const ctx = e.contexts[0];
    const where = ctx ? `${ctx.path}: …${ctx.text.slice(Math.max(0, ctx.at - 40), ctx.at + 50).replace(/\s+/g, ' ')}…` : '';
    const text = 'name' in e ? e.name : e.text;
    rows.push({ kind, text, mentions: e.mentions, files: e.files.size, word: word(text), sources: [...e.sources].join(','), where });
  }
}
const literals = [...job.reg.literals.values()].filter((l) => l.decision !== 'keep');

rows.sort((a, b) => Number(b.word) - Number(a.word) || b.mentions - a.mentions);
const shown = noNames || all ? rows : rows.filter((r) => r.word);
const mentions = rows.reduce((n, r) => n + r.mentions, 0);
console.log(`${files.length} files, model ${model ? `on (threshold ${threshold})` : 'off'}`);
console.log(`${noNames ? 'false positives' : 'replaced'}: ${rows.length} names and companies (${mentions} mentions), ${rows.filter((r) => r.word).length} of them ordinary words; ${literals.length} fixed values (${[...new Set(literals.map((l) => l.type))].join(', ') || '-'})`);
for (const r of shown) console.log(`  ${String(r.mentions).padStart(4)}  ${r.kind.padEnd(5)} ${r.word ? 'word ' : '     '} ${r.text.padEnd(28)} ${r.sources.padEnd(22)} ${r.where}`);
if (noNames) for (const l of literals) console.log(`        ${l.type.padEnd(11)} ${l.text}`);

/** A timeline slide like the ones that went wrong: shapes named after projects, a Name column of projects. */
function timeline(): Uint8Array {
  const P = `xmlns:p="${NS.p}" xmlns:a="${NS.a}" xmlns:r="${NS.r}"`;
  const PT = 'application/vnd.openxmlformats-officedocument.presentationml';
  let id = 2;
  const shape = (name: string, text: string) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id++}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
  const cell = (t: string) => `<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></a:txBody></a:tc>`;
  const rows = [['Name', 'Status', 'Planende'], ['Sommerprojekt', 'Aktiv', '30.09.2026'], ['Mandatsübernahme', 'Aktiv', '30.06.2026'], ['Falke', 'Test', '31.07.2026']];
  const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id++}" name="Tabelle 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblGrid><a:gridCol w="1"/><a:gridCol w="1"/><a:gridCol w="1"/></a:tblGrid>${rows.map((r) => `<a:tr h="1">${r.map(cell).join('')}</a:tr>`).join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const bars = ['Sommerprojekt', 'Mandatsübernahme', 'Datenstrom', 'Vermietungstool'].flatMap((p) => [shape(`${p} Planzeitraum`, ''), shape(`${p} Endfenster`, ''), shape(`Aktiv: ${p}`, p)]);
  const slide = `${XML_DECL}<p:sld ${P}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shape('Titel 1', 'Portfolio: 12 Programme sind aktiv')}${bars.join('')}${table}</p:spTree></p:cSld></p:sld>`;
  return zipParts({
    '[Content_Types].xml': contentTypes({
      'ppt/presentation.xml': `${PT}.presentation.main+xml`,
      'ppt/slides/slide1.xml': `${PT}.slide+xml`,
      'ppt/slideLayouts/slideLayout1.xml': `${PT}.slideLayout+xml`,
      'ppt/slideMasters/slideMaster1.xml': `${PT}.slideMaster+xml`,
      'docProps/core.xml': CT.core,
      'docProps/app.xml': CT.app,
    }),
    '_rels/.rels': rels([
      { id: 'rId1', type: 'officeDocument', target: 'ppt/presentation.xml' },
      { id: 'rId2', type: 'core-properties', target: 'docProps/core.xml' },
      { id: 'rId3', type: 'extended-properties', target: 'docProps/app.xml' },
    ]),
    'docProps/core.xml': CORE({ 'dc:creator': 'Projektbüro', 'cp:lastModifiedBy': 'Portfolio-Team', 'dc:title': 'Sommerprojekt Zeitachse' }),
    'docProps/app.xml': APP({ Company: 'Projektbüro' }),
    'ppt/presentation.xml': `${XML_DECL}<p:presentation ${P}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([
      { id: 'rId1', type: 'slideMaster', target: 'slideMasters/slideMaster1.xml' },
      { id: 'rId2', type: 'slide', target: 'slides/slide1.xml' },
    ]),
    'ppt/slides/slide1.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels': rels([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }]),
    'ppt/slideLayouts/slideLayout1.xml': `${XML_DECL}<p:sldLayout ${P}><p:cSld name="Titel"><p:spTree/></p:cSld></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([{ id: 'rId1', type: 'slideMaster', target: '../slideMasters/slideMaster1.xml' }]),
    'ppt/slideMasters/slideMaster1.xml': `${XML_DECL}<p:sldMaster ${P}><p:cSld><p:spTree/></p:cSld></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([{ id: 'rId1', type: 'slideLayout', target: '../slideLayouts/slideLayout1.xml' }]),
  });
}
