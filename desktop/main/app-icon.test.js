import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ app: { dock: { setIcon: vi.fn() }, setAboutPanelOptions: vi.fn() } }));
vi.mock('electron', () => ({ app: electron.app }));

const { appIconPath, setUpAppIcon, windowIcon } = await import('./app-icon.js');

describe('the app icon', () => {
  it("uses macOS's icon grid there and the full-bleed icon elsewhere, both shipped", () => {
    expect(appIconPath('darwin')).toMatch(/assets[\\/]icon-macos\.png$/);
    expect(appIconPath('win32')).toMatch(/assets[\\/]icon\.png$/);
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) expect(existsSync(appIconPath(platform))).toBe(true);
  });

  it('goes on each window except on macOS', () => {
    expect(windowIcon('darwin')).toEqual({});
    expect(windowIcon('linux')).toEqual({ icon: appIconPath('linux') });
  });

  it('sets the Dock icon on macOS and the About panel elsewhere', () => {
    setUpAppIcon('darwin');
    expect(electron.app.dock.setIcon).toHaveBeenCalledWith(appIconPath('darwin'));
    expect(electron.app.setAboutPanelOptions).not.toHaveBeenCalled();
    setUpAppIcon('win32');
    expect(electron.app.setAboutPanelOptions).toHaveBeenCalledWith({ iconPath: appIconPath('win32') });
  });
});
