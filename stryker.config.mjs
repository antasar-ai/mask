// Code mutation testing of the safety net: the leak sweep, the matcher, the masker and the restore file.
// Run with `pnpm mutate:code`; it is slow, so CI does not run it.
export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: { configFile: 'vitest.stryker.config.ts' },
  mutate: [
    'packages/core/src/sweep.ts',
    'packages/core/src/text/matcher.ts',
    'packages/core/src/mask.ts',
    'packages/core/src/mask-shapes.ts',
    'packages/core/src/restore.ts',
    'packages/core/src/detect/patterns.ts',
  ],
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'html'],
  htmlReporter: { fileName: 'test-results/mutation/index.html' },
  tempDirName: 'test-results/.stryker-tmp',
  incremental: false,
  timeoutMS: 60000,
};
