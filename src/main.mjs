import { app } from 'electron';

if (process.platform === 'win32') {
  // Previous development builds registered Electron.lnk under .development.
  app.setAppUserModelId(app.isPackaged ? 'com.workpai.desktop' : 'com.workpai.desktop.dev');
}

if (!app.isPackaged && process.argv.includes('--classic-ui')) await import('./desktop/main.mjs');
else {
  const { startOfficialDesktop } = await import('./official/desktop.mjs');
  startOfficialDesktop();
}
