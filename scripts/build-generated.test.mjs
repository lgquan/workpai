import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { buildGenerated } from './build-generated.mjs';

const rename = fs.rename;
const failure = code => Object.assign(new Error(code), { code });

async function writeModule(directory, file) {
  await fs.mkdir(directory);
  await fs.writeFile(join(directory, file), 'module');
}

async function project(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'workpai-build-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const output = join(root, 'generated');
  const build = () => buildGenerated(root, next => writeModule(next, 'client.js'));
  return { root, output, build };
}

test('a first build succeeds and a failed compilation leaves generated untouched', async t => {
  const { root, output, build } = await project(t);
  await build();
  await assert.rejects(buildGenerated(root, async next => {
    await writeModule(next, 'partial.js');
    throw new Error('compilation failed');
  }), /compilation failed/);
  assert.deepEqual(await fs.readdir(output), ['client.js']);
  assert.deepEqual(await fs.readdir(root), ['generated']);
});

test('brief locks on both generated and next do not abort the build or leave stale modules', async t => {
  const { root, output, build } = await project(t);
  await writeModule(output, 'removed.js');
  const attempts = [];
  t.mock.method(fs, 'rename', async (from, to) => {
    const name = basename(from);
    const first = !attempts.includes(name);
    attempts.push(name);
    if (first && name === 'generated') throw failure('EBUSY');
    if (first && name === 'next') throw failure('EPERM');
    return rename(from, to);
  });
  await build();
  assert.deepEqual(attempts, ['generated', 'generated', 'next', 'next']);
  assert.deepEqual(await fs.readdir(output), ['client.js']);
  assert.deepEqual(await fs.readdir(root), ['generated']);
});

test('a persistent lock stops the build and retries a temporarily blocked rollback', async t => {
  const { root, output, build } = await project(t);
  await writeModule(output, 'old.js');
  const locked = failure('EPERM');
  let installs = 0;
  let restores = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (basename(from) === 'next') {
      installs++;
      throw locked;
    }
    if (basename(from) === 'previous' && ++restores === 1) throw failure('EACCES');
    return rename(from, to);
  });
  await assert.rejects(build(), error => error === locked);
  assert.equal(installs, 6);
  assert.equal(restores, 2);
  assert.deepEqual(await fs.readdir(output), ['old.js']);
  assert.deepEqual(await fs.readdir(root), ['generated']);
});

test('if another build takes generated, keep both its output and the previous backup', async t => {
  const { output, build } = await project(t);
  await writeModule(output, 'old.js');
  let backup;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (from === output) backup = to;
    if (basename(from) === 'next') await writeModule(output, 'concurrent.js');
    if (to === output) throw failure('ENOTEMPTY');
    return rename(from, to);
  });
  await assert.rejects(build(), error => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.message.includes(backup));
    assert.deepEqual(error.errors.map(e => e.code), ['ENOTEMPTY', 'ENOTEMPTY']);
    return true;
  });
  assert.deepEqual(await fs.readdir(output), ['concurrent.js']);
  assert.deepEqual(await fs.readdir(backup), ['old.js']);
});

test('a missing next directory fails immediately without attempting a nonexistent rollback', async t => {
  const { root } = await project(t);
  const move = t.mock.method(fs, 'rename');
  await assert.rejects(buildGenerated(root, async () => {}), { code: 'ENOENT' });
  assert.equal(move.mock.callCount(), 2);
  assert.deepEqual(await fs.readdir(root), []);
});

test('a locked temporary file cannot hide the original build error', async t => {
  const { root } = await project(t);
  const original = new Error('invalid bundle');
  const busy = failure('EBUSY');
  const warn = t.mock.method(console, 'warn', () => {});
  const remove = t.mock.method(fs, 'rm', async () => { throw busy; }, { times: 1 });
  await assert.rejects(buildGenerated(root, async () => { throw original; }), error => error === original);
  const [staging, options] = remove.mock.calls[0].arguments;
  assert.ok(options.maxRetries > 0);
  assert.ok(warn.mock.calls[0].arguments[0].includes(staging));
  assert.equal(warn.mock.calls[0].arguments[1], busy);
});
