import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import electronPackage from 'electron/package.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const developmentName = 'WorkPai Dev';

function launch(executable) {
  const desktop = spawn(executable, ['.', ...process.argv.slice(2)], {
    cwd: root,
    env: {
      ...process.env,
      WORKPAI_DEVELOPMENT: '1',
      WORKPAI_NODE_PATH: process.env.WORKPAI_NODE_PATH || process.execPath,
    },
    stdio: 'inherit',
  });
  return new Promise((resolve, reject) => {
    desktop.on('error', reject);
    desktop.on('exit', code => resolve(code ?? 1));
  });
}

// Electron registers its Windows notification shortcut using the executable's
// ProductName, independently of BrowserWindow.icon and app.getName().
export async function developmentExecutable(local = process.env.LOCALAPPDATA, project = root) {
  if (process.platform !== 'win32' || !local) return electron;
  const distribution = dirname(resolve(electron));
  const versionFile = join(distribution, 'version');
  // An override may supply a matching runtime without its version file.
  const version = existsSync(versionFile) ? (await readFile(versionFile, 'utf8')).trim() : electronPackage.version;
  if (!/^v?\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/i.test(version)) throw new Error('Electron 版本无效。');
  const icon = join(project, 'assets/branding/workpai/WorkPai-App.ico');
  const entry = await readFile(new URL('./desktop-entry.mjs', import.meta.url));
  const manifest = JSON.stringify({
    name: 'workpai', productName: 'WorkPai', main: 'entry.mjs', project: resolve(project), node: process.execPath,
  });
  const revision = createHash('sha256').update(developmentName).update(resolve(electron))
    .update(await readFile(icon)).update(entry).update(manifest)
    .digest('hex').slice(0, 12);
  const parent = join(local, 'workpai', 'dev-electron');
  const directory = join(parent, `${process.arch}-${version}-${revision}`);
  const executable = join(directory, basename(electron));
  if (existsSync(executable)) return executable;
  const { stampExecutable } = await import('./installer/brand.mjs');
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, 'staging-'));
  try {
    // The checkout supplies the application, even if an override bundles one.
    const resources = join(distribution, 'resources');
    await cp(distribution, staging, {
      recursive: true,
      filter: path => path !== join(resources, 'app') && path !== join(resources, 'app.asar'),
    });
    await stampExecutable(join(staging, basename(electron)), icon, developmentName, version.replace(/^v/, ''));
    const app = join(staging, 'resources', 'app');
    await mkdir(app, { recursive: true });
    await writeFile(join(app, 'package.json'), manifest);
    await writeFile(join(app, 'entry.mjs'), entry);
    await rename(staging, directory).catch(error => {
      if (!existsSync(executable)) throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return executable;
}

if (import.meta.main) {
  try {
    process.exitCode = await launch(await developmentExecutable());
  } catch (error) {
    console.error(`无法启动 Electron。${error.message}`);
    process.exitCode = 1;
  }
}
