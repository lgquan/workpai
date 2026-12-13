/**
 * binaries.js — 找 ffmpeg 在哪。
 *
 * ffmpeg 优先级：
 *   1. WORKPAI_FFMPEG_PATH / FFMPEG_PATH 环境变量
 *   2. WORKPAI_FFMPEG_DIR
 *   3. $DSH_HOME/tools/ffmpeg/bin/ffmpeg
 *   4. $DSH_HOME/bin/ffmpeg
 *   5. 裸 `ffmpeg`（PATH）
 */

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exe = (platform: string) => (platform === 'win32' ? '.exe' : '');
const require = createRequire(import.meta.url);
const runFile = promisify(execFile);
const electronInstalls = new Map<string, Promise<void>>();

export async function resolveNativeElectron({ env = process.env, pluginRoot }: {
  env?: NodeJS.ProcessEnv;
  pluginRoot: string;
}) {
  const configured = env.WORKPAI_SCREEN_VOICE_REALTIME_ELECTRON?.trim();
  if (configured) {
    const executable = resolve(pluginRoot, configured);
    if (statSync(executable, { throwIfNoEntry: false })?.isFile()) return executable;
    throw new Error(`WORKPAI_SCREEN_VOICE_REALTIME_ELECTRON 指定的可执行文件不存在：${executable}`);
  }
  if (process.platform !== 'win32') throw new Error('此插件的通话窗口需要 Windows');

  let electronRoot: string;
  try {
    electronRoot = dirname(require.resolve('electron/package.json'));
  } catch {
    throw new Error('未找到 Electron 依赖，请重新安装 voice 插件');
  }
  const executable = join(electronRoot, 'dist', 'electron.exe');
  const installed = () => existsSync(join(electronRoot, 'path.txt')) && existsSync(executable);
  if (installed()) return executable;

  let install = electronInstalls.get(electronRoot);
  if (!install) {
    const installerEnv: NodeJS.ProcessEnv = {
      ...env,
      ELECTRON_INSTALL_PLATFORM: process.platform,
      ELECTRON_INSTALL_ARCH: process.arch,
    };
    delete installerEnv.ELECTRON_OVERRIDE_DIST_PATH;
    install = runFile(process.execPath, [join(electronRoot, 'install.js')], {
      env: installerEnv,
      windowsHide: true,
    }).then(() => {
      if (!installed()) throw new Error('缺少 Electron 可执行文件');
    }).catch(() => {
      throw new Error('无法自动安装 Electron 通话窗口，请检查网络后重试');
    }).finally(() => {
      electronInstalls.delete(electronRoot);
    });
    electronInstalls.set(electronRoot, install);
  }
  await install;
  return executable;
}

export function dshHome(env = process.env) {
  return env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
}

export function resolveFfmpeg({ env = process.env, platform = process.platform } = {}) {
  const name = `ffmpeg${exe(platform)}`;
  const explicit = env.WORKPAI_FFMPEG_PATH || env.FFMPEG_PATH || '';
  if (explicit) return { path: explicit, source: 'env' };
  const dir = env.WORKPAI_FFMPEG_DIR;
  if (dir) return { path: join(dir, name), source: 'WORKPAI_FFMPEG_DIR' };
  const home = dshHome(env);
  const candidates = [
    join(home, 'tools', 'ffmpeg', 'bin', name),
    join(home, 'bin', name),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return { path, source: path };
  }
  return { path: name, source: 'PATH' };
}
