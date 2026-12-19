// End-to-end test of the web app in Chromium against the production build.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  timeout: 300_000,
  workers: 1,
  use: { baseURL: 'http://localhost:4174', acceptDownloads: true },
  webServer: {
    command: 'pnpm --filter @antasar/mask-web exec vite build --mode e2e --outDir ../../.out/e2e/dist --emptyOutDir && pnpm --filter @antasar/mask-web exec vite preview --outDir ../../.out/e2e/dist --port 4174 --strictPort',
    url: 'http://localhost:4174',
    timeout: 180_000,
    reuseExistingServer: false,
  },
});
