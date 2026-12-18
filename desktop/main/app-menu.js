import { Menu } from 'electron';

/**
 * The app menu: Electron's default menus, by role, plus two items of the
 * shell's own. The updates item (updates-ui.js) sits where each platform
 * keeps it: the app menu on macOS, Help elsewhere. It reads "Update to
 * <version>…" once a check found one (updateMenuItem), so the menu, not only
 * a dialog seen once, says there is one. Show Data Folder opens the folder
 * that holds everything the app keeps (README.md, "Where your data lives").
 */

export const CHECK_FOR_UPDATES_LABEL = 'Check for Updates…';
export const SHOW_DATA_FOLDER_LABEL = 'Show Data Folder';

/**
 * The updates item for a state: install what was found (or, when the app
 * can't, the dialog with the command), else check.
 * @param {import('./updates.js').UpdateState} state
 * @param {{ check: () => void; install: () => void }} actions
 * @returns {Electron.MenuItemConstructorOptions}
 */
export function updateMenuItem(state, { check, install }) {
  if (state.status === 'available' && state.latest) return { label: `Update to ${state.latest}…`, click: () => (state.canInstall ? install() : check()) };
  return { label: CHECK_FOR_UPDATES_LABEL, click: () => check() };
}

/**
 * @param {{ platform: NodeJS.Platform; update: Electron.MenuItemConstructorOptions; showDataFolder: () => void }} options
 *   update: updateMenuItem's
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
export function appMenuTemplate({ platform, update, showDataFolder }) {
  const mac = platform === 'darwin';
  /** @type {Electron.MenuItemConstructorOptions} */
  const dataFolder = { label: SHOW_DATA_FOLDER_LABEL, click: () => showDataFolder() };
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const appMenu = mac
    ? [
        {
          label: 'Query',
          submenu: [
            { role: 'about' },
            update,
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
      ]
    : [];
  return [
    ...appMenu,
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: mac ? [dataFolder] : [update, dataFolder] },
  ];
}

/** @param {{ update: Electron.MenuItemConstructorOptions; showDataFolder: () => void; platform?: NodeJS.Platform }} options */
export function setUpAppMenu({ update, showDataFolder, platform = process.platform }) {
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate({ platform, update, showDataFolder })));
}
