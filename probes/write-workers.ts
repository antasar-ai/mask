// Write phase in the browser, one thread against write workers: masks a folder in headless Chromium
// against the production build, once per writer count, times the write phase (Download as ZIP until
// the done screen) and checks that every ZIP holds the same files, byte for byte, as the first.
//
//   pnpm build
//   node tools/fixtures/src/generate.ts --seed 3 --scale 12 --out fixtures-out/par-s3
//   node probes/write-workers.ts --folder fixtures-out/par-s3 [--writers 0,4] [--repeat 1]
//
// --writers: write workers per run (0: the job worker alone); "auto" leaves the choice to the app.

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { unzipSync } from 'fflate';

const ROOT = join(import.meta.dirname, '..');
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const folder = resolve(ROOT, arg('folder', 'fixtures-out/par-s3'));
const runs = arg('writers', '0,auto').split(',');
const repeat = Number(arg('repeat', '1'));
const PORT = 4175;

function size(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const s = statSync(p);
    if (s.isDirectory()) {
      const sub = size(p);
      files += sub.files;
      bytes += sub.bytes;
    } else (files++, (bytes += s.size));
  }
  return { files, bytes };
}

// its own process group, so stopping it also stops vite under pnpm
const server = spawn('pnpm', ['--filter', '@antasar/mask-web', 'exec', 'vite', 'preview', '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore', detached: true });
const work = mkdtempSync(join(tmpdir(), 'write-workers-'));
try {
  for (let i = 0; ; i++) {
    if (await fetch(`http://localhost:${PORT}/`).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error('vite preview did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  const truth = JSON.parse(readFileSync(join(folder, 'ground-truth.json'), 'utf8')) as { codenames: string[] };
  // the generator's answer key is not part of the folder a user would choose
  const input = join(work, basename(folder));
  execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${folder}/`, `${input}/`]);
  const { files, bytes } = size(input);
  const browser = await chromium.launch();
  const page = await browser.newPage({ acceptDownloads: true });
  page.setDefaultTimeout(900_000);
  // the same masking seed in every run; the worker's answer says how many files the write workers wrote
  await page.addInitScript(() => {
    const Base = window.Worker;
    window.Worker = class extends Base {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (e) => {
          if (e.data?.type === 'written') (window as unknown as { writers: unknown }).writers = e.data.writers;
        });
      }
      override postMessage(m: unknown, transfer?: unknown) {
        const msg = m as { type?: string; options?: object };
        super.postMessage(msg?.type === 'scan' ? { ...msg, options: { ...msg.options, seed: 'timing' } } : m, transfer as Transferable[]);
      }
    };
  });
  const cores = await page.evaluate(() => navigator.hardwareConcurrency);
  console.log(`${files} files, ${(bytes / 1e6).toFixed(1)} MB, ${cores} cores`);

  let first: Record<string, Uint8Array> | undefined;
  for (let rep = 0; rep < repeat; rep++) {
    for (const writers of runs) {
      await page.goto(`http://localhost:${PORT}/${writers === 'auto' ? '' : `?writers=${writers}`}`);
      await page.getByTestId('folder-input').setInputFiles(input);
      await page.getByPlaceholder('Phoenix, Nordstern').fill(truth.codenames.join(', '));
      await page.getByText(/cannot run the AI model/).waitFor();
      await page.getByRole('button', { name: 'Start scan' }).click();
      const skip = page.getByRole('button', { name: /^Skip the questions/ });
      await page.getByRole('heading', { name: 'Check the preview' }).or(skip).waitFor();
      if (await skip.isVisible()) await skip.click();
      await page.getByRole('button', { name: 'Continue' }).click();
      const download = page.waitForEvent('download');
      const t0 = performance.now();
      await page.getByRole('button', { name: 'Download as ZIP' }).click();
      await page.getByRole('heading', { name: 'Done. Your masked copy is ready.' }).waitFor();
      const ms = performance.now() - t0;
      const zip = join(work, `writers-${writers}.zip`);
      await (await download).saveAs(zip);
      const stats = await page.evaluate(() => (window as unknown as { writers: unknown }).writers);
      const entries = unzipSync(new Uint8Array(readFileSync(zip)));
      let same = '';
      if (!first) first = entries;
      else {
        const a = Object.keys(first);
        const b = Object.keys(entries);
        const differ = a.filter((n) => !entries[n] || Buffer.compare(first![n]!, entries[n]!) !== 0);
        same = a.join('\n') === b.join('\n') && !differ.length ? ', same files as the first run' : `, DIFFERENT: ${differ.length} files (${differ.slice(0, 3).join(', ')})`;
        if (differ.length) process.exitCode = 1;
      }
      console.log(`writers ${writers.padEnd(4)} write ${(ms / 1000).toFixed(1).padStart(5)} s  ${Object.keys(entries).length} entries  ${JSON.stringify(stats)}${same}`);
      rmSync(zip);
    }
  }
  await browser.close();
} finally {
  process.kill(-server.pid!);
  rmSync(work, { recursive: true, force: true });
}
