import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import test from 'node:test';
import { createLocalBrowser } from './local-browser.mjs';

async function fixture(t) {
  // Windows hides AppData, including its Temp directory. Use a visible test root.
  const root = await mkdtemp(join(process.cwd(), 'marina-browse-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  await mkdir(dataRoot);
  const browse = createLocalBrowser(dataRoot);
  return { root, dataRoot, browse: (input, check = () => t.signal.throwIfAborted()) => browse(input, check) };
}

test('Marina lists local disk capacity, pages folders and searches metadata without reading contents', async t => {
  const { root, browse } = await fixture(t);
  const disks = await browse({ action: 'drives' });
  const disk = disks.entries.find(entry => entry.path === parse(root).root);
  assert.ok(disk.totalBytes > 0 && disk.freeBytes <= disk.totalBytes);
  for (let i = 1; i <= 21; i++) await mkdir(join(root, 'Folder' + i));
  const file = join(root, 'Folder3', '项目.TXT');
  await writeFile(file, 'content');
  const first = await browse({ action: 'list', path: root });
  assert.equal(first.nextOffset, 20);
  assert.equal(first.entries[2].name, 'Folder3');
  const last = await browse({ action: 'list', path: root, offset: first.nextOffset });
  assert.deepEqual(last.entries.map(item => item.name), ['Folder21']);
  assert.equal(last.nextOffset, null);
  const result = await browse({ action: 'search', path: root, query: '.txt', type: 'file' });
  assert.deepEqual(result.entries, [{ name: '项目.TXT', path: file, number: 1, type: 'file' }]);
  assert.equal(result.partial, false);
  const info = await browse({ action: 'info', path: file });
  assert.equal(info.sizeBytes, 7);
  assert.equal(info.exists, true);
  assert.equal((await browse({ action: 'info', path: join(root, 'missing') })).exists, false);
});

test('browsing excludes links, hidden and WorkPai data, bounds depth and honors cancellation', async t => {
  const { root, dataRoot, browse } = await fixture(t);
  await mkdir(join(root, '.hidden'));
  await mkdir(join(root, '1', '2', '3', '4', '5'), { recursive: true });
  await symlink(root, join(root, 'loop'), 'junction');
  const page = await browse({ action: 'list', path: root });
  assert.deepEqual(page.entries.map(item => item.name), ['1']);
  const result = await browse({ action: 'search', path: root, query: '5' });
  assert.deepEqual(result.entries, []);
  assert.equal(result.partial, true);
  for (const path of [dataRoot, join(root, '.hidden'), join(root, 'loop', '1'), 'relative', root + '/1/../1', '//server/share']) {
    await assert.rejects(browse({ action: 'list', path }));
  }
  let checks = 0;
  await assert.rejects(browse({ action: 'list', path: root }, () => {
    if (++checks >= 4) throw new Error('cancelled');
  }), /cancelled/u);
});
