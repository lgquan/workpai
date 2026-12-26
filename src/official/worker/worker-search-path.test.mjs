import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { childEnvironment, localEnvironment } from '../generated/worker/claude-runtime.js';
import { mergeWindowsSearchPath } from '../generated/worker/worker-search-path.js';
import { createWorkerWorkspaceTools } from './dsh-workspace-tools.mjs';

const windows = { skip: process.platform !== 'win32' };

test('Windows path refresh appends distinct local folders without substituting a new launcher PATH', () => {
  const inherited = 'C:\\my project\\node_modules\\.bin;D:\\Tools';
  const current = [
    'C:\\Windows\\System32', 'd:/tools/', '  "C:\\用户\\App Tools"  ', 'C:\\windows\\system32\\',
    '.', 'bin', 'C:relative', '\\\\host\\share', '//server/folder', '%UNKNOWN%\\bin', 'C:\\%UNRESOLVED%',
    'C:\\bad|folder', 'C:\\bad"quote', '', 'E:\\new-bin',
  ].join(';');
  const result = mergeWindowsSearchPath(inherited, current);
  assert.equal(result, inherited + ';C:\\Windows\\System32;C:\\用户\\App Tools;E:\\new-bin');
  assert.equal(mergeWindowsSearchPath(result, current), result);
  assert.equal(mergeWindowsSearchPath(inherited, ''), inherited);
  assert.equal(mergeWindowsSearchPath('', 'C:\\Tools'), 'C:\\Tools');
  assert.equal(mergeWindowsSearchPath(inherited, 'X:\\' + 'a'.repeat(32767)), inherited);
});

async function staleLauncher(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'workpai-工具 path-')));
  const inherited = process.env.PATH;
  t.after(async () => {
    process.env.PATH = inherited;
    await rm(folder, { recursive: true, force: true });
  });
  process.env.PATH = folder;
  return folder;
}

function checkCommand(env, original) {
  const keys = Object.keys(env).filter(key => key.toLowerCase() === 'path');
  assert.equal(keys.length, 1);
  assert.equal(env[keys[0]].split(';')[0], original);
  const where = join(process.env.SystemRoot, 'System32', 'where.exe');
  const result = spawnSync(where, ['$PATH:where.exe'], { env, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, 'Worker must find where.exe via its own PATH');
  assert.match(result.stdout, /[\\/]System32[\\/]where\.exe/iu);
  assert.equal(process.env.PATH, original);
}

test('Windows SDK and local service children can run commands after a stale launch', windows, async t => {
  const folder = await staleLauncher(t);
  checkCommand(childEnvironment(folder, 'fixture'), folder);
  checkCommand(localEnvironment(), folder);
});

test('Windows workspace commands refresh only PATH and preserve the requested sandbox policy', windows, async t => {
  const workspace = await staleLauncher(t);
  const ctx = new Context();
  const modes = [];
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve(spec) { return spec; },
    execute({ env, sandboxPolicy }) {
      modes.push(sandboxPolicy.mode);
      assert.deepEqual(Object.keys(env ?? {}), ['PATH']);
      checkCommand({ SystemRoot: process.env.SystemRoot, ...env }, workspace);
      return { result: () => ({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }) };
    },
  });
  const tools = await createWorkerWorkspaceTools(ctx);
  t.after(() => tools.close());
  const input = { workspace, command: 'where.exe where.exe', signal: t.signal, beforeMutation() {} };
  await tools.runCommand(input);
  await tools.runCommand({ ...input, justification: 'Test approved command', requestCommandAccess: (_, run) => run(t.signal) });
  assert.deepEqual(modes, ['workspace-write', 'danger-full-access']);
});
