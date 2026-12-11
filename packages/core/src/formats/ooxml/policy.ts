// Part policies for Word, Excel and PowerPoint packages. Every part of a package must match a rule;
// a part without one fails the file (UnsupportedPartError), so nothing is copied unless it is known
// to be inert. Patterns are globs over the part name: `*` matches within one folder, `**` across
// folders, `#` one or more digits. Matching ignores case, as OPC part names do.

import type { PartPolicy } from '../../types.ts';

/** Which processor rewrites a part. Shared processors live in ooxml/parts.ts, format ones next to the handler. */
export type PartKind =
  | 'rels'
  | 'core'
  | 'app'
  | 'chart'
  | 'drawingml'
  | 'vml'
  | 'generic'
  | 'theme'
  | 'wml'
  | 'wml-settings'
  | 'workbook'
  | 'styles'
  | 'sst'
  | 'sheet'
  | 'comments'
  | 'threaded-comments'
  | 'persons'
  | 'table'
  | 'query-table'
  | 'pivot-table'
  | 'pivot-cache-definition'
  | 'pivot-cache-records'
  | 'external-link'
  | 'connections'
  | 'slicer'
  | 'ctrl-prop'
  | 'pml';

export interface PartRule {
  pattern: string;
  policy: PartPolicy;
  /** Processor for 'rewrite' parts. */
  as?: PartKind;
  /** A 'recurse' part no handler can read (or that its handler refuses) is removed with its references, and the file says so. */
  removable?: boolean;
  note?: string;
}

/** Parts that make a file macro-enabled. Their presence skips the file (SkipFileError 'macros'). */
export const MACRO_PARTS: readonly string[] = [
  '**/vbaProject.bin',
  '**/vbaProjectSignature*.bin',
  '**/vbaData.xml',
  'word/attachedToolbars.bin',
  'xl/macrosheets/**',
  'xl/intlMacrosheets/**',
];

/** Relationship types removed wherever they appear (by the last segment of the type URI). */
export const DROPPED_RELATIONSHIP_TYPES: readonly string[] = ['attachedTemplate'];

/** Parts every Office package can have. Format tables come first, so they can override these. */
export const COMMON_POLICY: readonly PartRule[] = [
  { pattern: '[Content_Types].xml', policy: 'copy', note: 'edited structurally when parts are dropped' },
  { pattern: 'docProps/custom.xml', policy: 'drop', note: 'custom properties, sensitivity labels' },
  { pattern: 'docProps/thumbnail.*', policy: 'drop' },
  { pattern: 'docMetadata/LabelInfo.xml', policy: 'drop', note: 'sensitivity label with tenant ID' },
  { pattern: 'customXml/**', policy: 'drop', note: 'SharePoint columns, sensitivity labels, Power Query' },
  { pattern: '**/printerSettings/**', policy: 'drop', note: 'printer names' },
  { pattern: '[trash]/**', policy: 'drop', note: 'deleted parts kept by some writers' },
  { pattern: 'package/services/metadata/core-properties/*.psmdcp', policy: 'rewrite', as: 'core', note: 'core properties written by System.IO.Packaging' },
  { pattern: '_rels/.rels', policy: 'rewrite', as: 'rels' },
  { pattern: '**/_rels/*.rels', policy: 'rewrite', as: 'rels' },
  { pattern: 'docProps/core.xml', policy: 'rewrite', as: 'core' },
  { pattern: 'docProps/app.xml', policy: 'rewrite', as: 'app' },
  { pattern: '**/media/*.svg', policy: 'rewrite', as: 'generic', note: 'SVG icons and diagrams: text like any XML' },
  { pattern: '**/media/**', policy: 'copy', note: 'photo metadata is removed on write' },
  { pattern: '**/embeddings/**', policy: 'recurse', removable: true, note: 'OLE objects and embedded files; the picture that shows them stays' },
  { pattern: '**/theme/*.xml', policy: 'rewrite', as: 'theme', note: 'only the names of the theme and its sets' },
  { pattern: '**/charts/chart*.xml', policy: 'rewrite', as: 'chart' },
  { pattern: '**/charts/chartEx*.xml', policy: 'rewrite', as: 'chart' },
  { pattern: '**/charts/style*.xml', policy: 'copy' },
  { pattern: '**/charts/colors*.xml', policy: 'copy' },
  { pattern: '**/drawings/drawing*.xml', policy: 'rewrite', as: 'drawingml' },
  { pattern: '**/drawings/vmlDrawing*.vml', policy: 'rewrite', as: 'vml' },
  { pattern: '**/drawings/*.vml', policy: 'rewrite', as: 'vml' },
  { pattern: '**/diagrams/data*.xml', policy: 'rewrite', as: 'drawingml' },
  { pattern: '**/diagrams/drawing*.xml', policy: 'rewrite', as: 'drawingml' },
  { pattern: '**/diagrams/layout*.xml', policy: 'copy' },
  { pattern: '**/diagrams/quickStyle*.xml', policy: 'copy' },
  { pattern: '**/diagrams/colors*.xml', policy: 'copy' },
  { pattern: '**/ink/**', policy: 'copy', note: 'pen strokes' },
  { pattern: '**/webextensions/*.xml', policy: 'rewrite', as: 'generic', note: 'add-in settings' },
  { pattern: '**/activeX/*.xml', policy: 'rewrite', as: 'generic' },
  { pattern: '**/activeX/*.bin', policy: 'recurse' },
  { pattern: '**/fonts/*', policy: 'copy' },
  { pattern: '**/model3d/**', policy: 'copy' },
];

