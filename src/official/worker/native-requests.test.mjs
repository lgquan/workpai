import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { projectChatEvent } from '../project-chat.mjs';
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
    async validateWorkerModel() {},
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

test('a project rejects unsupported models or expired effort levels before saving any DSH selection', async t => {
  const { ctx, workers, calls, sessionId, child, agent, send } = await fixture(t);
  const choice = { provider: 'responses', model: 'gpt-6.1-terra', reasoningEffort: 'high' };
  const validated = [];
  workers.validateWorkerModel = async selection => {
    validated.push(selection);
    if (selection.reasoningEffort !== 'high') throw new WorkerError('请重新选择推理档位。');
  };
  const select = (selection, id = sessionId) => send('session/selectModel', { request: { ...selection, sessionId: id } });
  assert.equal((await select(choice, child)).ok, false);
  assert.equal(await select(choice, 'non-worker'), undefined);
  assert.deepEqual(validated, []);
  const stale = { ...choice, reasoningEffort: 'xhigh' };
  const failure = await select(stale);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.message, '请重新选择推理档位。');
  assert.deepEqual(validated, [stale]);
  assert.deepEqual(calls, []);
  assert.deepEqual(agent.model.current(), initial);
  workers.validateWorkerModel = async () => { ctx.workspaceRegistry.archivedSessionIds.push(scope.conversationId); };
  assert.equal((await select(choice)).ok, false);
  assert.deepEqual(calls, []);
  ctx.workspaceRegistry.archivedSessionIds.length = 0;
  workers.validateWorkerModel = async selection => validated.push(selection);
  assert.equal((await select(choice)).ok, true);
  assert.deepEqual(validated, [stale, choice]);
  assert.deepEqual(calls, [['select', { ...choice, sessionId: scope.conversationId }], ['flush', scope.conversationId]]);
});

test('direct DSH model requests preflight registered project sessions and leave unrelated sessions alone', async t => {
  const { ctx, workers, calls, send } = await fixture(t);
  const parent = ctx.sessions.get(scope.conversationId);
  appendPluginRecord(parent, projectChatEvent, { version: 2 });
  const validated = [];
  workers.validateWorkerModel = async selection => {
    validated.push(selection);
    if (selection.provider === 'unsupported') throw new WorkerError('请检查模型协议。');
  };
  const select = (sessionId, selection) => send('session/selectModel', { request: { ...selection, sessionId } });
  const invalid = { ...initial, provider: 'unsupported' };
  assert.equal((await select(scope.conversationId, invalid)).error.message, '请检查模型协议。');
  assert.equal(await select(scope.conversationId, initial), undefined, 'DSH persists approved parent selections itself');
  ctx.workspaceRegistry.list = () => [{ path: scope.cwd, sessionIds: ['cold-project', 'ordinary'] }];
  const observed = [];
  ctx.sessionQuery = { async observeSession(id) {
    observed.push(id);
    return { events: id === 'cold-project' ? parent.snapshotEvents() : [], [Symbol.dispose]() {} };
  } };
  assert.equal((await select('cold-project', invalid)).ok, false);
  assert.equal(await select('ordinary', invalid), undefined);
  assert.equal(await select('outside-workspace', invalid), undefined);
  assert.deepEqual(observed, ['cold-project', 'ordinary']);
  assert.deepEqual(validated, [invalid, initial, invalid]);
  assert.deepEqual(calls, []);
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
