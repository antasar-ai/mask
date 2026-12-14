// licenses.txt, next to the app: the project's notices, the licence and notice files of every npm package in the
// bundle, and the texts in licenses/ for what an npm package leaves out. The packages come from the source maps,
// so the list follows the bundle; a package without a licence text fails the build.

import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Plugin } from 'vite';

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, '../..');
const SOURCE = 'https://github.com/antasar-ai/mask';
/** In the bundle through CSS, which has no source map. */
const ALSO = ['@fontsource-variable/inter', '@fontsource/inter-tight'];
/** Texts in licenses/ for a package: its npm release lacks them, or its binary holds other projects' code. */
const VENDORED: Record<string, string> = {
  'onnxruntime-web': 'onnxruntime',
  'onnxruntime-common': 'onnxruntime',
  '@embedpdf/engine-runtime-wasm32': 'pdfium',
};
const LICENCE_FILE = /^(licen[cs]e|copying|notice)/i;

interface Pkg {
  name: string;
  version: string;
  license: string;
  dir: string;
}

/** Package folders of every node_modules file the source maps name. */
function bundled(dist: string): Set<string> {
  const dirs = new Set<string>();
  const assets = join(dist, 'assets');
  for (const f of readdirSync(assets).filter((f) => f.endsWith('.map'))) {
    const map = JSON.parse(readFileSync(join(assets, f), 'utf8')) as { sources: string[]; sourceRoot?: string };
    for (const s of map.sources) {
      // the last node_modules in the path, then the package name, scoped or not
      const m = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(resolve(assets, map.sourceRoot ?? '', s));
      if (m) dirs.add(realpathSync(m[1]!));
    }
  }
  for (const name of ALSO) dirs.add(realpathSync(join(HERE, 'node_modules', name)));
  return dirs;
}

function describe(dir: string): Pkg {
  const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; version: string; license?: string };
  return { name: p.name, version: p.version, license: p.license ?? 'see text', dir };
}

const section = (title: string, text: string) => `\n${'-'.repeat(78)}\n${title}\n${'-'.repeat(78)}\n\n${text.trim()}\n`;

export function licencesPage(version: string): Plugin {
  return {
    name: 'antasar-licences',
    apply: 'build',
    writeBundle({ dir }) {
      const dist = dir ?? join(HERE, 'dist');
      const pkgs = [...bundled(dist)].map(describe).sort((a, b) => a.name.localeCompare(b.name));
      const parts = [
        `antasar Mask ${version}\nSource code: ${SOURCE}\n`,
        readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8'),
        section('antasar Mask: LICENSE', readFileSync(join(ROOT, 'LICENSE'), 'utf8')),
      ];
      const vendored = new Set<string>();
      for (const p of pkgs) {
        const files = readdirSync(p.dir).filter((f) => LICENCE_FILE.test(f)).sort();
        const extra = VENDORED[p.name];
        if (!files.length && !extra) throw new Error(`${p.name} ${p.version} ships no licence file: add its text to apps/web/licenses/`);
        for (const f of files) parts.push(section(`${p.name} ${p.version}, ${p.license}: ${f}`, readFileSync(join(p.dir, f), 'utf8')));
        if (extra && !vendored.has(extra)) {
          vendored.add(extra);
          const folder = join(HERE, 'licenses', extra);
          for (const f of readdirSync(folder).sort()) parts.push(section(`${extra}/${f}`, readFileSync(join(folder, f), 'utf8')));
        }
      }
      writeFileSync(join(dist, 'licenses.txt'), parts.join('\n'));
    },
  };
}
