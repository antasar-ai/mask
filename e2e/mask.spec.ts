// Choose a generated project folder, mask it without the model, download the ZIP and the restore
// file, check the ZIP with the independent leak checker, then put names back in pasted text.
// Headless Chromium has no graphics card, so the name model is not part of this test.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const ROOT = resolve(import.meta.dirname, '..');
const CORPUS = join(ROOT, 'fixtures-out/e2e-s7');
const WORK = join(ROOT, 'fixtures-out/e2e-run');

function node(...args: string[]) {
  return execFileSync('node', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

test.beforeAll(() => {
  if (!existsSync(join(CORPUS, 'ground-truth.json'))) node('tools/fixtures/src/generate.ts', '--seed', '7', '--out', CORPUS);
});

test('mask a folder, check the copy, put names back', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const foreign: string[] = [];
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith(origin) && !u.startsWith('blob:') && !u.startsWith('data:')) foreign.push(u);
  });

  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  const truth = JSON.parse(readFileSync(join(CORPUS, 'ground-truth.json'), 'utf8')) as { codenames: string[] };
  const input = join(WORK, 'input');
  // the generator writes ground-truth.json into the corpus; the user's folder would not contain it
  execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${CORPUS}/`, `${input}/`]);

  await page.goto('/');
  await page.getByTestId('folder-input').setInputFiles(input);
  await page.getByPlaceholder('Phoenix, Nordstern').fill(truth.codenames.join(', '));
  // headless Chromium has no graphics card: the app says so and scans with word lists
  await expect(page.getByText(/can.t run the AI model/)).toBeVisible();
  await page.getByRole('button', { name: 'Start scan' }).click();

  const preview = page.getByRole('heading', { name: 'Check a few files' });
  const skip = page.getByRole('button', { name: /^Skip the rest/ });
  await expect(preview.or(skip)).toBeVisible({ timeout: 180_000 });
  if (await skip.isVisible()) await skip.click();
  await expect(page.getByRole('heading', { name: 'What changes' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.getByLabel(/^Password for the restore file/).fill('correct horse battery');
  const zipDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download as ZIP' }).click();
  const zip = join(WORK, 'masked.zip');
  await (await zipDownload).saveAs(zip);
  await expect(page.getByRole('heading', { name: 'Your masked copy is ready' })).toBeVisible({ timeout: 180_000 });

  const restoreDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save restore file' }).click();
  const restore = join(WORK, 'restore.antasar');
  await (await restoreDownload).saveAs(restore);
  expect(readFileSync(restore, 'utf8')).not.toContain(truth.codenames[0]!);

  const reportDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save report' }).click();
  const csv = readFileSync((await (await reportDownload).path())!, 'utf8');
  expect(csv.split('\n').length).toBeGreaterThan(20);

  // the independent leak checker reads the ZIP's files the way a recipient would
  const out = join(WORK, 'masked');
  // Python's zipfile reads UTF-8 file names (Krauß); macOS unzip does not
  execFileSync('python3', ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zip, out]);
  const top = basename(input); // the browser names files from the chosen folder down
  expect(existsSync(join(out, top))).toBe(true); // folder structure kept
  const reportPath = join(WORK, 'leak-report.json');
  node('tools/fixtures/src/leakcheck.ts', '--truth', join(CORPUS, 'ground-truth.json'), '--out', join(out, top), '--report', reportPath, '--quiet');
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
    summary: { planted: number; leaked: number; checkedFiles: number };
    byType: Record<string, { recall: number; planted: number }>;
    byWhere: Record<string, { leaked: number }>;
  };
  console.log(`checked ${report.summary.checkedFiles} files: ${report.summary.leaked} of ${report.summary.planted} planted values left`);
  expect(report.summary.checkedFiles).toBeGreaterThan(20);
  expect(report.summary.leaked).toBe(0);
  expect(report.byType.email!.recall).toBe(1);
  expect(report.byWhere['hidden-part']?.leaked ?? 0).toBe(0);

  // put names back: lines without numbers or addresses come back exactly
  const pairs: { before: string; after: string }[] = [];
  for (const f of files(join(out, top)).filter((f) => f.endsWith('.txt') || f.endsWith('.md'))) {
    const src = join(input, f);
    if (!existsSync(src)) continue;
    // a text box keeps no carriage returns, so compare lines without them
    const a = readFileSync(src, 'utf8').replace(/\r/g, '').split('\n');
    const b = readFileSync(join(out, top, f), 'utf8').replace(/\r/g, '').split('\n');
    if (a.length !== b.length) continue;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !/[\d@]/.test(a[i]!)) pairs.push({ before: a[i]!, after: b[i]! });
    if (pairs.length >= 8) break;
  }
  expect(pairs.length).toBeGreaterThan(3);

  await page.reload();
  await page.getByRole('button', { name: 'Put names back' }).click();
  await page.getByLabel(/^Restore file/).setInputFiles(restore);
  await page.getByLabel('Password of the restore file').fill('correct horse battery');
  await page.getByLabel('Text with stand-ins').fill(pairs.map((p) => p.after).join('\n'));
  await page.getByRole('button', { name: 'Put names back' }).click();
  const restored = page.locator('.result .result-text');
  await expect(restored).toBeVisible();
  const lines = (await restored.innerText()).split('\n');
  const exact = pairs.filter((p, i) => lines[i] === p.before).length;
  console.log(`restored ${exact} of ${pairs.length} lines exactly`);
  for (let i = 0; i < pairs.length; i++) if (lines[i] !== pairs[i]!.before) console.log(`  want: ${pairs[i]!.before}\n  got:  ${lines[i]}`);
  expect(exact / pairs.length).toBeGreaterThanOrEqual(0.75);

  expect(foreign, 'requests to other hosts').toEqual([]);
});

test('every step has a way back: cancel the scan, back from the check, start over and undo', async ({ page }) => {
  const input = join(WORK, 'input');
  mkdirSync(WORK, { recursive: true });
  if (!existsSync(input)) execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${CORPUS}/`, `${input}/`]);
  const setup = page.getByRole('heading', { name: 'Choose what to mask' });
  const check = page.getByRole('heading', { name: 'Check a few files' });
  const skip = page.getByRole('button', { name: /^Skip the rest/ });

  await page.goto('/');
  await page.getByTestId('folder-input').setInputFiles(input);
  await expect(setup).toBeVisible();
  await page.getByRole('button', { name: 'Start scan' }).click();
  // Cancel stops the worker and starts a fresh one; the settings stay
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(setup).toBeVisible();

  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(check.or(skip)).toBeVisible({ timeout: 180_000 });
  if (await skip.isVisible()) await skip.click();
  await expect(check).toBeVisible();
  await page.getByRole('button', { name: 'Change settings' }).click();
  await expect(setup).toBeVisible();

  await page.getByRole('button', { name: 'Start over' }).click();
  await expect(page.getByRole('heading', { name: /^Mask names/ })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(setup).toBeVisible();
});

