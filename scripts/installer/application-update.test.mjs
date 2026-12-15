import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Run the same post-commit entry point used by the original slot updater.
test('only the committed runtime may replace the fixed Windows launcher', { skip: process.platform !== 'win32' }, async t => {
  const install = await mkdtemp(join(tmpdir(), 'WorkPai launcher '));
  t.after(() => rm(install, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(install, 'r/1.0.1/resources/app');
  const target = join(install, 'WorkPai.exe');
  const source = join(root, 'WorkPaiLauncher.exe');
  const current = join(install, 'current');
  const cleanup = () => promisify(execFile)(process.execPath, ['--no-addons', 'apply.mjs', 'cleanup'], { cwd: root });
  await mkdir(root, { recursive: true });
  await copyFile(new URL('./update/apply.mjs', import.meta.url), join(root, 'apply.mjs'));
  await copyFile(new URL('../../src/official/updates.mjs', import.meta.url), join(root, 'updates.mjs'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ launcher: 1, launcherHash: digest('new') }));
  await writeFile(target, 'old');
  await writeFile(source, 'new');
  await writeFile(current, '1.0.0');
  await cleanup();
  assert.equal(await readFile(target, 'utf8'), 'old');

  await writeFile(current, '1.0.1');
  await writeFile(source, 'damaged');
  await cleanup();
  assert.equal(await readFile(target, 'utf8'), 'old');

  await writeFile(source, 'new');
  const lock = createServer();
  lock.listen('\\\\.\\pipe\\workpai-installer-' + digest(install.toLowerCase()));
  await once(lock, 'listening');
  try {
    const pending = cleanup();
    await wait(400);
    assert.equal(await readFile(target, 'utf8'), 'old');
    lock.close();
    await pending;
  } finally {
    if (lock.listening) lock.close();
  }
  assert.equal(await readFile(target, 'utf8'), 'new');
  await cleanup();
  assert.deepEqual((await readdir(install)).sort(), ['WorkPai.exe', 'current', 'r']);
});
