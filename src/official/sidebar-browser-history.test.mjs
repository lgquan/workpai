import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSidebarBrowserHistory } from './sidebar-browser-history.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-browser-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    path: join(root, 'browser', 'history.json'),
    legacyPath: join(root, 'browser-history.json'),
  };
}

test('browser history migrates the root-level file into its browser directory on first read', async t => {
  const { path, legacyPath } = await fixture(t);
  const saved = [{ url: 'https://example.com', title: 'Example', visitedAt: 123 }];
  await writeFile(legacyPath, JSON.stringify(saved));

  const history = createSidebarBrowserHistory(path, legacyPath);
  assert.deepEqual(await history.list(), saved);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);
  await assert.rejects(readFile(legacyPath), { code: 'ENOENT' });
});

test('browser history creates its directory and does not overwrite a newer destination', async t => {
  const { path, legacyPath, root } = await fixture(t);
  const current = [{ url: 'https://new.example', title: 'New', visitedAt: 456 }];
  const legacy = [{ url: 'https://old.example', title: 'Old', visitedAt: 123 }];
  await mkdir(join(root, 'browser'), { recursive: true });
  await writeFile(path, JSON.stringify(current));
  await writeFile(legacyPath, JSON.stringify(legacy));

  const history = createSidebarBrowserHistory(path, legacyPath);
  assert.deepEqual(await history.list(), current);
  assert.deepEqual(JSON.parse(await readFile(legacyPath, 'utf8')), legacy);
});

test('browser history persists and removes entries in the new location', async t => {
  const { path, legacyPath } = await fixture(t);
  const history = createSidebarBrowserHistory(path, legacyPath);
  history.record('https://example.com', 'Example');
  await history.flush();
  assert.equal((await history.list()).length, 1);
  await history.remove('https://example.com');
  assert.deepEqual(await history.list(), []);
  assert.deepEqual(await readdir(join(path, '..')), ['history.json']);
});
