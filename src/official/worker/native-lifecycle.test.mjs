import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Session } from '@deepseek-ai/dsh-session-store';
import { testDataService } from '../test/session-fixture.mjs';
import { handleWorkerRequest } from './api.mjs';
import { createNativeWorkerConversations } from './native-conversation.mjs';

const scope = { conversationId: 'session-lifecycle', workerId: 'worker-test', cwd: resolve('test-workspace') };
const model = { provider: 'fixture', model: 'worker-test' };
const metadata = { model, workerName: '专家' };
const idle = { entries: [], session: null };

function fixture(t, read, readMetadata = () => metadata) {
  const mounts = [];
  const agents = [];
  const warnings = [];
  const reads = [];
  const listeners = new Map();
  let changed;
  const ctx = {
    llm: { listConfigurableProviders: () => [{ provider: model.provider, settingsNs: 'fixture-settings' }] },
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    sessionData: testDataService,
    workspaceRegistry: { archivedSessionIds: [] },
    sessions: {
      prepare: (data, options) => Session.fromData(data, options),
      enter() {
        mounts.push('enter session');
        return () => mounts.push('detach session');
      },
      announce() { mounts.push('announce'); },
    },
    agents: {
      enter(agent) {
        agents.push(agent);
        mounts.push('enter agent');
        return () => mounts.push('detach agent');
      },
    },
    emit(event, ...args) {
      if (event === 'agent/disposed') mounts.push(event);
      listeners.get(event)?.(...args);
    },
    logger: { warn(...args) { warnings.push(args); } },
  };
  const workers = {
    onWorkerChanged(callback) {
      changed = callback;
      return () => { changed = undefined; };
    },
    async readWorkerSession(input) {
      if (input.metadataOnly) return readMetadata(input);
      reads.push(input);
      return read?.(input) ?? idle;
    },
    listTasks: () => [],
  };
  const worker = createNativeWorkerConversations(ctx, workers, async () => model);
  t.after(async () => {
    if (changed) await worker.close();
    assert.deepEqual(warnings, []);
  });
  return { worker, ctx, workers, mounts, agents, reads, listeners, notify: (...args) => changed(...args) };
}

test('only direct Worker views publish changed panel snapshots and clear stale rows on archive', async t => {
  const panel = [{ kind: 'local_bash', id: 'one', state: 'running', time: null }];
  const { worker, ctx, agents } = fixture(t, () => ({ ...idle, panelActivities: structuredClone(panel) }));
  const events = index => agents[index].session.snapshotEvents().filter(row => row.type === 'plugin:workpai-worker/panel-activities');
  await worker.prepare(scope);
  assert.equal(events(0).length, 0);
  await worker.prepare({ ...scope, direct: true });
  await worker.prepare({ ...scope, direct: true });
  assert.deepEqual(events(1).map(event => event.data.items), [panel]);
  ctx.workspaceRegistry.archivedSessionIds.push(scope.conversationId);
  await worker.prepare({ ...scope, direct: true, preview: true });
  assert.deepEqual(events(1).map(event => event.data.items), [panel, []]);
});

test('saving model settings updates open context meters without another prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let contextWindow = 1_000_000;
  const { worker, ctx, agents, listeners, reads } = fixture(t, () => ({
    ...idle, model, contextUsage: { usedTokens: 311_888, contextWindow },
  }));
  await worker.prepare({ ...scope, direct: true });
  const meter = () => agents[0].session.snapshotEvents()
    .findLast(row => row.type === 'plugin:workpai-worker/context-usage')?.data.sample;
  assert.deepEqual(meter(), { usedTokens: 311_888, contextWindow });
  const update = async ns => {
    ctx.emit('settings/document-updated', ns, 1);
    t.mock.timers.tick(100);
    await setImmediate();
  };
  await update('unrelated-settings');
  assert.equal(reads.length, 1);
  contextWindow = 272_000;
  await update('fixture-settings');
  assert.deepEqual(meter(), { usedTokens: 311_888, contextWindow });
  await worker.close();
  assert.equal(listeners.size, 0);
});

test('opening a native view rechecks archive state and cancellation after reading metadata', async t => {
  const gate = Promise.withResolvers();
  const { worker, ctx, mounts, reads } = fixture(t, undefined, () => gate.promise);
  const controller = new AbortController();
  const direct = { ...scope, direct: true };
  const cancelled = worker.prepare({ ...scope, signal: controller.signal });
  const archived = worker.prepare(direct);
  controller.abort();
  ctx.workspaceRegistry.archivedSessionIds.push(scope.conversationId);
  gate.resolve(metadata);
  await Promise.all([
    assert.rejects(cancelled, { name: 'AbortError' }),
    assert.rejects(archived, { status: 409 }),
    assert.rejects(worker.prepare({ ...scope, preview: true }), { status: 409 }),
    assert.rejects(worker.prepare({ ...direct, preview: true, taskId: 'task' }), { status: 409 }),
  ]);
  assert.deepEqual(mounts, []);
  assert.equal(reads.length, 0);
  await worker.prepare({ ...direct, preview: true });
  assert.equal(reads.length, 1);
});

test('a model edit during initial synchronization refreshes the first reading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const reading = contextWindow => ({ ...idle, model, contextUsage: { usedTokens: 42, contextWindow } });
  const { worker, ctx, agents, reads } = fixture(t, () => {
    started.resolve();
    return reads.length === 1 ? gate.promise : reading(272_000);
  });
  const opened = worker.prepare({ ...scope, direct: true });
  await started.promise;
  ctx.emit('settings/document-updated', 'fixture-settings', 1);
  gate.resolve(reading(1_000_000));
  await opened;
  t.mock.timers.tick(100);
  await setImmediate();
  const latest = agents[0].session.snapshotEvents().findLast(row => row.type === 'plugin:workpai-worker/context-usage');
  assert.equal(latest.data.sample.contextWindow, 272_000);
});

