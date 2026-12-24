import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { savedState, sendInput, settingsInput } from '../../dist/desktop/contract.js';
import { usageFor } from '../../dist/desktop/runtime.js';
import { createRuntime } from './runtime.mjs';

test('classic desktop accepts existing local history and rejects malformed settings and messages', () => {
  const historical = {
    settings: { model: 'model', workspace: 'workspace', endpoint: '', key: 'encrypted' },
    conversations: [{
      id: 'conversation', sessionId: 'sdk', title: 'First', messages: [
        { role: 'user', text: 'question' }, { role: 'assistant', text: 'answer', usage: { outputTokens: 0 } },
      ],
    }],
  };
  assert.deepEqual(savedState.parse(historical), historical);
  assert.equal(savedState.safeParse({ ...historical, conversations: [null] }).success, false);
  assert.equal(sendInput.safeParse({ text: 'new', conversationId: null }).success, true);
  assert.equal(sendInput.safeParse({ text: 'new', conversationId: 23 }).success, false);
  assert.equal(settingsInput.safeParse({ ...historical.settings, apiKey: 1 }).success, false);
});

test('classic sandbox preload uses only Electron and tears down reply listeners independently', async () => {
  let desktop;
  const calls = [];
  const ipcRenderer = Object.assign(new EventEmitter(), {
    invoke: async (...args) => { calls.push(args); },
  });
  const contextBridge = { exposeInMainWorld(name, api) { assert.equal(name, 'workpai'); desktop = api; } };
  const source = await readFile(new URL('../../dist/desktop/preload.cjs', import.meta.url), 'utf8');
  runInNewContext(source, {
    require(name) { assert.equal(name, 'electron'); return { contextBridge, ipcRenderer }; },
  });
  const request = { text: 'hi', conversationId: null };
  const settings = { endpoint: '', workspace: 'workspace', model: 'model', apiKey: '' };
  await desktop.load();
  await desktop.saveSettings(settings);
  await desktop.pickWorkspace();
  await desktop.send(request);
  await desktop.openLink('https://example.com');
  assert.deepEqual(calls, [['workpai:load'], ['workpai:settings', settings], ['workpai:workspace'],
    ['workpai:send', request], ['workpai:open-link', 'https://example.com']]);
  const replies = [];
  const stop = desktop.onReply(chunk => replies.push(chunk));
  ipcRenderer.emit('workpai:reply', {}, 'first');
  ipcRenderer.emit('workpai:reply', {}, { text: 'wrong' });
  stop();
  ipcRenderer.emit('workpai:reply', {}, 'late');
  assert.deepEqual(replies, ['first']);
  assert.equal(ipcRenderer.listenerCount('workpai:reply'), 0);
});

test('classic usage sums retries and keeps missing and unsafe counts absent', () => {
  const stream = [{ type: 'usage', usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 2 } }];
  const attempts = [
    { type: 'assistant/attempt', data: { stream } },
    { type: 'assistant/message', data: { usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: Number.MAX_SAFE_INTEGER } } },
  ];
  assert.deepEqual(usageFor(attempts, records => records.at(-1)), { inputTokens: 12, outputTokens: 3 });
  assert.equal(usageFor([], () => undefined), undefined);
});

test('classic SDK worker rejects invalid JSON payloads, then closes cleanly', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'classic-ipc-'));
  const child = fork(new URL('./runtime.mjs', import.meta.url), ['--harness-runtime-worker', root], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await rm(root, { recursive: true, force: true });
  });
  const response = once(child, 'message');
  child.send({ type: 'send', text: 'hello', settings: null });
  const [reply] = await response;
  assert.equal(reply.type, 'error');
  assert.match(reply.message, /无效的 Harness 请求/);
  const exit = once(child, 'exit');
  child.send({ type: 'close' });
  assert.deepEqual(await exit, [0, null]);
  const runtime = createRuntime({ dataRoot: root });
  await runtime.close();
  await assert.rejects(runtime.send({ text: 'late' }), /Harness 已关闭/);
});
