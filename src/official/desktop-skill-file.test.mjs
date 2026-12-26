import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerSkillFile } from './generated/desktop-skill-file.js';
import { preload } from './test/desktop-preload.mjs';

const external = 'ext_1234567890abcdef-sample';
const revision = 'a'.repeat(64);

test('the desktop preload forwards the reviewed skill revision only from the main window', async () => {
  const calls = [];
  const invoke = async (...args) => { calls.push(args); };
  const bridge = await preload(invoke);
  await bridge.skillFile(external, 'reveal', revision);
  assert.deepEqual(calls, [['official:skill-file', external, 'reveal', revision]]);
  assert.equal((await preload(invoke, { hash: '#screenVoiceNative=1' })).skillFile, undefined);
});

test('open and reveal send only the resolved SKILL.md to the OS and reject invalid or stale requests', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-skill-file-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'SKILL.md');
  await writeFile(file, '# Example');
  const calls = [];
  const main = {};
  let handler;
  const ipc = { handle(channel, fn) { assert.equal(channel, 'official:skill-file'); handler = fn; } };
  const shell = {
    async openPath(path) { calls.push(['open', path]); return ''; },
    showItemInFolder(path) { calls.push(['reveal', path]); },
  };
  const fetch = async request => {
    const { pathname, searchParams } = new URL(request.url);
    assert.equal(pathname, '/desktop/skill-file');
    assert.equal(request.method, 'GET');
    const id = searchParams.get('id');
    if (id === 'sample') assert.equal(searchParams.has('revision'), false);
    else if (id !== external || searchParams.get('revision') !== revision) return new Response(null, { status: 404 });
    return Response.json(file);
  };
  registerSkillFile(ipc, event => event === main, fetch, shell);
  const bridge = await preload((channel, ...args) => handler(main, ...args));
  assert.equal(await bridge.skillFile(external, 'open', revision), '');
  assert.equal(await bridge.skillFile(external, 'reveal', revision), '');
  assert.equal(await bridge.skillFile('sample', 'open'), '');
  await assert.rejects(handler({}, external, 'open', revision), /请求无效/u);
  await assert.rejects(bridge.skillFile(file, 'open'), /请求无效/u);
  await assert.rejects(bridge.skillFile(external, 'run', revision), /请求无效/u);
  await assert.rejects(bridge.skillFile(external, 'open', file), /请求无效/u);
  assert.match(await bridge.skillFile(external, 'open', 'b'.repeat(64)), /重新打开「已安装」/u);
  await rm(file);
  assert.match(await bridge.skillFile(external, 'reveal', revision), /重新打开「已安装」/u);
  assert.deepEqual(calls, [['open', file], ['reveal', file], ['open', file]]);
});
