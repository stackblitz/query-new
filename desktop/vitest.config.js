import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Not server/: the assembled Next build has its own files. e2e/'s *.e2e.js
    // start the app itself (vitest.e2e.config.js); its *.test.js are its tools' own.
    include: ['{bin,e2e,main,preload,scripts}/**/*.test.js'],
  },
});
