import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stampExecutable } from './brand.mjs';

// This entry point runs as a bundled CommonJS script under resources/app.
const { productName, version } = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8'));
const exe = join(__dirname, '..', '..', productName + '.exe');
const icon = join(__dirname, 'assets/branding/workpai/WorkPai-App.ico');
stampExecutable(exe, icon, productName, version).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
