import { chromium } from '@playwright/test';
const browser = await chromium.launch();
const page = await browser.newPage();
const t0 = Date.now();
const log = (m) => console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', m);
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') log('console ' + m.type() + ': ' + m.text().slice(0, 200)); });
page.on('pageerror', (e) => log('pageerror ' + e.message));
await page.goto('http://localhost:5181/');
log('iso ' + (await page.evaluate(() => crossOriginIsolated)));
await page.getByTestId('folder-input').setInputFiles(process.argv[2]);
await page.waitForTimeout(1500);
await page.screenshot({ path: process.argv[3] + '/setup.png' });
await page.getByRole('button', { name: 'Start scan' }).click();
log('scan started');
let last = '';
for (let i = 0; i < 600; i++) {
  const t = (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
  if (t !== last) { log(t); last = t; }
  if (/Check a few files|Skip the rest|What changes|went wrong|failed/i.test(t)) break;
  await page.waitForTimeout(1000);
}
await page.screenshot({ path: process.argv[3] + '/after.png' });
await browser.close();
