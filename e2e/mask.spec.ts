// Choose a generated project folder, mask it, download the ZIP and the recovery key, check the ZIP with the
// independent leak checker, then restore the real names in pasted text.
// The flow tests open the page with ?ai=off, so they pass with and without models/: then only fixed shapes (emails
// and the names in them, phones, IBANs, IDs, streets) and own words are masked, as names and companies are the
// model's to decide. The model has its own tests, which run only where its files are; the leak benchmark measures
// names and companies (pnpm bench).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const ROOT = resolve(import.meta.dirname, '..');
const CORPUS = join(ROOT, 'fixtures-out/e2e-s7');
const WORK = join(ROOT, 'fixtures-out/e2e-run');
const MODEL = join(ROOT, 'models/bardsai/eu-pii-anonimization-multilang-v3/onnx/model_quantized.onnx');
const SETUP = 'Configure masking';
const CHECK = 'Review before saving';
const DONE = 'Masked copy saved';

/** Tick a card or a switch the way a person does, by its words: the box itself is drawn and takes no clicks. */
async function tick(page: Page, role: 'checkbox' | 'switch', name: string, on = true) {
  const box = page.getByRole(role, { name, exact: true });
  if ((await box.isChecked()) !== on) await page.getByText(name, { exact: true }).click();
  await expect(box).toBeChecked({ checked: on });
}

/**
 * A slow computer: while window.hold names a reply type, the worker's answer of that type reaches the page
 * 3 s late, so Cancel lands while the work still runs. Progress comes through as before.
 */
async function slowWorker(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { hold?: string };
    const Base = window.Worker;
    window.Worker = class extends Base {
      override set onmessage(fn: ((e: MessageEvent) => void) | null) {
        super.onmessage = fn && ((e: MessageEvent) => (w.hold && e.data?.type === w.hold ? void setTimeout(() => fn.call(this, e), 3000) : fn.call(this, e)));
      }
      override get onmessage() {
        return super.onmessage;
      }
    };
  });
}
const hold = (page: Page, type: string | undefined) => page.evaluate((t) => void ((window as unknown as { hold?: string }).hold = t), type);

/** Choose the folder on home and land on set up; ?ai=off masks without the AI model, so the flow tests pass with and without models/. */
async function setUp(page: Page, input: string, { url = '/?ai=off', hide }: { url?: string; hide?: string[] } = {}) {
  await page.goto(url);
  await page.getByTestId('folder-input').setInputFiles(input);
  await expect(page.getByRole('heading', { name: SETUP })).toBeVisible();
  // everything the leak checker counts: personal data is on already, companies and addresses are a choice
  await tick(page, 'checkbox', 'Companies');
  await tick(page, 'checkbox', 'Street addresses');
  if (hide) {
    await tick(page, 'checkbox', 'Custom words to mask');
    await page.getByLabel('Words to hide').fill(hide.join(', '));
    await expect(page.getByRole('button', { name: `Remove ${hide[0]}` })).toBeVisible();
  }
}

async function mask(page: Page) {
  await page.getByRole('button', { name: 'Start masking' }).click();
  await expect(page.getByRole('heading', { name: CHECK })).toBeVisible({ timeout: 180_000 });
}

/** On the check: the copy goes into one ZIP (Chromium could pick a folder), with a recovery key or without. */
async function asZip(page: Page, key: boolean) {
  await page.getByText('One ZIP file', { exact: true }).click();
  await expect(page.getByRole('radio', { name: /^One ZIP file/ })).toBeChecked();
  await tick(page, 'switch', 'Create recovery key', key);
}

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

