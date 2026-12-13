import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { WorkerError } from './errors.mjs';

// The SDK stores a UUID transcript and a same-name directory of subagent data.
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

async function entry(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function verify(path, directory) {
  const item = await entry(path);
  if (!item) return false;
  if (!(directory ? item.isDirectory() : item.isFile() && item.nlink === 1) || relative(path, await realpath(path)) !== '') {
    throw new WorkerError('无法验证执行记录的存储路径，已保留删除记录。', 409);
  }
  return true;
}

export async function deleteClaudeHistory(configDir, sessionIds) {
  if (!sessionIds.size) return;
  const config = await realpath(configDir);
  if (relative(configDir, config) !== '') throw new WorkerError('无法验证运行时配置目录。', 409);
  const ids = new Set([...sessionIds].map(id => {
    if (typeof id !== 'string' || !uuid.test(id)) throw new WorkerError('执行会话标识无效。', 409);
    return id.toLowerCase();
  }));
  const targets = [];
  const projects = join(config, 'projects');

  if (await verify(projects, true)) {
    for (const project of await readdir(projects, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const path = join(projects, project.name);
      if (!await verify(path, true)) continue;
      for (const name of await readdir(path)) {
        const file = name.toLowerCase().endsWith('.jsonl');
        if (ids.has((file ? name.slice(0, -6) : name).toLowerCase())) targets.push([join(path, name), !file]);
      }
    }
  }
  const env = join(config, 'session-env');
  if (await verify(env, true)) {
    for (const name of await readdir(env)) {
      if (ids.has(name.toLowerCase())) targets.push([join(env, name), true]);
    }
  }
  for (const [path, directory] of targets) await verify(path, directory);
  for (const [path, directory] of targets) await rm(path, { recursive: directory, force: true, maxRetries: 3 });
}
