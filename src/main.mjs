import { app } from 'electron';

if (!app.isPackaged && process.argv.includes('--classic-ui')) await import('./desktop/main.mjs');
else {
  const { startOfficialDesktop } = await import('./official/desktop.mjs');
  startOfficialDesktop();
}