test('mask a folder, check the copy, restore the real names', async ({ page, baseURL }) => {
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
  // one old date on every file: the ZIP and the key give it back (even seconds, as DOS times hold no odd ones)
  const modified = new Date('2019-11-22T13:37:58Z');
  for (const f of files(input)) utimesSync(join(input, f), modified, modified);

  await setUp(page, input, { hide: truth.codenames });
  await mask(page);
  await expect(page.getByRole('heading', { name: 'Preview' })).toBeVisible();
  await asZip(page, true);
  const zipDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save masked copy' }).click();
  const zip = join(WORK, 'masked.zip');
  await (await zipDownload).saveAs(zip);
  await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 180_000 });

  const restoreDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  const restore = join(WORK, 'restore.antasar');
  await (await restoreDownload).saveAs(restore);
  // no password: the file alone holds the pairs, the own words among them
  const key = JSON.parse(readFileSync(restore, 'utf8')) as { entries: { original: string }[]; files: { path: string; original: string; modified: string }[] };
  expect(key.entries.map((e) => e.original)).toContain(truth.codenames[0]!);

  // the files keep their dates: in the ZIP as the original modified time, in the key with the original path
  const zipped = JSON.parse(execFileSync('python3', ['-c', [
    'import sys, json, time, zipfile',
    'z = zipfile.ZipFile(sys.argv[1])',
    'print(json.dumps({i.filename: time.mktime(i.date_time + (0, 0, -1)) for i in z.infolist()}))',
  ].join('\n'), zip], { encoding: 'utf8' })) as Record<string, number>;
  expect(Object.keys(zipped).length).toBeGreaterThan(20);
  for (const [name, t] of Object.entries(zipped)) expect(t * 1000, name).toBe(modified.getTime());
  expect(key.files.map((f) => f.path).sort()).toEqual(Object.keys(zipped).sort());
  for (const f of key.files) {
    expect(f.modified).toBe(modified.toISOString());
    expect(existsSync(join(input, '..', f.original)), f.original).toBe(true);
  }

  const reportDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: /^Audit report/ }).click();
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
  // a leak of a fixed shape that comes and goes (the replacements are drawn anew each run) is named, so the run that saw it says what
  const shapes = (report as unknown as { leaks: { type: string }[] }).leaks.filter((l) => l.type !== 'person' && l.type !== 'org');
  if (shapes.length) console.log(JSON.stringify(shapes.slice(0, 10), null, 1));
  expect(report.summary.checkedFiles).toBeGreaterThan(20);
  // without the model: every fixed shape and every own word goes, in every part of every file (streets are the model's call)
  for (const type of ['email', 'phone', 'iban', 'id', 'custom']) expect(report.byType[type]?.recall, type).toBe(1);

  // restore: lines without numbers or addresses come back exactly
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
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Restore real names' })).toBeVisible();
  await page.getByLabel('Recovery key', { exact: true }).setInputFiles(restore);
  // the key line says when the copy was made
  await expect(page.getByText(/^Created .*Ready\.$/)).toBeVisible();
  await page.getByLabel('Text with replacements').fill(pairs.map((p) => p.after).join('\n'));
  await page.getByRole('button', { name: 'Restore names' }).click();
  const restored = page.locator('.result .result-text');
  await expect(restored).toBeVisible();
  const lines = (await restored.innerText()).split('\n');
  const exact = pairs.filter((p, i) => lines[i] === p.before).length;
  console.log(`restored ${exact} of ${pairs.length} lines exactly`);
  for (let i = 0; i < pairs.length; i++) if (lines[i] !== pairs[i]!.before) console.log(`  want: ${pairs[i]!.before}\n  got:  ${lines[i]}`);
  expect(exact / pairs.length).toBeGreaterThanOrEqual(0.75);

  expect(foreign, 'requests to other hosts').toEqual([]);
});

