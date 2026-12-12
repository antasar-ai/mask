import { defineConfig } from 'vitest/config';

// the core tests only: they are what guards the files Stryker mutates
export default defineConfig({
  test: {
    include: ['packages/core/src/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
