// Part inventory of Word, Excel and PowerPoint files: which part names occur, how often, and whether
// the current part policy covers them. Reads ZIP directories only, never part contents.
//
//   node probes/part-inventory.ts <folder> [--out probes/results/local-inventory.json] [--label name]
//
// Results on files from this machine go to probes/results/local-*.json, which git ignores.

import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readZip, isCompoundFile, isZip } from '../packages/core/src/formats/ooxml/package.ts';
import {
  DOCX_POLICY,
  XLSX_POLICY,
  PPTX_POLICY,
  findRule,
  isMacroPart,
  type PartRule,
} from '../packages/core/src/formats/ooxml/policy.ts';

const FORMATS: Record<string, { policy: readonly PartRule[]; exts: string[] }> = {
  docx: { policy: DOCX_POLICY, exts: ['docx', 'docm', 'dotx', 'dotm'] },
  xlsx: { policy: XLSX_POLICY, exts: ['xlsx', 'xlsm', 'xltx', 'xltm', 'xlam'] },
  pptx: { policy: PPTX_POLICY, exts: ['pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'ppam'] },
};

function formatOf(name: string): string | undefined {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return Object.keys(FORMATS).find((f) => FORMATS[f]!.exts.includes(ext));
}

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, out);
    else if (formatOf(n)) out.push(p);
  }
  return out;
}

/**
 * A part name with numbers and hex IDs replaced by '#':
 * "ppt/comments/modernComment_12C_3A2B4C5D.xml" -> "ppt/comments/modernComment_#_#.xml".
 */
function normalizePartName(part: string): string {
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

/** Pattern for the inventory: numbers become '#'; names of embedded files keep only their extension. */
function patternOf(part: string): string {
  if (/(^|\/)embeddings\//i.test(part)) {
    const dot = part.lastIndexOf('.');
    const slash = part.lastIndexOf('/');
    return `${part.slice(0, slash + 1)}*${dot > slash ? part.slice(dot) : ''}`;
  }
  return normalizePartName(part);
}

interface Row {
  format: string;
  pattern: string;
  files: number;
  parts: number;
  policy: string;
  as?: string;
}

const args = process.argv.slice(2);
const folder = args.find((a) => !a.startsWith('--'));
const outIdx = args.indexOf('--out');
const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
const labelIdx = args.indexOf('--label');
const label = labelIdx >= 0 ? args[labelIdx + 1]! : folder ? basename(folder) : '';
if (!folder) {
  console.error('usage: node probes/part-inventory.ts <folder> [--out file.json] [--label name]');
  process.exit(2);
}

const files = walk(folder);
const counts: Record<string, number> = {};
const problems: Record<string, number> = {};
const rows = new Map<string, Row & { seen: Set<number> }>();
files.forEach((file, fileNo) => {
  const fmt = formatOf(file)!;
  counts[fmt] = (counts[fmt] ?? 0) + 1;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(file));
  } catch {
    problems.unreadable = (problems.unreadable ?? 0) + 1;
    return;
  }
  if (isCompoundFile(bytes)) {
    problems['encrypted-or-binary'] = (problems['encrypted-or-binary'] ?? 0) + 1;
    return;
  }
  if (!isZip(bytes)) {
    problems['not-zip'] = (problems['not-zip'] ?? 0) + 1;
    return;
  }
  let names: string[];
  try {
    names = readZip(bytes)
      .map((e) => e.name)
      .filter((n) => !n.endsWith('/'));
  } catch {
    problems.corrupt = (problems.corrupt ?? 0) + 1;
    return;
  }
  for (const name of names) {
    const pattern = patternOf(name);
    const key = `${fmt} ${pattern}`;
    let row = rows.get(key);
    if (!row) {
      const rule = findRule(FORMATS[fmt]!.policy, name);
      row = { format: fmt, pattern, files: 0, parts: 0, policy: isMacroPart(name) ? 'skip-file (macros)' : (rule?.policy ?? 'none'), seen: new Set() };
      if (rule?.as) row.as = rule.as;
      rows.set(key, row);
    } else if (row.policy !== 'none' && !isMacroPart(name) && !findRule(FORMATS[fmt]!.policy, name)) {
      // A pattern is covered only if every part behind it is.
      row.policy = 'partly';
    }
    row.parts++;
    if (!row.seen.has(fileNo)) {
      row.seen.add(fileNo);
      row.files++;
    }
  }
});

const list: Row[] = [...rows.values()]
  .map(({ seen: _seen, ...r }) => r)
  .sort((a, b) => a.format.localeCompare(b.format) || b.files - a.files || a.pattern.localeCompare(b.pattern));
const uncovered = list.filter((r) => r.policy === 'none' || r.policy === 'partly');
const result = { label, files: counts, problems, patterns: list.length, uncovered: uncovered.length, parts: list };

if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
}
console.log(`${files.length} files (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}), ${list.length} part patterns, ${uncovered.length} without policy`);
for (const r of uncovered) console.log(`  ${r.format} ${r.pattern}  files=${r.files}`);
