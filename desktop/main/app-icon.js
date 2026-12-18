import { app } from 'electron';
import { fileURLToPath } from 'node:url';

/**
 * The app's icon: the Query wordmark on a black rounded square
 * (assets/icon*.png). Installed from npm, the app
 * runs Electron's own binary and bundle, so nothing shows it unless the app
 * sets it: the Dock on macOS (which the About panel follows), each window and
 * the About panel elsewhere.
 * @param {NodeJS.Platform} platform
 */
export function appIconPath(platform = process.platform) {
  return fileURLToPath(new URL(platform === 'darwin' ? '../assets/icon-macos.png' : '../assets/icon.png', import.meta.url));
}

/**
 * BrowserWindow options for the icon. macOS windows have none of their own.
 * @param {NodeJS.Platform} platform
 * @returns {{ icon?: string }}
 */
export function windowIcon(platform = process.platform) {
  return platform === 'darwin' ? {} : { icon: appIconPath(platform) };
}

/** Once the app is ready. @param {NodeJS.Platform} platform */
export function setUpAppIcon(platform = process.platform) {
  if (platform === 'darwin') app.dock?.setIcon(appIconPath(platform));
  else app.setAboutPanelOptions({ iconPath: appIconPath(platform) });
}
