import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareWorkerDataDirectory } from './data-directory.mjs';

test('Worker data directory supports a fresh profile and preserves existing data on upgrade', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-worker-data-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'experts');
  const workers = join(root, 'workers');
  assert.equal(await prepareWorkerDataDirectory(root), workers);
  await assert.rejects(lstat(workers), { code: 'ENOENT' });

  const files = {
    'state.json': '{"projectSkills":{"session":["sample"]}}',
    'claude/skills/sample/SKILL.md': '# Sample skill',
    'claude/projects/sample/session.jsonl': '{"type":"user"}\n',
  };
  await mkdir(join(legacy, 'claude', 'skills', 'sample'), { recursive: true });
  await mkdir(join(legacy, 'claude', 'projects', 'sample'), { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(join(legacy, file), contents);
  }
  assert.deepEqual(await Promise.all([
    prepareWorkerDataDirectory(root),
    prepareWorkerDataDirectory(root),
  ]), [workers, workers]);
  assert.equal(await prepareWorkerDataDirectory(root), workers);
  await assert.rejects(lstat(legacy), { code: 'ENOENT' });
  for (const [file, contents] of Object.entries(files)) {
    assert.equal(await readFile(join(workers, file), 'utf8'), contents);
  }
});

test('Worker data migration reports a collision and preserves both directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-worker-data-collision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'experts');
  const workers = join(root, 'workers');
  await mkdir(legacy);
  await mkdir(workers);
  await writeFile(join(legacy, 'state.json'), 'old');
  await writeFile(join(workers, 'state.json'), 'new');

  await assert.rejects(prepareWorkerDataDirectory(root), /两个目录均已存在/u);
  assert.equal(await readFile(join(legacy, 'state.json'), 'utf8'), 'old');
  assert.equal(await readFile(join(workers, 'state.json'), 'utf8'), 'new');
});
