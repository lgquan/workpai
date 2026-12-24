import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Session } from '@deepseek-ai/dsh-session-store';
import { createTestSession, testDataService } from '../test/session-fixture.mjs';
import { WorkerError } from './errors.mjs';
import { createNativeWorkerConversations } from './native-conversation.mjs';

const scope = { conversationId: 'project-parent', workerId: 'worker-test', cwd: resolve('test-workspace') };
const initial = { provider: 'fixture', model: 'original' };

function request(method, args, headers) {
  return new Request(`https://test.local/api/${method}`, {
    method: 'POST', headers,
    body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method, payload: { args } }),
  });
}

async function fixture(t) {
  const parent = createTestSession(scope.conversationId);
  const agents = new Map();
  const calls = [];
  const ctx = {
    sessionData: testDataService,
    workspaceRegistry: { archivedSessionIds: [] },
    sessions: {
      prepare: (data, options) => Session.fromData(data, options),
      enter: () => () => {}, announce() {},
      get: id => id === scope.conversationId ? parent : undefined,
      async flush(session) { calls.push(['flush', session.id]); return true; },
    },
    agents: { enter(agent) { agents.set(agent.id, agent); return () => agents.delete(agent.id); } },
    sessionController: {
      async selectModel(input) {
        calls.push(['select', input]);
        return { selected: { ...initial, model: 'resolved', reasoningEffort: 'high' } };
      },
    },
    fileUploads: { retirePrompt(agent, id) { calls.push(['retire', agent.id, id]); } },
    logger: { warn: assert.fail }, emit() {},
  };
  const workers = {
    onWorkerChanged: () => () => {}, listTasks: () => [],
    readWorkerSession: async input => input.metadataOnly
      ? { workerName: 'worker', model: initial }
      : { workerName: 'worker', entries: [], session: null, model: initial },
    async updateProjectQueue(input) { calls.push(['queue', input]); },
    async stopWorker(input) { calls.push(['stop', input]); },
  };
  const bridge = createNativeWorkerConversations(ctx, workers, async () => initial);
  t.after(() => bridge.close());
  const { sessionId } = await bridge.prepare({ ...scope, direct: true });
  const { sessionId: child } = await bridge.prepare(scope);
  const send = async (method, args, headers) => {
    const response = await bridge.handleRequest(request(method, args, headers));
    if (!response) return;
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const envelope = await response.json();
    assert.equal(envelope.type, 'server-response');
    assert.equal(envelope.rpcId, 'fixture');
    return envelope.result;
  };
  return { ctx, workers, calls, sessionId, child, agent: agents.get(sessionId), send };
}

test('model changes use the registered parent and project the resolved selection only after a successful flush', async t => {
  const { ctx, calls, sessionId, child, agent, send } = await fixture(t);
  const selection = { provider: 'fixture', model: 'new', reasoningEffort: 'medium' };
  const method = 'session/selectModel';
  const input = { ...selection, sessionId };
  assert.equal((await send(method, { request: { ...selection, sessionId: child } })).ok, false);
  assert.equal((await send(method, input, { 'sec-fetch-site': 'cross-site' })).ok, false);
  assert.deepEqual(calls, []);
  t.mock.method(ctx.sessions, 'flush', async () => false, { times: 1 });
  const failure = await send(method, { request: input });
  assert.equal(failure.ok, false);
  assert.match(failure.error.message, /模型选择尚未保存/u);
  assert.deepEqual(agent.model.current(), initial);
  const selected = { provider: 'fixture', model: 'resolved', reasoningEffort: 'high' };
  assert.deepEqual(await send(method, input), { ok: true, value: { selected } });
  assert.deepEqual(agent.model.current(), selected);
  const forwarded = ['select', { ...selection, sessionId: scope.conversationId }];
  assert.deepEqual(calls, [forwarded, forwarded, ['flush', scope.conversationId]]);
  const events = agent.session.snapshotEvents().filter(event => event.type === 'model/selection');
  assert.deepEqual(events.map(event => event.data), [initial, selected]);
});

test('project queue commands preserve text and steering and retire receipts only after successful removal', async t => {
  const { workers, calls, sessionId, child, send } = await fixture(t);
  const method = 'session/updateQueue';
  const requestId = randomUUID();
  const itemId = `user:${requestId}`;
  const update = (action, id = sessionId) => send(method, { request: { sessionId: id, itemId, action } });
  const edit = { kind: 'edit', content: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }] };
  const steer = { kind: 'steer' };
  const remove = { kind: 'remove' };
  const accepted = { ok: true, value: { accepted: true } };
  assert.equal(await update(edit, child), undefined);
  assert.deepEqual(await update(edit), accepted);
  assert.deepEqual(await update(steer), accepted);
  t.mock.method(workers, 'updateProjectQueue', async () => { throw new WorkerError('已开始处理。', 409); }, { times: 1 });
  const rejected = await update(remove);
  assert.equal(rejected.error.message, '已开始处理。');
  assert.deepEqual(await update(remove), accepted);
  assert.deepEqual(await send('session/cancel', { sessionId }), accepted);
  assert.deepEqual(calls, [
    ...[edit, steer, remove].map(action => ['queue', { ...scope, itemId, action }]),
    ['retire', sessionId, requestId], ['stop', scope],
  ]);
});
