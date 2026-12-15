import { lstat, opendir, realpath, statfs } from 'node:fs/promises';
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { contains, usablePath } from './worker/workspace-path.mjs';

const sortNames = new Intl.Collator('zh-CN', { numeric: true });
const pageSize = 20;
const scanLimit = 10000;
const directoryLimit = 256;
const maxDepth = 4;
const windows = process.platform === 'win32';
const hiddenOrSystemOrReparse = 0x02 | 0x04 | 0x400;

async function windowsApi() {
  const { default: koffi } = await import('koffi');
  const kernel = koffi.load('kernel32.dll');
  return {
    drives: kernel.func('uint32_t __stdcall GetLogicalDrives(void)'),
    driveType: promisify(kernel.func('uint32_t __stdcall GetDriveTypeW(str16)').async),
    attributes: promisify(kernel.func('uint32_t __stdcall GetFileAttributesW(str16)').async),
  };
}

async function localDrive(api, root) {
  // Removable, fixed and RAM disks only. Do not probe mapped network drives.
  return !api || [2, 3, 6].includes(await api.driveType(root));
}

async function drives(api) {
  const mask = api?.drives();
  const roots = api ? Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (letter, i) => mask & (1 << i) ? letter + ':\\' : null).filter(Boolean) : ['/'];
  const disks = await Promise.all(roots.map(async path => {
    if (!await localDrive(api, path)) return;
    const stats = await statfs(path).catch(() => null);
    if (stats) return { path, name: path, type: 'directory', totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
  }));
  return { entries: disks.filter(Boolean).map((entry, i) => ({ number: i + 1, ...entry })) };
}

async function visible(api, path, dataRoot) {
  if (basename(path).startsWith('.') || contains(dataRoot, path)) return false;
  if (!api) return true;
  return (await api.attributes(path) & hiddenOrSystemOrReparse) === 0;
}

async function inspect(api, path, dataRoot) {
  const { root } = parse(path);
  if (!await localDrive(api, root) || contains(dataRoot, path)) throw new Error('请选择可见的本地磁盘或目录。');
  let current = root;
  let stats = await lstat(root);
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    stats = await lstat(current);
    if (stats.isSymbolicLink() || !await visible(api, current, dataRoot)) throw new Error('请选择可见的实际路径。');
  }
  if ((!stats.isDirectory() && !stats.isFile()) || relative(path, await realpath(path))) throw new Error('请使用实际目录或文件路径。');
  return stats;
}

async function scan(api, dataRoot, path, { action, query, type = 'directory', offset = 0 }, check) {
  const search = action === 'search';
  const needle = search ? query.trim().toLowerCase() : '';
  const pending = [{ path, depth: 1 }];
  const matches = [];
  let visited = 0;
  let partial = false;
  for (const directory of pending) {
    check();
    if (visited >= scanLimit) {
      partial = true;
      break;
    }
    try {
      if (directory.path !== path) await inspect(api, directory.path, dataRoot);
      const stream = await opendir(directory.path);
      for await (const entry of stream) {
        check();
        if (++visited > scanLimit) {
          partial = true;
          break;
        }
        if (!entry.isDirectory() && !entry.isFile()) continue;
        const kind = entry.isDirectory() ? 'directory' : 'file';
        const match = (type === 'all' || type === kind) && entry.name.toLowerCase().includes(needle);
        if (!match && !(search && entry.isDirectory())) continue;
        const child = join(directory.path, entry.name);
        if (!usablePath(child) || !await visible(api, child, dataRoot)) continue;
        if (match) matches.push({ name: entry.name, path: child, type: kind });
        if (search && entry.isDirectory()) {
          if (directory.depth < maxDepth && pending.length < directoryLimit) pending.push({ path: child, depth: directory.depth + 1 });
          else partial = true;
        }
      }
    } catch (error) {
      check();
      if (directory.path === path) throw error;
      partial = true;
    }
  }
  matches.sort((a, b) => a.type.localeCompare(b.type) || sortNames.compare(a.path, b.path));
  const entries = matches.slice(offset, offset + pageSize).map((entry, i) => ({ number: i + 1, ...entry }));
  return { path, entries, partial, nextOffset: offset + pageSize < matches.length ? offset + pageSize : null };
}

export function createLocalBrowser(dataRoot) {
  let native;
  return async function browse(input, check) {
    check();
    const api = windows ? await (native ??= windowsApi()) : undefined;
    if (input.action === 'drives') return drives(api);
    if (!input.path || !isAbsolute(input.path) || !usablePath(input.path) || input.path.split(/[\\/]/u).includes('..')) {
      throw new Error('请提供本机绝对路径。');
    }
    if (input.action === 'search' && !input.query?.trim()) throw new Error('请给出要搜索的名称。');
    const path = resolve(input.path);
    try {
      const stats = await inspect(api, path, dataRoot);
      check();
      if (input.action === 'info') return { path, exists: true, type: stats.isDirectory() ? 'directory' : 'file',
        ...(stats.isFile() && { sizeBytes: stats.size }), modifiedAt: stats.mtime.toISOString() };
      if (!stats.isDirectory()) throw new Error('请指定目录。');
      return await scan(api, dataRoot, path, input, check);
    } catch (error) {
      check();
      if (error.code === 'ENOENT' && input.action === 'info') return { path, exists: false };
      if (error.code) throw new Error('路径不存在或无法访问，请核对后重试。');
      throw error;
    }
  };
}
