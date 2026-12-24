import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contains, usablePath, workspacePath } from './workspace-path.mjs';

async function fixture(t) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'workpai-path-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'work');
  await mkdir(root);
  return root;
}

test('workspace paths distinguish directories, ordinary files and missing targets', async t => {
  const root = await fixture(t);
  const file = join(root, 'test.md');
  await writeFile(file, 'ok');
  assert.equal(await workspacePath(root, '.', { directory: true }), root);
  assert.equal(await workspacePath(root, root, { directory: false }), undefined);
  assert.equal(await workspacePath(root, 'test.md', { directory: true }), undefined);
  assert.equal(await workspacePath(root, file, { directory: false }), file);
  assert.equal(await workspacePath(root, 'new.md', {}), undefined);
  assert.equal(await workspacePath(root, 'new.md', { create: true, writing: true }), join(root, 'new.md'));
});

test('workspace writes reject reserved components, traversal and invalid names', async t => {
  const root = await fixture(t);
  const write = value => workspacePath(root, value, { create: true, writing: true });
  assert.equal(contains(root, join(root, '..', 'work-copy')), false);
  for (const name of ['../work-copy/a', '.Git/config', 'dir/.agents/a', '.claude/new', '.mcp.json', 'node_modules/a',
    null, 1, {}, '', 'a\0b']) assert.equal(await write(name), undefined);
  if (process.platform === 'win32') {
    for (const name of ['NUL.txt', 'dir/COM1', 'dir/name.', 'file:stream', 'C:relative', '//server/share']) {
      assert.equal(usablePath(name), false);
    }
  }
});

test('workspace paths reject linked directories and multiply linked files', async t => {
  const root = await fixture(t);
  const outside = join(root, '..', 'outside');
  await mkdir(outside);
  await symlink(outside, join(root, 'alias'), 'junction');
  assert.equal(await workspacePath(root, 'alias/new', { create: true, writing: true }), undefined);
  await writeFile(join(outside, 'file'), 'fixture');
  await link(join(outside, 'file'), join(root, 'linked'));
  assert.equal(await workspacePath(root, 'linked', { directory: false }), undefined);
});