test('every step has a way back: cancel masking, change the setup, start over and undo', async ({ page }) => {
  const input = join(WORK, 'input');
  mkdirSync(WORK, { recursive: true });
  if (!existsSync(input)) execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${CORPUS}/`, `${input}/`]);
  const setup = page.getByRole('heading', { name: SETUP });
  const ask = page.getByRole('dialog');

  await slowWorker(page);
  await setUp(page, input);
  await hold(page, 'scanned');
  await page.getByRole('button', { name: 'Start masking' }).click();
  // Cancel asks first
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toContainText('Stop masking?');
  await ask.getByRole('button', { name: 'Stop masking' }).click();
  // the worker stops and a fresh one starts; the settings stay
  await expect(setup).toBeVisible();
  await hold(page, undefined);

  await mask(page);
  await page.getByRole('button', { name: 'Change setup' }).click();
  await expect(ask).toContainText('Change the setup?');
  await ask.getByRole('button', { name: 'Stay here' }).click();
  await expect(page.getByRole('heading', { name: CHECK })).toBeVisible();
  await page.getByRole('button', { name: 'Change setup' }).click();
  await ask.getByRole('button', { name: 'Change setup' }).click();
  await expect(setup).toBeVisible();

  await page.getByRole('button', { name: 'Antasar, start over' }).click();
  await expect(page.getByRole('heading', { name: /^Anonymize project files/ })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(setup).toBeVisible();
});

test('a cancelled save leaves nothing behind; saving again gives one ZIP, which Start over removes', async ({ page }) => {
  const input = join(WORK, 'input');
  mkdirSync(WORK, { recursive: true });
  if (!existsSync(input)) execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${CORPUS}/`, `${input}/`]);
  const zips = () => page.evaluate(async () => {
    const names: string[] = [];
    for await (const n of (await navigator.storage.getDirectory() as unknown as { keys(): AsyncIterable<string> }).keys()) if (n.startsWith('masked-')) names.push(n);
    return names.length;
  });
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));

  await slowWorker(page);
  await page.goto('/?ai=off');
  // a ZIP that a stopped worker or a closed tab left behind goes when the page starts again, however new
  await page.evaluate(async () => void (await (await navigator.storage.getDirectory()).getFileHandle('masked-left.zip', { create: true })));
  await setUp(page, input);
  await expect.poll(zips).toBe(0);
  await mask(page);
  await asZip(page, true);

  // the save is still running when Stop saving is clicked
  await hold(page, 'written');
  await page.getByRole('button', { name: 'Save masked copy' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop saving' }).click();
  await expect(page.getByRole('heading', { name: CHECK })).toBeVisible();
  await hold(page, undefined);
  await expect.poll(zips).toBe(0);
  expect(downloads).toEqual([]);

  await page.getByRole('button', { name: 'Save masked copy' }).click();
  await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 180_000 });
  await expect.poll(() => downloads.length).toBe(1);
  expect(await zips()).toBe(1);

  // the recovery key is not downloaded yet: Start over asks first
  await page.getByRole('button', { name: 'Mask another folder' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Start over' }).click();
  await expect.poll(zips).toBe(0);

  // the key stayed in this browser: the next batch keeps its replacements by default, also after a reload
  await page.reload();
  const keep = page.getByRole('checkbox', { name: /^Keep replacements from / });
  // a green tick under the drop zone on the home page, on
  await expect(keep).toBeChecked();
  await page.getByText(/^Keep replacements from /).click();
  await expect(keep).not.toBeChecked();
  await page.getByText(/^Keep replacements from /).click();
  await expect(keep).toBeChecked();
  // the same tick in the set up, under How to replace, and the summary says so
  await page.getByRole('button', { name: 'Select later' }).click();
  await expect(keep).toBeChecked();
  await expect(page.getByText(/^Same replacements as /)).toBeVisible();
  // and it goes when asked to
  await page.getByRole('button', { name: 'Forget' }).click();
  await expect(page.getByText('Saved replacements forgotten')).toBeVisible();
  await expect(keep).toHaveCount(0);
  await expect(page.getByText(/^Same replacements as /)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(keep).toHaveCount(0);
});

test('the kept key is used by default, twice in a row: a returning person keeps their replacement and one key restores every batch; new replacements ask first', async ({ page }) => {
  const a = join(WORK, 'batch-a');
  const b = join(WORK, 'batch-b');
  for (const [dir, text] of [[a, 'Kontakt: anna.weber@firm.de\n'], [b, 'Kontakt: anna.weber@firm.de und max.braun@firm.de\n']] as const) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.txt'), text);
  }
  const zips: string[] = [];
  page.on('download', async (d) => {
    const path = join(WORK, `batch-${zips.length}-${d.suggestedFilename()}`);
    await d.saveAs(path);
    zips.push(path);
  });
  /** The one masked file in the n-th ZIP. */
  const notes = async (n: number) => {
    await expect.poll(() => zips.length).toBe(n + 1);
    return execFileSync('python3', ['-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(z.read(z.namelist()[0]).decode(), end="")', zips[n]!], { encoding: 'utf8' });
  };
  const save = async () => {
    await asZip(page, true);
    await page.getByRole('button', { name: 'Save masked copy' }).click();
    await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 180_000 });
    await expect(page.getByText(/^Your next batch keeps these replacements/)).toBeVisible();
  };
  const keep = page.getByRole('checkbox', { name: /^Keep replacements from / });
  const ask = page.getByRole('dialog');
  const choose = async (dir: string) => {
    await page.getByTestId('folder-input').setInputFiles(dir);
    await expect(page.getByRole('heading', { name: SETUP })).toBeVisible();
  };

  // the first batch: nothing kept yet, so no tick and nothing asked
  await setUp(page, a);
  await expect(keep).toHaveCount(0);
  await mask(page);
  await save();
  const first = await notes(0);
  const anna = first.replace(/^Kontakt: /, '').trim();
  expect(anna).not.toContain('anna.weber');

  // the second batch keeps them without a click: Anna keeps her replacement, Max gets a new one
  await page.goto('/?ai=off');
  await expect(keep).toBeChecked();
  await choose(b);
  await expect(keep).toBeChecked();
  await mask(page);
  await save();
  const second = await notes(1);
  expect(second.startsWith(`Kontakt: ${anna} und `)).toBe(true);
  const max = second.replace(`Kontakt: ${anna} und `, '').trim();
  expect(max).not.toContain('max.braun');
  expect(max).not.toBe(anna);

  // the tick taken off on the home page: starting asks first, and Keep uses the key a second time
  await page.goto('/?ai=off');
  await page.getByText(/^Keep replacements from /).click();
  await expect(keep).not.toBeChecked();
  await choose(a);
  await expect(keep).not.toBeChecked();
  await page.getByRole('button', { name: 'Start masking' }).click();
  await expect(ask).toContainText('Start with new replacements?');
  await ask.getByRole('button', { name: /^Keep .+ replacements$/ }).click();
  await expect(page.getByRole('heading', { name: CHECK })).toBeVisible({ timeout: 180_000 });
  await save();
  expect(await notes(2)).toBe(first);

  // the key kept now holds both batches: the restore page has it chosen already and brings back Anna and Max
  await page.goto('/?ai=off');
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Restore real names' })).toBeVisible();
  await page.getByLabel('Text with replacements').fill(`${anna} und ${max}`);
  await page.getByRole('button', { name: 'Restore names' }).click();
  await expect(page.locator('.result .result-text')).toHaveText('anna.weber@firm.de und max.braun@firm.de');

  // Start with new starts without it; closing the question leaves the set up as it was
  await page.goto('/?ai=off');
  await choose(a);
  await page.getByText(/^Keep replacements from /).click();
  await expect(page.getByText(/^Same replacements as /)).toHaveCount(0);
  await page.getByRole('button', { name: 'Start masking' }).click();
  await ask.getByRole('button', { name: 'Close' }).click();
  await expect(ask).toHaveCount(0);
  await expect(page.getByRole('heading', { name: SETUP })).toBeVisible();
  await page.getByRole('button', { name: 'Start masking' }).click();
  await ask.getByRole('button', { name: 'Start with new' }).click();
  await expect(page.getByRole('heading', { name: CHECK })).toBeVisible({ timeout: 180_000 });
  await save();
  expect(await notes(3)).not.toBe(first);
});

