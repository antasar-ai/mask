// Builds small Office packages for tests: parts as strings, a [Content_Types].xml, relationships.
// Pure (fflate only), so it compiles with core.

import { strToU8, unzipSync, zipSync } from 'fflate';

export const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  x: 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  c: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  rel: 'http://schemas.openxmlformats.org/package/2006/relationships',
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
  od: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  pkgRel: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata',
};

export const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export interface RelSpec {
  id: string;
  type: string;
  target: string;
  external?: boolean;
}

/** A relationship type: short names map to the officeDocument namespace. */
export function relTypeUri(type: string): string {
  if (type.startsWith('http')) return type;
  if (type === 'core-properties') return `${NS.pkgRel}/core-properties`;
  if (type === 'thumbnail') return `${NS.pkgRel}/thumbnail`;
  return `${NS.od}/${type}`;
}

export function rels(list: readonly RelSpec[]): string {
  return (
    XML_DECL +
    `<Relationships xmlns="${NS.rel}">` +
    list
      .map((r) => `<Relationship Id="${r.id}" Type="${relTypeUri(r.type)}" Target="${r.target}"${r.external ? ' TargetMode="External"' : ''}/>`)
      .join('') +
    '</Relationships>'
  );
}

const DEFAULT_TYPES: Record<string, string> = {
  rels: 'application/vnd.openxmlformats-package.relationships+xml',
  xml: 'application/xml',
  png: 'image/png',
  jpeg: 'image/jpeg',
  bin: 'application/vnd.openxmlformats-officedocument.oleObject',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  vml: 'application/vnd.openxmlformats-officedocument.vmlDrawing',
};

export function contentTypes(overrides: Record<string, string>): string {
  return (
    XML_DECL +
    `<Types xmlns="${NS.ct}">` +
    Object.entries(DEFAULT_TYPES)
      .map(([e, t]) => `<Default Extension="${e}" ContentType="${t}"/>`)
      .join('') +
    Object.entries(overrides)
      .map(([p, t]) => `<Override PartName="/${p}" ContentType="${t}"/>`)
      .join('') +
    '</Types>'
  );
}

export function zipParts(parts: Record<string, string | Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(parts)) files[name] = typeof data === 'string' ? strToU8(data) : data;
  return zipSync(files, { level: 6 });
}

/** The archive with every central directory entry claiming `size` uncompressed bytes: a bomb without packing one. */
export function claimSize(zip: Uint8Array, size: number): Uint8Array {
  const out = zip.slice();
  const dv = new DataView(out.buffer);
  for (let i = 0; i + 46 <= out.length; i++) if (dv.getUint32(i, true) === 0x02014b50) dv.setUint32(i + 24, size, true);
  return out;
}

export function unzipParts(bytes: Uint8Array): Record<string, Uint8Array> {
  return unzipSync(bytes);
}

export function partText(bytes: Uint8Array, name: string): string | undefined {
  const files = unzipSync(bytes);
  const f = files[name];
  return f ? new TextDecoder().decode(f) : undefined;
}

/** All part contents of a package joined, to search for planted values. */
export function allText(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  return Object.entries(files)
    .map(([n, d]) => `${n}\n${new TextDecoder('utf-8').decode(d)}`)
    .join('\n');
}

export const CORE = (fields: Record<string, string>) =>
  XML_DECL +
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
  Object.entries(fields)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join('') +
  '<dcterms:created xsi:type="dcterms:W3CDTF">2024-01-02T03:04:05Z</dcterms:created></cp:coreProperties>';

export const APP = (fields: Record<string, string>, titles: readonly string[] = []) =>
  XML_DECL +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Microsoft Office</Application>' +
  Object.entries(fields)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join('') +
  (titles.length ? `<TitlesOfParts><vt:vector size="${titles.length}" baseType="lpstr">${titles.map((t) => `<vt:lpstr>${t}</vt:lpstr>`).join('')}</vt:vector></TitlesOfParts>` : '') +
  '</Properties>';

export const CUSTOM_PROPS = (name: string, value: string) =>
  XML_DECL +
  `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="${name}"><vt:lpwstr>${value}</vt:lpwstr></property></Properties>`;

export const CT = {
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
  app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
  custom: 'application/vnd.openxmlformats-officedocument.custom-properties+xml',
  customXmlProps: 'application/vnd.openxmlformats-officedocument.customXmlProperties+xml',
  chart: 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  labelInfo: 'application/vnd.ms-office.classificationlabels+xml',
};
