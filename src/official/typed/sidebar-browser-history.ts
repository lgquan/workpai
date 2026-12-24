import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';

const historyLimit = 200;
const listChannel = 'official:browser-history';
const removeChannel = 'official:browser-history-remove';

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  // Older history can be missing a timestamp. Don't fabricate one on read.
  visitedAt?: number;
}

export interface BrowserHistoryBridge {
  browserHistory(): Promise<BrowserHistoryEntry[]>;
  removeBrowserHistory(url: string): Promise<BrowserHistoryEntry[]>;
}

export type BrowserHistoryInvoke = (
  ...args: [typeof listChannel] | [typeof removeChannel, url: string]
) => Promise<BrowserHistoryEntry[]>;

function hasUrl(item: unknown): item is { url: string } {
  return typeof item === 'object' && item !== null && 'url' in item && typeof item.url === 'string';
}

// Project only at the IPC boundary. Unrelated or unrecognized rows stay intact on disk.
function forRenderer(entries: unknown[]): BrowserHistoryEntry[] {
  const result: BrowserHistoryEntry[] = [];
  for (const item of entries) {
    if (!hasUrl(item)) continue;
    const entry: BrowserHistoryEntry = {
      url: item.url,
      title: 'title' in item && typeof item.title === 'string' ? item.title : '',
    };
    if ('visitedAt' in item && typeof item.visitedAt === 'number' && Number.isFinite(item.visitedAt)) {
      entry.visitedAt = item.visitedAt;
    }
    result.push(entry);
  }
  return result;
}

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

export function createSidebarBrowserHistory(path: string, legacyPath?: string) {
  let entries: Promise<unknown[]> | undefined;
  let writes: Promise<unknown[] | void> = Promise.resolve();

  async function prepareDirectory() {
    await mkdir(dirname(path), { recursive: true });
    if (!legacyPath) return;
    try {
      await access(path);
      return;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }

    let saved: string;
    try { saved = await readFile(legacyPath, 'utf8'); }
    catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    const staged = path + '.migration.tmp';
    try {
      await writeFile(staged, saved);
      await rename(staged, path);
      await unlink(legacyPath);
    } finally {
      await unlink(staged).catch(() => {});
    }
  }

  function load() {
    entries ??= prepareDirectory().then(() => readFile(path, 'utf8')).then(json => {
      const saved: unknown = JSON.parse(json);
      return Array.isArray(saved) ? saved.slice(0, historyLimit) : [];
    }).catch((error: unknown) => {
      const code = errorCode(error);
      if (code !== 'ENOENT') console.error('无法读取右侧浏览器历史。', code ?? (error instanceof Error && error.name));
      return [];
    });
    return entries;
  }

  function update(change: (current: unknown[]) => unknown[]) {
    const result = writes.then(async () => {
      const current = await load();
      const next = change(current);
      const staged = path + '.tmp';
      await writeFile(staged, JSON.stringify(next));
      await rename(staged, path);
      entries = Promise.resolve(next);
      return next;
    });
    writes = result.catch((error: unknown) =>
      console.error('无法保存右侧浏览器历史。', errorCode(error) ?? (error instanceof Error && error.name)));
    return result;
  }

  return {
    record(url: string, title: string) {
      void update(current => {
        const visit: Required<BrowserHistoryEntry> = { url, title, visitedAt: Date.now() };
        return [visit, ...current.filter(item => !hasUrl(item) || item.url !== url)].slice(0, historyLimit);
      }).catch(() => {});
    },
    remove(url: string) { return update(current => current.filter(item => !hasUrl(item) || item.url !== url)); },
    async list() { await writes; return load(); },
    flush: () => writes,
  };
}

export function registerBrowserHistory(
  ipcMain: Pick<IpcMain, 'handle'>,
  isMainWindow: (event: IpcMainInvokeEvent) => boolean,
  history: Pick<ReturnType<typeof createSidebarBrowserHistory>, 'list' | 'remove'>,
) {
  ipcMain.handle(listChannel, (event, ...args: unknown[]) => {
    if (!isMainWindow(event)) throw new Error('浏览器请求来源无效。');
    if (args.length !== 0) throw new Error('浏览器历史请求无效。');
    return history.list().then(forRenderer);
  });
  ipcMain.handle(removeChannel, (event, ...args: unknown[]) => {
    const [url] = args;
    if (!isMainWindow(event) || args.length !== 1 || typeof url !== 'string' || url.length > 4096) {
      throw new Error('浏览器历史请求无效。');
    }
    return history.remove(url).then(forRenderer);
  });
}