test('with no key kept, How to replace offers a grey box for a key file: a wrong file says so and holds the start, taking it off starts fresh', async ({ page }) => {
  const dir = join(WORK, 'key-pick');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'notes.txt'), 'Kontakt: anna.weber@firm.de\n');
  const wrong = join(WORK, 'not-a-key.antasar');
  writeFileSync(wrong, 'hello');
  await setUp(page, dir);
  const box = page.getByText('Keep replacements from an earlier batch', { exact: true });
  const start = page.getByRole('button', { name: 'Start masking' });
  await expect(box).toBeVisible();
  await expect(page.getByText('Reuse previous recovery key')).toHaveCount(0);
  await expect(start).toBeEnabled();

  await page.getByLabel('Recovery key from an earlier batch').setInputFiles(wrong);
  await expect(page.getByText('This file isn’t a key', { exact: true })).toBeVisible();
  await expect(box).toHaveCount(0);
  await expect(start).toBeDisabled();

  await page.getByText('This file isn’t a key', { exact: true }).click();
  await expect(box).toBeVisible();
  await expect(start).toBeEnabled();
});

test('on a phone the list of replacements fits the screen, and every name shows its replacement', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const input = join(WORK, 'input');
  mkdirSync(WORK, { recursive: true });
  if (!existsSync(input)) execFileSync('rsync', ['-a', '--exclude', 'ground-truth.json', `${CORPUS}/`, `${input}/`]);
  await setUp(page, input);
  await mask(page);

  await page.getByRole('button', { name: 'View all replacements' }).click();
  const names = page.getByRole('dialog', { name: 'All replacements' });
  await expect(names.locator('tbody tr').first()).toBeVisible();
  await expect(names.locator('tbody tr').first()).toContainText('[[');
  // the switch that keeps a name fits on the screen, beside the name
  const keep = (await names.getByRole('switch').first().locator('..').boundingBox())!;
  expect(keep.x + keep.width).toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');
  await expect(names).toBeHidden();

  // one button saves, at the end of the summary
  await expect(page.getByRole('button', { name: 'Save masked copy' })).toHaveCount(1);
  const save = (await page.getByRole('button', { name: 'Save masked copy' }).boundingBox())!;
  expect(save.x + save.width).toBeLessThanOrEqual(390);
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
    await setUp(page, input, { url: `/?ai=off&writers=${writers}`, hide: truth.codenames });
    await mask(page);
    // no recovery key: the done page then lets the next run start without asking
    await asZip(page, false);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save masked copy' }).click();
    zips.push(join(dir, `writers-${writers}.zip`));
    await (await download).saveAs(zips.at(-1)!);
    await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 180_000 });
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

