import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClaudeProcessGuard, createLocalServices } from './claude-services.mjs';

const windows = { timeout: 30_000, skip: process.platform !== 'win32' || process.arch !== 'x64' };
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(systemroot|path|temp|tmp|programfiles|userprofile|windir|comspec|pathext)$/iu.test(key)));

async function assertExited(pid) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); }
    catch { break; }
    await delay(50);
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('the Windows job releases a background process when its SDK CLI exits abruptly', windows, async t => {
  const guard = createClaudeProcessGuard(env);
  const cli = guard.spawn({ command: process.execPath, env, signal: t.signal, args: ['-e', `
    process.stdin.once('data', () => {
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'],
        { windowsHide: true, stdio: 'ignore' });
      console.log(child.pid);
    });
  `] });
  t.after(() => { if (!cli.killed) cli.kill(); });
  assert.equal(await guard.ready(), true);
  cli.stdin.write('start');
  const [output] = await once(cli.stdout, 'data', { signal: t.signal });
  const pid = Number(output);
  assert.ok(pid > 0);
  process.kill(pid, 0);
  cli.kill();
  await assertExited(pid);
});

test('Windows service readiness checks the listening process, isolation and cleanup of descendants',
  windows, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'workpai-service-'));
    const events = [];
    const local = createLocalServices((taskId, event) => events.push([taskId, event.status]));
    const first = local.scope('owner', 'first');
    const second = local.scope('owner', 'second');
    const other = local.scope('another', 'other');
    const existing = createServer();
    t.after(async () => {
      existing.close();
      await local.close();
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    });
    existing.listen(0, '127.0.0.1');
    await once(existing, 'listening');
    const { port } = existing.address();
    await writeFile(join(cwd, 'serve.cjs'), `require('node:net').createServer().listen(${port}, '127.0.0.1', () => {
      require('node:fs').writeFileSync('pid.txt', String(process.pid));
    });`);
    let reserved = 0;
    const options = { cwd, beforeMutation: async () => { reserved++; }, signal: t.signal, env };
    const start = { action: 'start', command: `& '${process.execPath.replaceAll("'", "''")}' .\\serve.cjs`, port };
    await assert.rejects(first.manage(start, options), /占用/);
    assert.ok(existing.listening);
    existing.close();
    await once(existing, 'close');
    const service = await first.manage(start, options);
    assert.equal(reserved, 2);
    assert.equal(service.status, 'ready');
    const pid = Number(await readFile(join(cwd, 'pid.txt'), 'utf8'));
    process.kill(pid, 0);
    assert.deepEqual(await other.manage({ action: 'list' }, options), []);
    const stop = { action: 'stop', serviceId: service.serviceId };
    await assert.rejects(other.manage(stop, options), /本会话/);
    await second.cancel();
    assert.deepEqual(await second.manage({ action: 'list' }, options), [service]);
    await second.manage(stop, options);
    await assertExited(pid);
    assert.deepEqual(await first.manage({ action: 'list' }, options), []);
    assert.deepEqual(events, [['first', 'running'], ['first', 'failed'], ['first', 'running'], ['first', 'ready'], ['first', 'stopped']]);
  });
