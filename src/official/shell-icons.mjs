import { nativeTheme, Tray } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const branding = fileURLToPath(new URL('../../assets/branding/workpai/', import.meta.url));

export function shellIcon() {
  if (process.platform !== 'win32') return join(branding, 'WorkPai-App.png');
  // Windows can use different themes for apps and the taskbar.
  const theme = nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'Dark' : 'Light';
  return join(branding, `WorkPai-Shell-${theme}.ico`);
}

export function createShellTray(window) {
  let icon = shellIcon();
  const tray = new Tray(icon);
  if (process.platform !== 'win32') return tray;

  function refreshIcon() {
    const next = shellIcon();
    if (next === icon) return;
    window.setIcon(next);
    tray.setImage(next);
    icon = next;
  }

  window.setIcon(icon);
  nativeTheme.on('updated', refreshIcon);
  window.once('closed', () => nativeTheme.off('updated', refreshIcon));
  return tray;
}
