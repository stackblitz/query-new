import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Not server/: the assembled Next build has its own files.
    include: ['{bin,main,preload,scripts}/**/*.test.js'],
  },
});
