import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const windowsBreakpoint = 0x80000003;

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

async function localDistribution() {
  const { LOCALAPPDATA: local, ELECTRON_OVERRIDE_DIST_PATH: override } = process.env;
  if (process.platform !== 'win32' || !local || override ||
      parse(electron).root.toLowerCase() === parse(local).root.toLowerCase()) return undefined;

  const version = (await readFile(join(dirname(electron), 'version'), 'utf8')).trim();
  if (!/^v?\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/i.test(version)) return undefined;
  return join(local, 'workpai', 'dev-electron', `${process.arch}-${version}`);
}

async function cacheDistribution(directory, executable) {
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, 'staging-'));
  try {
    await cp(dirname(electron), staging, { recursive: true });
    await rename(staging, directory).catch(error => {
      if (!existsSync(executable)) throw error;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

try {
  const cache = await localDistribution();
  const cached = cache && join(cache, basename(electron));
  if (cached && existsSync(cached)) {
    process.exitCode = await launch(cached);
  } else {
    process.exitCode = await launch(electron);
    if (cached && (process.exitCode >>> 0) === windowsBreakpoint) {
      console.log('Electron 在项目盘启动失败，正在将同版本运行文件复制到本机用户缓存后重试。');
      await cacheDistribution(cache, cached);
      process.exitCode = await launch(cached);
    }
  }
} catch (error) {
  console.error(`无法启动 Electron。${error.message}`);
  process.exitCode = 1;
}
