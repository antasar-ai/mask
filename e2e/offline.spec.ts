// The service worker: once a folder was chosen, the app's files are in the browser, so with the network off the
// page reloads, masks a folder and saves the copy, its workers and word lists included. And the page for an
// address the site does not have, and How it works at its own. With ?ai=off, so this passes with and without models/.

import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const TRAPS = join(resolve(import.meta.dirname, '..'), 'fixtures/traps');

test('with the network off, the page reloads, masks a folder and saves the copy', async ({ page, context }) => {
  await page.goto('/?ai=off');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  // past the home page, the page asks the service worker to store the rest of the app
  await page.getByTestId('folder-input').setInputFiles(TRAPS);
  await expect(page.getByRole('heading', { name: 'Configure masking' })).toBeVisible();
  const stored = () =>
    page.evaluate(async () => {
      const name = (await caches.keys()).find((k) => k.startsWith('app-'));
      return name ? (await (await caches.open(name)).keys()).length : 0;
    });
  const all = await page.evaluate(async () => {
    const sw = await (await fetch('/sw.js')).text();
    const m = JSON.parse(/\{"version".*?\]\}/.exec(sw)![0]) as { shell: string[]; rest: string[] };
    return m.shell.length + m.rest.length;
  });
  await expect.poll(stored, { timeout: 60_000 }).toBe(all);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Anonymize project files on your device' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Offline' })).toBeVisible();

  await page.getByTestId('folder-input').setInputFiles(TRAPS);
  await page.getByRole('button', { name: 'Start masking' }).click();
  await expect(page.getByRole('heading', { name: /Review before saving|No personal data found/ })).toBeVisible({ timeout: 120_000 });
  await page.getByText('One ZIP file', { exact: true }).click();
  const zip = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save masked copy' }).click();
  await expect(page.getByRole('heading', { name: 'Masked copy saved' })).toBeVisible({ timeout: 120_000 });
  expect((await zip).suggestedFilename()).toMatch(/^masked-.*\.zip$/);
  // How it works opens at its own address offline too
  await page.goto('/how-it-works');
  await expect(page.getByRole('heading', { name: 'What happens to your files' })).toBeVisible();
  await context.setOffline(false);
});

test('an address the site does not have shows the not-found page', async ({ page }) => {
  await page.goto('/404.html');
  await expect(page.getByRole('heading', { name: 'This page doesn’t exist' })).toBeVisible();
  await page.getByRole('link', { name: 'Open Antasar Mask' }).click();
  await expect(page.getByRole('heading', { name: 'Anonymize project files on your device' })).toBeVisible();
});

test('How it works opens at its own address, from the link below the slider and typed in', async ({ page }) => {
  await page.goto('/?ai=off');
  await page.getByRole('button', { name: 'How it works and what to expect' }).click();
  await expect(page.getByRole('heading', { name: 'What happens to your files' })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/how-it-works');
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Anonymize project files on your device' })).toBeVisible();

  const res = await page.goto('/how-it-works');
  expect(res?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'What happens to your files' })).toBeVisible();
  await page.getByRole('button', { name: 'Mask files' }).click();
  await expect(page.getByRole('heading', { name: 'Anonymize project files on your device' })).toBeVisible();
});
