import { defineConfig } from 'vitest/config';

// The end-to-end tests (e2e/desktop.e2e.js): they start the real app, one start at a time.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.e2e.js'],
    testTimeout: 600_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    // Each test builds on the one before: after a failure the rest say nothing new.
    bail: 1,
  },
});