/** Word parts; the glossary (building blocks, Quick Parts) repeats the main document's set under word/glossary/. */
const WORD_PARTS: readonly PartRule[] = [
  { pattern: 'document.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'header*.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'footer*.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'footnotes.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'endnotes.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'comments.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'commentsExtended.xml', policy: 'copy' },
  { pattern: 'commentsIds.xml', policy: 'copy' },
  { pattern: 'commentsExtensible.xml', policy: 'copy' },
  { pattern: 'people.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'styles.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'stylesWithEffects.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'numbering.xml', policy: 'rewrite', as: 'wml' },
  { pattern: 'settings.xml', policy: 'rewrite', as: 'wml-settings' },
  { pattern: 'webSettings.xml', policy: 'copy' },
  { pattern: 'fontTable.xml', policy: 'copy' },
];

export const DOCX_POLICY: readonly PartRule[] = [
  ...WORD_PARTS.map((r) => ({ ...r, pattern: `word/${r.pattern}` })),
  ...WORD_PARTS.map((r) => ({ ...r, pattern: `word/glossary/${r.pattern}` })),
  { pattern: 'word/customizations.xml', policy: 'copy', note: 'keyboard customizations' },
  { pattern: 'word/afchunk*', policy: 'recurse', note: 'imported HTML, RTF or text chunks' },
  { pattern: 'word/*.htm', policy: 'recurse' },
  { pattern: 'word/*.html', policy: 'recurse' },
  { pattern: 'word/*.mht', policy: 'recurse' },
  { pattern: 'word/*.rtf', policy: 'recurse' },
  { pattern: 'word/*.txt', policy: 'recurse' },
  ...COMMON_POLICY,
];

export const XLSX_POLICY: readonly PartRule[] = [
  { pattern: 'xl/workbook.xml', policy: 'rewrite', as: 'workbook' },
  { pattern: 'xl/sharedStrings.xml', policy: 'rewrite', as: 'sst' },
  { pattern: 'xl/styles.xml', policy: 'rewrite', as: 'styles', note: 'quoted text in number formats, cell style names' },
  { pattern: 'xl/calcChain.xml', policy: 'copy' },
  { pattern: 'xl/worksheets/*.xml', policy: 'rewrite', as: 'sheet' },
  { pattern: 'xl/chartsheets/*.xml', policy: 'rewrite', as: 'sheet' },
  { pattern: 'xl/dialogsheets/*.xml', policy: 'rewrite', as: 'sheet' },
  { pattern: 'xl/comments*.xml', policy: 'rewrite', as: 'comments' },
  { pattern: 'xl/threadedComments/*.xml', policy: 'rewrite', as: 'threaded-comments' },
  { pattern: 'xl/persons/*.xml', policy: 'rewrite', as: 'persons' },
  { pattern: 'xl/tables/tableSingleCells*.xml', policy: 'copy', note: 'XML map cell bindings' },
  { pattern: 'xl/tables/*.xml', policy: 'rewrite', as: 'table' },
  { pattern: 'xl/queryTables/*.xml', policy: 'rewrite', as: 'query-table' },
  { pattern: 'xl/pivotTables/*.xml', policy: 'rewrite', as: 'pivot-table' },
  { pattern: 'xl/pivotCache/**/pivotCacheDefinition*.xml', policy: 'rewrite', as: 'pivot-cache-definition' },
  { pattern: 'xl/pivotCache/**/pivotCacheRecords*.xml', policy: 'rewrite', as: 'pivot-cache-records' },
  { pattern: 'xl/externalLinks/*.xml', policy: 'rewrite', as: 'external-link' },
  { pattern: 'xl/connections.xml', policy: 'rewrite', as: 'connections' },
  { pattern: 'xl/slicers/*.xml', policy: 'rewrite', as: 'slicer' },
  { pattern: 'xl/slicerCaches/*.xml', policy: 'rewrite', as: 'slicer' },
  { pattern: 'xl/timelines/*.xml', policy: 'rewrite', as: 'slicer' },
  { pattern: 'xl/timelineCaches/*.xml', policy: 'rewrite', as: 'slicer' },
  { pattern: 'xl/metadata.xml', policy: 'rewrite', as: 'generic', note: 'dynamic arrays, rich value metadata' },
  { pattern: 'xl/richData/*.xml', policy: 'rewrite', as: 'generic', note: 'data types and images in cells' },
  { pattern: 'xl/volatileDependencies.xml', policy: 'rewrite', as: 'generic' },
  { pattern: 'xl/ctrlProps/*.xml', policy: 'rewrite', as: 'ctrl-prop' },
  { pattern: 'xl/revisions/*.xml', policy: 'rewrite', as: 'generic', note: 'shared workbook revisions' },
  { pattern: 'xl/namedSheetViews/*.xml', policy: 'rewrite', as: 'generic' },
  { pattern: 'xl/featurePropertyBag/*.xml', policy: 'rewrite', as: 'generic' },
  { pattern: 'xl/xmlMaps.xml', policy: 'copy', note: 'XML map schemas' },
  { pattern: 'xl/customProperty*.bin', policy: 'drop', note: 'sheet custom properties' },
  { pattern: 'xl/metadata', policy: 'drop', note: 'binary metadata from Google Sheets exports' },
  ...COMMON_POLICY,
];

export const PPTX_POLICY: readonly PartRule[] = [
  { pattern: 'ppt/presentation.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/presProps.xml', policy: 'copy' },
  { pattern: 'ppt/viewProps.xml', policy: 'copy' },
  { pattern: 'ppt/tableStyles.xml', policy: 'copy' },
  { pattern: 'ppt/revisionInfo.xml', policy: 'copy' },
  { pattern: 'ppt/changesInfos/**', policy: 'drop', note: 'co-authoring history with user names and emails' },
  { pattern: 'ppt/slides/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/slideLayouts/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/slideMasters/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/notesSlides/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/notesMasters/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/handoutMasters/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/comments/*.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/commentAuthors.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/authors.xml', policy: 'rewrite', as: 'pml' },
  { pattern: 'ppt/tags/*.xml', policy: 'rewrite', as: 'pml', note: 'think-cell and add-in data' },
  ...COMMON_POLICY,
];

const compiled = new WeakMap<readonly PartRule[], { re: RegExp; rule: PartRule }[]>();

export function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // '**/' matches zero or more folders
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '#') re += '[0-9]+';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

