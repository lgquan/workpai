import { lstat, opendir, readFile, realpath, statfs } from 'node:fs/promises';
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { contains, usablePath } from './worker/workspace-path.mjs';

const sortNames = new Intl.Collator('zh-CN', { numeric: true });
const pageSize = 20;
const scanLimit = 10000;
const directoryLimit = 256;
const maxDepth = 4;
const resultTtlMs = 30_000;
const resultCacheLimit = 6;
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

function extensionOf(name, type) {
  if (type !== 'file') return '';
  const extension = /\.[^.]+$/u.exec(name)?.[0].toLowerCase();
  return extension && extension.length <= 16 ? extension : '(无扩展名)';
}

function sortEntries(entries, sortBy, order) {
  const direction = order === 'desc' ? -1 : 1;
  entries.sort((a, b) => {
    let comparison = 0;
    if (sortBy === 'modified') comparison = Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt);
    else if (sortBy === 'size') comparison = (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0);
    else comparison = sortNames.compare(a.name, b.name);
    return direction * (comparison || sortNames.compare(a.path, b.path));
  });
}

function effectiveType(input) {
  return input.type ?? (input.extension ? 'file' : input.action === 'list' ? 'directory' : 'directory');
}

function snapshotKey(path, input) {
  return JSON.stringify([path, input.action, input.query?.trim().toLocaleLowerCase(), effectiveType(input),
    input.extension?.toLocaleLowerCase(), input.modifiedWithinDays, input.sortBy ?? 'name', input.order ?? 'asc']);
}

function summarize(entries, visited, partial) {
  const extensions = new Map();
  let files = 0;
  let directories = 0;
  for (const entry of entries) {
    if (entry.type === 'directory') directories++;
    else {
      files++;
      const extension = extensionOf(entry.name, entry.type);
      extensions.set(extension, (extensions.get(extension) ?? 0) + 1);
    }
  }
  const rankedExtensions = [...extensions].sort((a, b) => b[1] - a[1] || sortNames.compare(a[0], b[0]));
  return {
    scannedEntries: visited,
    matchingEntries: entries.length,
    files,
    directories,
    extensions: rankedExtensions.slice(0, 12).map(([extension, count]) => ({ extension, count })),
    otherExtensionKinds: Math.max(0, rankedExtensions.length - 12),
    complete: !partial,
  };
}

async function scan(api, dataRoot, path, input, check) {
  const search = input.action === 'search';
  const needle = input.query?.trim().toLocaleLowerCase() ?? '';
  const extension = input.extension?.trim().toLocaleLowerCase().replace(/^\./u, '');
  const cutoff = input.modifiedWithinDays === undefined ? undefined : Date.now() - input.modifiedWithinDays * 86_400_000;
  const pending = [{ path, depth: 1 }];
  const matches = [];
  let visited = 0;
  let visibleVisited = 0;
  let partial = false;
  for (const directory of pending) {
    check();
    try {
      if (directory.path !== path) await inspect(api, directory.path, dataRoot);
      const stream = await opendir(directory.path);
      for await (const entry of stream) {
        check();
        if (visited >= scanLimit) {
          partial = true;
          break;
        }
        visited++;
        if (!entry.isDirectory() && !entry.isFile()) continue;
        const kind = entry.isDirectory() ? 'directory' : 'file';
        const child = join(directory.path, entry.name);
        if (!usablePath(child) || !await visible(api, child, dataRoot)) continue;
        visibleVisited++;
        const nameMatches = !needle || entry.name.toLocaleLowerCase().includes(needle);
        const extensionMatches = !extension || extensionOf(entry.name, kind) === '.' + extension;
        const selectedType = effectiveType(input);
        const typeMatches = selectedType === 'all' || selectedType === kind;
        let stats;
        if (cutoff !== undefined || input.sortBy === 'modified' || input.sortBy === 'size') {
          try {
            stats = await lstat(child);
          } catch (error) {
            check();
            partial = true;
            continue;
          }
        }
        const timeMatches = cutoff === undefined || stats.mtimeMs >= cutoff;
        if (typeMatches && nameMatches && extensionMatches && timeMatches) {
          matches.push({ name: entry.name, path: child, type: kind,
            ...(stats && { modifiedAt: stats.mtime.toISOString(), ...(kind === 'file' && { sizeBytes: stats.size }) }) });
        }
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
    if (visited >= scanLimit) {
      partial = true;
      break;
    }
  }
  if (input.sortBy && input.sortBy !== 'name') sortEntries(matches, input.sortBy, input.order);
  else matches.sort((a, b) => a.type.localeCompare(b.type) || sortNames.compare(a.path, b.path));
  return { path, matches, partial, summary: summarize(matches, visibleVisited, partial) };
}

function page(snapshot, offset) {
  const entries = snapshot.matches.slice(offset, offset + pageSize).map((entry, index) => ({ number: offset + index + 1, ...entry }));
  const nextOffset = offset + entries.length < snapshot.matches.length ? offset + entries.length : null;
  return { path: snapshot.path, entries, summary: snapshot.summary, partial: snapshot.partial, nextOffset };
}

export function createLocalBrowser(dataRoot) {
  let native;
  const results = new Map();
  const browse = async function browse(input, check) {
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
      const offset = input.offset ?? 0;
      const key = snapshotKey(path, input);
      const now = Date.now();
      for (const [cacheKey, value] of results) if (value.expiresAt <= now) results.delete(cacheKey);
      let snapshot = results.get(key);
      if (snapshot) results.delete(key);
      else snapshot = await scan(api, dataRoot, path, input, check);
      check();
      results.set(key, { ...snapshot, expiresAt: now + resultTtlMs });
      while (results.size > resultCacheLimit) results.delete(results.keys().next().value);
      return page(snapshot, offset);
    } catch (error) {
      check();
      if (error.code === 'ENOENT' && input.action === 'info') return { path, exists: false };
      if (error.code) throw new Error('路径不存在或无法访问，请核对后重试。');
      throw error;
    }
  };
  browse.readFile = async function readLocalFile(value, maxBytes, check) {
    check();
    if (typeof value !== 'string' || !isAbsolute(value) || !usablePath(value) || value.split(/[\\/]/u).includes('..')) {
      throw new Error('请提供本机绝对文件路径。');
    }
    const path = resolve(value);
    const api = windows ? await (native ??= windowsApi()) : undefined;
    const stats = await inspect(api, path, dataRoot);
    if (!stats.isFile()) throw new Error('只能发送文件。');
    if (stats.size > maxBytes) throw new Error('文件超过 ' + Math.floor(maxBytes / 1024 / 1024) + ' MiB 上限。');
    const bytes = await readFile(path);
    check();
    if (bytes.length > maxBytes || bytes.length !== stats.size) throw new Error('文件读取期间发生变化，请重新选择后发送。');
    return { name: basename(path), bytes };
  };
  return browse;
}
