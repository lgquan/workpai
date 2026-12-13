import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const historyLimit = 200;

export function createSidebarBrowserHistory(path, legacyPath) {
  let entries;
  let writes = Promise.resolve();

  async function prepareDirectory() {
    await mkdir(dirname(path), { recursive: true });
    if (!legacyPath) return;
    try {
      await access(path);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    let saved;
    try { saved = await readFile(legacyPath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return;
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
      const saved = JSON.parse(json);
      return Array.isArray(saved) ? saved.slice(0, historyLimit) : [];
    }).catch(error => {
      if (error.code !== 'ENOENT') console.error('无法读取右侧浏览器历史。', error.code ?? error.name);
      return [];
    });
    return entries;
  }

  function update(change) {
    const result = writes.then(async () => {
      const current = await load();
      const next = change(current);
      const staged = path + '.tmp';
      await writeFile(staged, JSON.stringify(next));
      await rename(staged, path);
      entries = Promise.resolve(next);
      return next;
    });
    writes = result.catch(error => console.error('无法保存右侧浏览器历史。', error.code ?? error.name));
    return result;
  }

  return {
    record(url, title) {
      void update(current => [{ url, title, visitedAt: Date.now() },
        ...current.filter(item => item?.url !== url)].slice(0, historyLimit)).catch(() => {});
    },
    remove(url) { return update(current => current.filter(item => item?.url !== url)); },
    async list() { await writes; return load(); },
    flush: () => writes,
  };
}
