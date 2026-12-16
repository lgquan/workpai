import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { searchTokens } from '../../src/official/search-text.mjs';
import * as plugin from './cordis.mjs';
import { openMemoryStore } from './store.mjs';

test('Cordis mounts memory, forwards workspace events and cancels its organizer on unload', { timeout: 5000 }, async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-cordis-memory-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const workspace = { id: 'workspace', title: '项目', path: join(dataRoot, 'project'), sessionIds: ['chat', 'peer'] };
  const archivedSessionIds = [];
  ctx.provide('workspaceRegistry', {
    get: id => id === workspace.id ? workspace : undefined, list: () => [workspace], archivedSessionIds,
  });
  ctx.provide('sessionQuery', { async observeSession() {
    return { header: { cwd: workspace.path }, events: [], inheritedEventCount: 0, [Symbol.dispose]() {} };
  } });
  ctx.provide('sessions', {});
  const entries = [];
  const turns = [];
  const peerEntries = [{ id: 'user:peer', type: 'user', text: 'PEER_PRIVATE_SIGNAL', at: new Date().toISOString() }];
  let started = Promise.withResolvers();
  const options = {
    dataRoot, tokenize: searchTokens, isProjectSession: () => true,
    readHistory: conversationId => ({ entries: conversationId === 'peer' ? peerEntries : entries,
      turns: conversationId === 'peer' ? [] : turns, complete: true }), listTasks: () => [],
    runner: {
      model: () => ({ key: 'fixture', contextWindow: 32_000, resumable: false }),
      async run({ signal }) {
        started.resolve(signal);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      },
      async prune() {}, async discard() {},
    },
  };
  const previous = openMemoryStore(dataRoot, searchTokens);
  previous.setShared('workspace', 'peer', false);
  previous.close();
  const fiber = await ctx.plugin(plugin, options);
  const memory = ctx.get('workPaiMemory');
  assert.ok(memory);
  const request = (action, fields = {}) => {
    const pathname = `/api/workpai-memory/${action}`;
    return memory.fetch(new Request(`dsh-app://app${pathname}`, {
      method: 'POST', headers: { 'x-workpai-memory': '1' }, body: JSON.stringify({ sessionId: 'chat', ...fields }),
    }), pathname);
  };
  assert.equal((await (await request('status')).json()).enabled, false);
  assert.equal((await request('sharing', { shared: false })).status, 404);
  assert.deepEqual((await memory.lookup('chat', workspace.path, { query: '360px' })).messages, []);
  const at = new Date().toISOString();
  for (let index = 0; index < 10; index++) {
    const id = `user:${index}`;
    const row = { id, type: 'user', text: '按 360px 验收。', at };
    entries.push(row);
    turns.push({ id, outcome: 'completed', settledAt: at, entries: [row] });
  }
  ctx.emit('workpai/project-worker-changed', 'chat', false);
  assert.equal((await memory.lookup('chat', workspace.path, { query: '360px' })).messages.length, 10);
  await assert.rejects(memory.lookup('chat', dataRoot, { query: '360px' }), /工作区记忆不可用/u);
  archivedSessionIds.push('chat');
  await ctx.parallel('workspace/session-archived', { sessionId: 'chat' });
  assert.equal((await request('status')).status, 200);
  assert.equal((await memory.lookup('peer', workspace.path, { query: '360px' })).messages.length, 10);
  assert.equal((await memory.lookup('chat', workspace.path, { query: 'PEER_PRIVATE_SIGNAL' })).messages.length, 1);
  assert.equal((await request('search', { query: 'PEER_PRIVATE_SIGNAL', scope: 'workspace' }).then(r => r.json())).messages.length, 1);
  assert.equal((await request('search', { query: 'PEER_PRIVATE_SIGNAL', scope: 'session' }).then(r => r.json())).messages.length, 0);
  const fromPeer = { conversationId: 'peer', messageId: 'user:peer' };
  assert.equal((await request('original', { source: fromPeer }).then(r => r.json())).original.text, 'PEER_PRIVATE_SIGNAL');
  assert.equal((await memory.lookup('peer', workspace.path, { query: 'PEER_PRIVATE_SIGNAL' })).messages.length, 1);
  assert.equal((await request('preferences', { enabled: true })).status, 200);
  ctx.provide('workPaiDesktopReady', true);
  const signal = await Promise.race([started.promise, delay(2000, null, { signal: t.signal })]);
  assert.ok(signal);
  archivedSessionIds.pop();
  await fiber.dispose();
  assert.ok(signal.aborted);
  assert.equal(ctx.get('workPaiMemory'), undefined);
  await ctx.parallel('workpai/session-deleted', 'chat');
  started = Promise.withResolvers();
  const reloaded = await ctx.plugin(plugin, options);
  const restarted = await Promise.race([started.promise, delay(2000, null, { signal: t.signal })]);
  assert.ok(restarted);
  await reloaded.dispose();
  assert.ok(restarted.aborted);
});
