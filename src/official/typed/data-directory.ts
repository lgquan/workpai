import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function officialDataDirectory() {
  const override = process.env.WORKPAI_DATA_DIR;
  return override ? resolve(override, 'official-desktop') : join(homedir(), '.workpai');
}

export function workerDataDirectory(dataRoot: string) {
  return join(dataRoot, 'workers');
}

async function exists(path: string) {
  return lstat(path).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

export async function prepareStartupMarker(dataRoot: string, name: string) {
  const directory = join(dataRoot, 'startup');
  const path = join(directory, name);
  const legacy = join(dataRoot, name);
  await mkdir(directory, { recursive: true });
  if (await exists(legacy)) {
    if (await exists(path)) await rm(legacy, { force: true });
    else await rename(legacy, path);
  }
  return { path, completed: await exists(path) };
}

export async function prepareWorkerDataDirectory(dataRoot: string) {
  const directory = workerDataDirectory(dataRoot);
  const legacy = join(dataRoot, 'experts');
  if (!await exists(legacy)) return directory;
  if (await exists(directory)) {
    if (!await exists(legacy)) return directory;
    throw new Error(`无法迁移 Worker 数据。两个目录均已存在：${legacy} 和 ${directory}。`);
  }
  try {
    await rename(legacy, directory);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error) || error.code !== 'ENOENT' || !await exists(directory) || await exists(legacy)) throw error;
  }
  return directory;
}
