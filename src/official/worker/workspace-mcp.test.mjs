import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { connectMcp } from '../test/mcp-fixture.mjs';
import { createWorkerDelivery } from './office.mjs';
import { createWorkspaceServer, workspaceCommandTool, workspaceToolInput } from './workspace-mcp.mjs';

test('workspace command approval is advertised and accepted only with the host callback', async t => {
  const command = workspaceCommandTool.split('__').at(-1);
  const args = { command: ' check ', justification: ' sandbox denied ' };
  const tools = { applyPatch: assert.fail, runCommand: assert.fail };
  for (const requestCommandAccess of [undefined, assert.fail]) {
    const { server, close } = createWorkspaceServer({ access: 'workspace-write', tools, requestCommandAccess, signal: t.signal });
    t.after(close);
    const client = await connectMcp(t, server);
    const definition = (await client.listTools()).tools.find(tool => tool.name === command);
    assert.equal('justification' in definition.inputSchema.properties, Boolean(requestCommandAccess));
    assert.equal(definition.description.includes('justification'), Boolean(requestCommandAccess));
    if (requestCommandAccess) {
      assert.match(definition.description, /local client/i);
      assert.match(definition.description, /temp(?:orary)? director/i);
      assert.match(definition.description, /do not retry/i);
    }
    assert.deepEqual(workspaceToolInput(workspaceCommandTool, args, 'workspace-write', tools, requestCommandAccess),
      requestCommandAccess ? { command: 'check', justification: 'sandbox denied' } : undefined);
  }
});

test('workspace shutdown cancels a pending tool, waits for cleanup and blocks later execution', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  let calls = 0;
  const tools = {
    async applyPatch({ signal }) {
      calls++;
      started.resolve(signal);
      await cleanup.promise;
      signal.throwIfAborted();
    },
    runCommand: assert.fail,
  };
  const { server, close } = createWorkspaceServer({ access: 'workspace-write', tools, signal: t.signal });
  const client = await connectMcp(t, server);
  const apply = () => client.callTool({ name: 'apply_patch', arguments: { input: 'fixture' } });
  const pending = apply();
  const signal = await started.promise;
  let settled = false;
  const closing = close().then(() => { settled = true; });
  assert.ok(signal.aborted);
  assert.ok(!t.signal.aborted);
  await setImmediate();
  assert.equal(settled, false);
  cleanup.resolve();
  await closing;
  for (const reply of [await pending, await apply()]) {
    assert.equal(reply.isError, true);
    assert.equal(reply.content[0].text, '工作区工具调用已取消。');
  }
  assert.equal(calls, 1);
});

test('revoking host access during the mutation check prevents the pending workspace write', async t => {
  const host = new AbortController();
  let checked;
  let writes = 0;
  const tools = {
    async applyPatch({ beforeMutation, signal }) {
      await beforeMutation('fixture.md');
      signal.throwIfAborted();
      writes++;
      return { content: [] };
    },
    runCommand: assert.fail,
  };
  const { server, close } = createWorkspaceServer({
    access: 'workspace-write', tools, signal: host.signal,
    beforeMutation(path, signal) {
      host.abort(new Error('private reason'));
      checked = { path, aborted: signal.aborted };
    },
  });
  t.after(close);
  const client = await connectMcp(t, server);
  const reply = await client.callTool({ name: 'apply_patch', arguments: { input: 'fixture' } });
  assert.deepEqual(checked, { path: 'fixture.md', aborted: true });
  assert.equal(writes, 0);
  assert.equal(reply.isError, true);
  assert.equal(reply.content[0].text, '工作区工具调用已取消。');
});

test('history pages keep bounded previews and an exact save shares the Office file card', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'workpai-history-delivery-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const replies = Array.from({ length: 11 }, (_, index) => ({
    id: String(index), at: String(index), text: index + ' ' + 'a'.repeat(130) + '\r\n',
  }));
  const delivery = createWorkerDelivery();
  const changes = [];
  const { server, close } = createWorkspaceServer({
    workspace, signal: t.signal, access: 'workspace-write', office: delivery, officeNames: ['present'],
    history: { read: async () => replies, checkAccess() {} },
    async beforeMutation(path) { changes.push(path); },
  });
  t.after(close);
  const client = await connectMcp(t, server);
  async function history(args) {
    const reply = await client.callTool({ name: 'save_from_history', arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  const first = await history({ action: 'list' });
  assert.equal(first.results.length, 10);
  assert.equal(first.nextOffset, 10);
  assert.equal(first.results[0].preview, replies[0].text.slice(0, 120));
  assert.ok(!('text' in first.results[0]));
  const last = await history({ action: 'list', offset: first.nextOffset });
  assert.equal(last.nextOffset, null);
  assert.equal(last.results.length, 1);
  assert.deepEqual(await readdir(workspace), []);
  const path = 'reply.md';
  const saved = await history({ action: 'save', ref: last.results[0].ref, path });
  assert.deepEqual(saved, { saved: true, path, length: replies[10].text.length, presented: true });
  assert.deepEqual(changes, [join(workspace, path)]);
  assert.equal(await readFile(join(workspace, path), 'utf8'), replies[10].text);
  const files = [{ path, description: 'Previous reply' }];
  const card = await client.callTool({ name: 'present', arguments: { files } });
  assert.ok(!card.isError, card.content[0].text);
  assert.deepEqual(await delivery.settle(true, [], t.signal), { presentedFiles: files });
});