test('the set up checks this computer before any model downloads', async ({ page }) => {
  test.skip(!existsSync(MODEL), 'the model files are not in models/');
  const fetched: string[] = [];
  page.on('request', (r) => r.method() === 'GET' && /\.onnx/.test(r.url()) && fetched.push(r.url()));
  await page.goto('/');
  await page.getByTestId('folder-input').setInputFiles(CORPUS);
  await expect(page.getByText('Checking this computer')).toBeHidden();
  // a fresh browser has no model yet: the card offers it, with its size, and downloads nothing on its own
  await expect(page.getByText('Download local AI model')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Details' }).first().click();
  const details = page.getByRole('dialog', { name: 'AI model' });
  await expect(details).toContainText(/One-time download \(\d+ MB\)/);
  // without a usable graphics card (headless Chromium has none) the processor runs it, and there is no choice to make
  const cpu = details.getByRole('radio', { name: 'CPU' });
  if (await cpu.count()) await details.getByText('CPU', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Summary' })).toContainText(/Downloads first, \d+ MB/);
  expect(fetched).toEqual([]);
});

test('the AI model loads, runs on this computer and finds a name in a sentence', async ({ page }) => {
  test.skip(!existsSync(MODEL), 'the model files are not in models/');
  await page.goto('/');
  await page.getByRole('button', { name: 'Paste text' }).click();
  // a surname no word list knows, in the middle of a sentence
  const text = 'Gestern hat Frau Okonkwo-Brandtner das Budget für Phase 2 freigegeben.';
  await page.getByLabel('Text to mask').fill(text);
  // pasted text is one more file, paste.txt: set up, scan and check as with any other
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: SETUP })).toBeVisible();
  await page.getByRole('button', { name: 'Start masking' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByText('Paused', { exact: true })).toBeVisible({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('heading', { name: CHECK })).toBeVisible({ timeout: 240_000 });
  await expect(page.getByText(/Local AI couldn’t start/)).toBeHidden();
  await page.getByRole('button', { name: 'View all replacements' }).click();
  await expect(page.getByRole('dialog', { name: 'All replacements' })).toContainText('Okonkwo');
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

test('unattended run writes a new local folder and skips a damaged file without a review pause', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('destination', { create: true }),
    });
  });
  const ai = existsSync(MODEL);
  await page.goto(ai ? '/' : '/?ai=off');
  const input = join(WORK, 'unattended');
  mkdirSync(input, { recursive: true });
  const source = 'Gestern hat Frau Okonkwo-Brandtner das Budget für Phase 2 freigegeben.\n\nContact alex@firm.de\nhttps://contoso.sharepoint.com/sites/team/Shared%20Documents?token=abcd';
  writeFileSync(join(input, 'ok.txt'), source);
  if (ai) {
    writeFileSync(join(input, 'staff.csv'), 'First Name,Last Name\nJohn,May\nAlex,Green\nAnna,Winter\nHans,Sommer\n');
    writeFileSync(join(input, 'paint.csv'), 'Color,Status,Quantity\nGreen,Green,4\nRed,Red,5\nBrown,Green,1');
    writeFileSync(join(input, 'minutes.md'), 'The review is due by May. There were 30 minutes of drive time.\n\nContact John May for the address.');
    writeFileSync(join(input, 'seasons.txt'), 'Herr Winter kommt im Sommer. Der Sommer ist heiß. Winter ist kalt. Im Sommer fahren wir weg.');
  }
  const tickets = 'Issue key,Assignee Id,Comment,Comment,Story Points,Labels\r\nOPS-77,ab12,"25/Jan/26 11:09 AM;al;Review, ""phase 1""\r\nSee OPS-78","26/Jan/26 10:10 AM;cd34;Contact test@firm.de",003,\r\n';
  writeFileSync(join(input, 'tickets.csv'), tickets);
  writeFileSync(join(input, 'key.antasar'), 'Original names');
  writeFileSync(join(input, 'broken.json'), '{"bad":');
  await page.getByTestId('folder-input').setInputFiles(input);
  const action = page.getByRole('region', { name: 'Summary' }).getByRole('button');
  await expect(action).toHaveCount(1);
  await expect(action).toHaveText('Start masking');
  await expect(page.getByRole('switch', { name: 'Save automatically' })).not.toBeChecked();
  await tick(page, 'switch', 'Save automatically');
  await expect(action).toHaveText('Mask and save');
  await expect(page.getByRole('region', { name: 'Summary' })).toContainText('destination');
  await tick(page, 'switch', 'Save automatically', false);
  await expect(action).toHaveText('Start masking');
  await tick(page, 'switch', 'Save automatically');
  await expect(action).toHaveText('Mask and save');
  await action.click();
  await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 240_000 });
  expect(readFileSync(join(input, 'ok.txt'), 'utf8')).toBe(source);
  const saved = await page.evaluate(async () => {
    const parent = await (await navigator.storage.getDirectory()).getDirectoryHandle('destination');
    const files: string[] = [];
    const read = async (d: FileSystemDirectoryHandle) => {
      for await (const h of (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        if (h.kind === 'directory') await read(h as FileSystemDirectoryHandle);
        else files.push(await (await (h as FileSystemFileHandle).getFile()).text());
      }
    };
    await read(parent);
    return files;
  });
  expect(saved).toHaveLength(ai ? 6 : 2);
  const table = saved.find((s) => s.startsWith('Issue key,'));
  expect(table).toBeDefined();
  // Independent CSV parser, including both repeated Comment columns and the final empty field.
  const cells = JSON.parse(execFileSync('python3', ['-c', 'import csv,io,json,sys; print(json.dumps(list(csv.reader(io.StringIO(sys.stdin.buffer.read().decode(),newline=""),strict=True))))'], { input: table!, encoding: 'utf8' }));
  expect(cells).toEqual([
    ['Issue key', 'Assignee Id', 'Comment', 'Comment', 'Story Points', 'Labels'],
    ['OPS-77', '[[id]]', '25/Jan/26 11:09 AM;[[id]];Review, "phase 1"\r\nSee OPS-78', expect.stringMatching(/^26\/Jan\/26 10:10 AM;\[\[id\]\];Contact .*\.example/), '003', ''],
  ]);
  const copy = saved.join('\n');
  expect(copy).toContain('.example');
  expect(copy).not.toMatch(/alex@firm\.de|contoso|token=abcd/);
  expect(copy).toContain('https://link.example/');
  if (ai) {
    expect(copy).not.toMatch(/Okonkwo|Brandtner|John May|Herr Winter|Alex,Green/);
    expect(copy).toContain('due by May. There were 30 minutes of drive time.');
    expect(copy).toContain('Der Sommer ist heiß. Winter ist kalt.');
    expect(copy).toContain('Green,Green,4');
  }
});

