import { describe, expect, it, vi } from 'vitest';

const menu = vi.hoisted(() => ({ buildFromTemplate: vi.fn((/** @type {unknown} */ template) => ({ built: template })), setApplicationMenu: vi.fn() }));
vi.mock('electron', () => ({ Menu: menu }));

const { CHECK_FOR_UPDATES_LABEL, SHOW_DATA_FOLDER_LABEL, appMenuTemplate, setUpAppMenu, updateMenuItem } = await import('./app-menu.js');

/** @type {import('./updates.js').UpdateState} */
const idle = { status: 'idle', current: '0.1.0', latest: null, canInstall: false, command: null, message: null, checkedAt: null };

/** @param {Electron.MenuItemConstructorOptions[]} template */
const labels = (template) => template.map((menu) => menu.label ?? menu.role);
/** @param {Electron.MenuItemConstructorOptions | undefined} menu */
const items = (menu) => /** @type {Electron.MenuItemConstructorOptions[]} */ (menu?.submenu ?? []).map((item) => item.label ?? item.role ?? item.type);

describe('updateMenuItem', () => {
  it('checks until a check finds a version, then names it and installs it', () => {
    const actions = { check: vi.fn(), install: vi.fn() };
    const check = updateMenuItem(idle, actions);
    expect(check.label).toBe(CHECK_FOR_UPDATES_LABEL);
    /** @type {() => void} */ (check.click)();
    expect(actions.check).toHaveBeenCalledTimes(1);

    const update = updateMenuItem({ ...idle, status: 'available', latest: '0.2.0', canInstall: true }, actions);
    expect(update.label).toBe('Update to 0.2.0…');
    /** @type {() => void} */ (update.click)();
    expect(actions.install).toHaveBeenCalledTimes(1);
  });

  it("shows the command through the check's dialog when the app can't install it", () => {
    const actions = { check: vi.fn(), install: vi.fn() };
    const update = updateMenuItem({ ...idle, status: 'available', latest: '0.2.0', canInstall: false, command: 'npm i -g x' }, actions);
    /** @type {() => void} */ (update.click)();
    expect(actions.install).not.toHaveBeenCalled();
    expect(actions.check).toHaveBeenCalledTimes(1);
  });
});

describe('appMenuTemplate', () => {
  const update = { label: CHECK_FOR_UPDATES_LABEL };
  const showDataFolder = vi.fn();

  it('puts updates in the app menu on macOS, and the data folder under Help', () => {
    const template = appMenuTemplate({ platform: 'darwin', update, showDataFolder });
    expect(labels(template)).toEqual(['Query', 'fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
    expect(items(template[0])).toContain(CHECK_FOR_UPDATES_LABEL);
    expect(items(template.at(-1))).toEqual([SHOW_DATA_FOLDER_LABEL]);
  });

  it('puts both under Help elsewhere', () => {
    for (const platform of /** @type {const} */ (['win32', 'linux'])) {
      const template = appMenuTemplate({ platform, update, showDataFolder });
      expect(labels(template)).toEqual(['fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'help']);
      expect(items(template.at(-1))).toEqual([CHECK_FOR_UPDATES_LABEL, SHOW_DATA_FOLDER_LABEL]);
    }
  });

  it('opens the data folder', () => {
    const help = appMenuTemplate({ platform: 'linux', update, showDataFolder }).at(-1);
    const item = /** @type {Electron.MenuItemConstructorOptions[]} */ (help?.submenu).find((entry) => entry.label === SHOW_DATA_FOLDER_LABEL);
    /** @type {() => void} */ (item?.click)();
    expect(showDataFolder).toHaveBeenCalledTimes(1);
  });
});

describe('setUpAppMenu', () => {
  it("makes the template for this platform the app's menu", () => {
    const update = updateMenuItem(idle, { check: () => {}, install: () => {} });
    const showDataFolder = vi.fn();
    setUpAppMenu({ update, showDataFolder, platform: 'linux' });
    const [template] = /** @type {[Electron.MenuItemConstructorOptions[]]} */ (menu.buildFromTemplate.mock.calls[0]);
    expect(labels(template)).toEqual(labels(appMenuTemplate({ platform: 'linux', update, showDataFolder })));
    expect(menu.setApplicationMenu).toHaveBeenCalledWith({ built: template });
    // Show Data Folder is wired to what it was given.
    const help = /** @type {Electron.MenuItemConstructorOptions[]} */ (template.at(-1)?.submenu);
    /** @type {any} */ (help.find((item) => item.label === SHOW_DATA_FOLDER_LABEL))?.click();
    expect(showDataFolder).toHaveBeenCalledOnce();
  });
});
