import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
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
  return { root, dataRoot, readFile: browse.readFile, browse: (input, check = () => t.signal.throwIfAborted()) => browse(input, check) };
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

test('Marina reads only visible local files within the outbound media size limit', async t => {
  const { root, dataRoot, readFile } = await fixture(t);
  const file = join(root, 'report.txt');
  await writeFile(file, 'send this file');
  const result = await readFile(file, 64, () => t.signal.throwIfAborted());
  assert.equal(result.name, 'report.txt');
  assert.equal(result.bytes.toString(), 'send this file');
  await assert.rejects(readFile(file, 4, () => t.signal.throwIfAborted()), /上限/u);
  const privateFile = join(dataRoot, 'secret.txt');
  await writeFile(privateFile, 'private');
  await assert.rejects(readFile(privateFile, 64, () => t.signal.throwIfAborted()), /可见/u);
  await assert.rejects(readFile(root, 64, () => t.signal.throwIfAborted()), /只能发送文件/u);
});

test('directory summaries count matching files and folders by extension without reading file contents', async t => {
  const { root, browse } = await fixture(t);
  await mkdir(join(root, 'Folder'));
  await writeFile(join(root, 'report.PDF'), 'this file must not be read');
  await writeFile(join(root, 'guide.pdf'), 'private text');
  await writeFile(join(root, 'image.png'), 'image bytes');
  const result = await browse({ action: 'list', path: root, type: 'all' });
  assert.deepEqual(result.summary, {
    scannedEntries: 4, matchingEntries: 4, files: 3, directories: 1,
    extensions: [{ extension: '.pdf', count: 2 }, { extension: '.png', count: 1 }],
    otherExtensionKinds: 0, complete: true,
  });
  const pdfs = await browse({ action: 'list', path: root, type: 'file', extension: 'PDF' });
  assert.deepEqual(pdfs.entries.map(entry => entry.name), ['guide.pdf', 'report.PDF']);
  assert.equal(pdfs.summary.files, 2);
  assert.equal(pdfs.summary.directories, 0);
  assert.ok(pdfs.entries.every(entry => !Object.hasOwn(entry, 'content')));
});

test('directory listing filters by name and modification age and sorts by size or time', async t => {
  const { root, browse } = await fixture(t);
  const old = join(root, 'old.txt');
  const recentSmall = join(root, 'recent-small.txt');
  const recentLarge = join(root, 'recent-large.txt');
  await writeFile(old, 'x'.repeat(50));
  await writeFile(recentSmall, 'x');
  await writeFile(recentLarge, 'x'.repeat(500));
  // Sequential writes can share the same millisecond on Windows.
  const now = Date.now();
  const earlier = new Date(now - 60_000);
  const twoDaysAgo = new Date(now - 2 * 86_400_000);
  await utimes(old, twoDaysAgo, twoDaysAgo);
  await utimes(recentSmall, earlier, earlier);
  await utimes(recentLarge, new Date(now), new Date(now));
  const recent = await browse({ action: 'list', path: root, type: 'file', modifiedWithinDays: 1,
    sortBy: 'size', order: 'desc' });
  assert.deepEqual(recent.entries.map(entry => entry.name), ['recent-large.txt', 'recent-small.txt']);
  assert.ok(recent.entries.every(entry => Number.isFinite(entry.sizeBytes) && entry.modifiedAt));
  const named = await browse({ action: 'list', path: root, type: 'file', query: 'small' });
  assert.deepEqual(named.entries.map(entry => entry.name), ['recent-small.txt']);
  const byTime = await browse({ action: 'list', path: root, type: 'file', sortBy: 'modified', order: 'desc' });
  assert.equal(byTime.entries[0].name, 'recent-large.txt');
});

test('pagination reuses a short-lived metadata snapshot instead of rescanning the directory', async t => {
  const { root, browse } = await fixture(t);
  for (let i = 1; i <= 25; i++) await writeFile(join(root, 'file-' + String(i).padStart(2, '0') + '.txt'), 'x');
  const first = await browse({ action: 'list', path: root, type: 'file' });
  assert.equal(first.entries.length, 20);
  assert.equal(first.nextOffset, 20);
  await writeFile(join(root, 'file-00-new.txt'), 'new');
  const second = await browse({ action: 'list', path: root, type: 'file', offset: first.nextOffset });
  assert.equal(second.entries.length, 5);
  assert.equal(second.nextOffset, null);
  assert.equal(second.summary.matchingEntries, 25);
  assert.ok(second.entries.every(entry => entry.name !== 'file-00-new.txt'));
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
  await assert.rejects(browse({ action: 'list', path: root, sortBy: 'modified' }, () => {
    if (++checks >= 4) throw new Error('cancelled');
  }), /cancelled/u);
});

test('large directory scans report the visible scan limit', async t => {
  const { root, browse } = await fixture(t);
  const scanRoot = join(root, 'scan');
  await mkdir(scanRoot);
  await Promise.all(Array.from({ length: 10001 }, (_, index) => mkdir(join(scanRoot, `entry-${String(index).padStart(5, '0')}`))));
  const result = await browse({ action: 'list', path: scanRoot, type: 'directory' });
  assert.equal(result.summary.scannedEntries, 10000);
  assert.ok(result.summary.matchingEntries > 0 && result.summary.matchingEntries <= 10000);
  assert.equal(result.partial, true);
  assert.equal(result.summary.complete, false);
});