test('a flagged mail can be saved anyway: one file, all at once, or straight into the copy', async ({ page }) => {
  const input = join(WORK, 'flagged');
  rmSync(input, { recursive: true, force: true });
  mkdirSync(input, { recursive: true });
  // a winmail.dat cannot be masked: the check flags both mails, and they used to be left out with nothing to save
  const mail = (n: number) => `From: anna.weber@firm.de\r\nSubject: Angebot ${n}\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nBitte an anna.weber@firm.de antworten.\r\n--b\r\nContent-Type: application/ms-tnef; name="winmail.dat"\r\nContent-Transfer-Encoding: base64\r\n\r\neHg=\r\n--b--\r\n`;
  writeFileSync(join(input, 'one.eml'), mail(1));
  writeFileSync(join(input, 'two.eml'), mail(2));
  writeFileSync(join(input, 'notes.txt'), 'Kontakt: anna.weber@firm.de\n');
  const downloads: { name: string; path: string }[] = [];
  page.on('download', async (d) => {
    const path = join(WORK, `flagged-${downloads.length}-${d.suggestedFilename()}`);
    await d.saveAs(path);
    downloads.push({ name: d.suggestedFilename(), path });
  });
  const unzip = (zip: string) => JSON.parse(execFileSync('python3', ['-c', 'import json, sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(json.dumps({n: z.read(n).decode("latin-1") for n in z.namelist()}))', zip], { encoding: 'utf8' })) as Record<string, string>;

  // left out by default, and each can be saved anyway
  await setUp(page, input);
  await mask(page);
  await asZip(page, false);
  await page.getByRole('button', { name: 'Save masked copy' }).click();
  await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 180_000 });
  await expect.poll(() => downloads.length).toBe(1);
  expect(Object.keys(unzip(downloads[0]!.path)).map((n) => basename(n))).toEqual(['notes.txt']);
  await page.getByText('Reasons by file').click();
  await expect(page.getByText(/winmail\.dat/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Save anyway' }).first().click();
  await expect.poll(() => downloads.length).toBe(2);
  expect(downloads[1]!.name).toBe('one.eml');
  const single = readFileSync(downloads[1]!.path, 'latin1');
  expect(single).toContain('winmail.dat');
  expect(single).not.toContain('anna.weber@firm.de');
  await page.getByRole('button', { name: 'Save all 2 anyway (ZIP)' }).click();
  await expect.poll(() => downloads.length).toBe(3);
  const all = unzip(downloads[2]!.path);
  // each at the path it would have in the copy
  expect(Object.keys(all).sort()).toEqual(['flagged/one.eml', 'flagged/two.eml']);
  for (const text of Object.values(all)) expect(text).not.toContain('anna.weber@firm.de');

  // with the switch on, they go into the copy and the last page says so
  await setUp(page, input);
  await mask(page);
  await asZip(page, false);
  await tick(page, 'switch', 'Save flagged files too');
  await page.getByRole('button', { name: 'Save masked copy' }).click();
  await expect(page.getByRole('heading', { name: DONE })).toBeVisible({ timeout: 180_000 });
  await expect.poll(() => downloads.length).toBe(4);
  const copy = unzip(downloads[3]!.path);
  expect(Object.keys(copy).map((n) => basename(n)).sort()).toEqual(['notes.txt', 'one.eml', 'two.eml']);
  for (const text of Object.values(copy)) expect(text).not.toContain('anna.weber@firm.de');
  await expect(page.getByText('2 files saved although a check flagged them.')).toBeVisible();
});