function compile(table: readonly PartRule[]) {
  let c = compiled.get(table);
  if (!c) {
    c = table.map((rule) => ({ re: globToRegExp(rule.pattern), rule }));
    compiled.set(table, c);
  }
  return c;
}

/** The first rule matching a part name, or undefined. */
export function findRule(table: readonly PartRule[], part: string): PartRule | undefined {
  for (const { re, rule } of compile(table)) if (re.test(part)) return rule;
  return undefined;
}

const macroRes = MACRO_PARTS.map(globToRegExp);
export function isMacroPart(part: string): boolean {
  return macroRes.some((re) => re.test(part));
}

/**
 * A part name with numbers and hex IDs replaced by '#', for inventories:
 * "ppt/slides/slide12.xml" -> "ppt/slides/slide#.xml", "ppt/comments/modernComment_12C_3A2B4C5D.xml" ->
 * "ppt/comments/modernComment_#_#.xml".
 */
export function normalizePartName(part: string): string {
  return part
    .split('/')
    .map((seg) =>
      seg.replace(/[^_.\-\s]+/g, (tok) => {
        if (tok.length >= 3 && /[0-9]/.test(tok) && /^[0-9a-f]+$/i.test(tok)) return '#';
        if (/^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i.test(tok)) return '#';
        return tok.replace(/[0-9]+/g, '#');
      }),
    )
    .join('/');
}
