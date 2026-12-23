import { app } from 'electron';

if (process.platform === 'win32') {
  app.setAppUserModelId(app.isPackaged ? 'com.workpai.desktop' : 'com.workpai.desktop.development');
}

if (!app.isPackaged && process.argv.includes('--classic-ui')) await import('./desktop/main.mjs');
else {
  const { startOfficialDesktop } = await import('./official/desktop.mjs');
  startOfficialDesktop();
}