test('opening a project chat exposes agent state synchronously during session announcement', async t => {
  const fallback = { ...model, model: 'previous' };
  const { worker, workers, ctx, agents, reads } = fixture(t,
    () => ({ entries: [], session: { status: 'running' } }), () => ({ ...metadata, model: fallback }));
  const observations = [];
  t.mock.method(ctx.sessions, 'announce', session => {
    // DSH builds its session list summary synchronously on session/created.
    const agent = agents.find(item => item.session === session);
    observations.push({ status: agent.status, model: agent.model.current(), idle: agent.whenIdle() });
  });
  const query = { async observeSession() {
    return { header: { cwd: scope.cwd }, events: [{ type: 'plugin:workpai/project-chat', data: { version: 2 } }],
      [Symbol.dispose]() {} };
  } };
  const request = new Request(`https://test.local/api/worker/conversations/${scope.conversationId}/workers/workpai-project-worker/native`, {
    method: 'POST', headers: { 'x-workpai-worker': '1', 'content-type': 'application/json' }, body: '{}',
  });
  const response = await handleWorkerRequest(workers, request, query, worker.prepare);
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(result.sessionId, agents[0].id);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].status, 'idle');
  assert.deepEqual(observations[0].model, fallback);
  await observations[0].idle;
  assert.equal(reads.length, 1);
  assert.equal(agents[0].status, 'running');
  assert.deepEqual(agents[0].model.current(), model);
});

test('a failed announcement detaches both registrations and allows a clean retry', async t => {
  const { worker, ctx, mounts, agents } = fixture(t);
  const failure = new Error('announcement failed');
  t.mock.method(ctx.sessions, 'announce', () => { throw failure; }, { times: 1 });
  await assert.rejects(worker.prepare(scope), failure);
  assert.deepEqual(mounts, ['enter session', 'enter agent', 'detach agent', 'detach session']);
  const { sessionId } = await worker.prepare(scope);
  assert.equal(agents.length, 2);
  assert.equal(agents[1].id, sessionId);
  assert.notEqual(agents[0].session, agents[1].session);
});

test('concurrent opens serialize reads, recover after failure and only reuse cache until disposal', async t => {
  const gate = Promise.withResolvers();
  const { worker, reads, agents } = fixture(t, ({ id }) => id === 'first' ? gate.promise : idle);
  const failure = new Error('read failed');
  const failed = assert.rejects(worker.prepare({ ...scope, taskId: 'first' }), failure);
  const retry = worker.prepare({ ...scope, taskId: 'second' });
  await setImmediate();
  const pending = reads.map(read => read.id);
  gate.reject(failure);
  const [, { sessionId }] = await Promise.all([failed, retry]);
  assert.deepEqual(pending, ['first']);
  assert.deepEqual(reads.map(read => read.id), ['first', 'second']);
  assert.equal(agents.length, 1);
  const cache = reads[0].transcriptCache;
  assert.equal(reads[1].transcriptCache, cache);
  cache.set('transcript', {});
  await worker.disposeConversation(scope.conversationId);
  assert.equal(cache.size, 0);
  assert.equal((await worker.prepare(scope)).sessionId, sessionId);
  assert.notEqual(reads[2].transcriptCache, cache);
});

for (const action of ['disposeConversation', 'close']) {
  test(`${action} aborts in-flight reads, waits for them and releases idle waiters`, async t => {
    const gate = Promise.withResolvers();
    const { worker, reads, agents, mounts } = fixture(t, ({ id }) =>
      id === 'pending' ? gate.promise : { entries: [], session: { status: 'running' } });
    const { sessionId } = await worker.prepare(scope);
    const [agent] = agents;
    const before = agent.session.snapshotEvents();
    let released = false;
    const waiting = agent.whenIdle().then(() => { released = true; });
    const pending = assert.rejects(worker.prepare({ ...scope, taskId: 'pending' }), { name: 'AbortError' });
    await setImmediate();
    const closing = action === 'close' ? worker.close() : worker.disposeConversation(scope.conversationId);
    await setImmediate();
    const beforeReply = { aborted: reads[1]?.signal.aborted, released, mounts: [...mounts] };
    gate.resolve({ ...idle, model: { ...model, model: 'late' } });
    await Promise.all([pending, closing, waiting]);
    assert.deepEqual(beforeReply, { aborted: true, released: false, mounts: ['enter session', 'enter agent', 'announce'] });
    assert.deepEqual(mounts.slice(3), ['detach agent', 'agent/disposed', 'detach session']);
    assert.deepEqual(agent.session.snapshotEvents(), before);
    assert.throws(() => worker.verifyVoice(sessionId), { status: 404 });
  });
}

test('worker changes refresh only the matching view and coalesce notifications during a read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  const { worker, notify, reads } = fixture(t, () => reads.length === 2 ? gate.promise : idle);
  const tick = async () => {
    t.mock.timers.tick(100);
    await setImmediate();
  };
  await worker.prepare(scope);
  notify('other', scope.workerId);
  notify(scope.conversationId, 'other');
  await tick();
  assert.equal(reads.length, 1);
  const change = () => notify(scope.conversationId, scope.workerId);
  change();
  change();
  await tick();
  change();
  change();
  await tick();
  const during = reads.length;
  gate.resolve(idle);
  await setImmediate();
  await tick();
  await tick();
  assert.equal(during, 2);
  assert.equal(reads.length, 3);
  change();
  await worker.disposeConversation(scope.conversationId);
  await tick();
  assert.equal(reads.length, 3);
});
