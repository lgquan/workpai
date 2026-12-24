import { Tray } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const branding = fileURLToPath(new URL('../../../assets/branding/workpai/', import.meta.url));

export function shellIcon() {
  return join(branding, process.platform === 'win32' ? 'WorkPai-App.ico' : 'WorkPai-App.png');
}

export function createShellTray(window: Pick<Electron.BrowserWindow, 'setIcon'>) {
  const icon = shellIcon();
  if (process.platform === 'win32') window.setIcon(icon);
  return new Tray(icon);
}