test('write workers write the same files as one thread', async ({ page }) => {
  // a job picks a random masking seed: both runs get the same one through the scan message; the
  // worker's answer says how many files the write workers wrote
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
        super.postMessage(msg?.type === 'scan' ? { ...msg, options: { ...msg.options, seed: 'e2e-parity' } } : m, transfer as Transferable[]);
      }
    };
  });
  const dir = join(ROOT, 'fixtures-out/e2e-parity');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const truth = JSON.parse(readFileSync(join(CORPUS, 'ground-truth.json'), 'utf8')) as { codenames: string[] };
  const input = join(dir, 'input');
  execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${CORPUS}/`, `${input}/`]);

  const zips: string[] = [];
  for (const writers of [0, 3]) {
    await page.goto(`/?writers=${writers}`);
    await page.getByTestId('folder-input').setInputFiles(input);
    await page.getByPlaceholder('Phoenix, Nordstern').fill(truth.codenames.join(', '));
        await page.getByRole('button', { name: 'Start scan' }).click();
    const skip = page.getByRole('button', { name: /^Skip the rest/ });
    await expect(page.getByRole('heading', { name: 'Check a few files' }).or(skip)).toBeVisible({ timeout: 180_000 });
    if (await skip.isVisible()) await skip.click();
    await page.getByRole('button', { name: 'Continue' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download as ZIP' }).click();
    zips.push(join(dir, `writers-${writers}.zip`));
    await (await download).saveAs(zips.at(-1)!);
    await expect(page.getByRole('heading', { name: 'Your masked copy is ready' })).toBeVisible({ timeout: 180_000 });
    const stats = (await page.evaluate(() => (window as unknown as { writers: unknown }).writers)) as { started: number; wrote: number; retried: number };
    console.log(`writers=${writers}: ${JSON.stringify(stats)}`);
    expect(stats.started).toBe(writers);
    if (writers) expect(stats.wrote).toBeGreaterThan(50);
  }
  // same entries in the same order, byte for byte
  const compare = 'import sys, zipfile\na, b = (zipfile.ZipFile(p) for p in sys.argv[1:3])\nassert a.namelist() == b.namelist(), "entries differ"\ndiff = [n for n in a.namelist() if a.read(n) != b.read(n)]\nprint(len(a.namelist()), "entries,", len(diff), "differ", diff[:5])\nsys.exit(1 if diff else 0)';
  const out = execFileSync('python3', ['-c', compare, ...zips], { encoding: 'utf8' });
  console.log(`one thread and 3 write workers: ${out.trim()}`);
  expect(Number(out.split(' ')[0])).toBeGreaterThan(50);
  rmSync(dir, { recursive: true, force: true });
});

test('the page refuses to load anything from elsewhere', async ({ page }) => {
  const res = await page.goto('/');
  const csp = res!.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(res!.headers()['cross-origin-embedder-policy']).toBe('require-corp');
  const blocked = await page.evaluate(async () => {
    try {
      await fetch('https://example.com/', { mode: 'no-cors' });
      return false;
    } catch {
      return true;
    }
  });
  expect(blocked).toBe(true);
});
