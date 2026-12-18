// The setup screen's preload (main/setup-wizard.js; sandboxed: CommonJS,
// only Electron's renderer modules). Under queryDesktop.setup: the page hands
// its answers to main, which checks and saves them, and hears how the
// database check goes while the app starts.
'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- a sandboxed preload can't import
const { contextBridge, ipcRenderer } = require('electron');

// main/setup-wizard.js's channels (a sandboxed preload can't import them).
const SUBMIT_CHANNEL = 'query-desktop:setup:submit';
const CHECK_CHANNEL = 'query-desktop:setup:check';

contextBridge.exposeInMainWorld(
  'queryDesktop',
  Object.freeze({
    setup: Object.freeze({
      /** @param {{ email: string; company: string }} answers */
      submit: (answers) => ipcRenderer.invoke(SUBMIT_CHANNEL, { email: String(answers.email), company: String(answers.company) }),
      /** @param {(check: unknown) => void} listener the start's database check */
      onCheck: (listener) => {
        ipcRenderer.on(CHECK_CHANNEL, (_event, check) => listener(check));
      },
    }),
  }),
);
