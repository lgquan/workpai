import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { handleWorkerRequest } from './api.mjs';
import { createWorkerService } from './service.mjs';
import { inspectWorkerState } from './worker-state-fixture.mjs';
import { skillAuthorId } from './skill-authoring.mjs';

async function waitForTask(service, id, status) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const task = service.listTasks().find(item => item.id === id);
    if (task?.status === status) return task;
    await delay(10);
  }
  assert.fail(`Task ${id} did not reach ${status}`);
}

test('permanent chat deletion clears its Claude transcript generations and nested agent data only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-delete-worker-history-')));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  });
  const workers = join(root, 'workers');
  const claude = join(workers, 'claude');
  const project = join(claude, 'projects', 'one-project');
  const current = '101cf09a-471b-4f23-a184-6afdf4e11fc3';
  const previous = '201cf09a-471b-4f23-a184-6afdf4e11fc3';
  const unrelated = '301cf09a-471b-4f23-a184-6afdf4e11fc3';
  const shared = '401cf09a-471b-4f23-a184-6afdf4e11fc3';
  await mkdir(project, { recursive: true });
  for (const id of [current, previous, unrelated, shared]) {
    await writeFile(join(project, `${id}.jsonl`), '{}\n');
  }
  const subtree = join(project, previous, 'subagents');
  const env = join(claude, 'session-env', current);
  await mkdir(subtree, { recursive: true });
  await mkdir(env, { recursive: true });
  await writeFile(join(subtree, 'agent-one.jsonl'), '{}\n');
  await writeFile(join(env, 'session-vars'), 'fixture');
  const task = (id, conversationId, sessionId, archivedSessionIds) => ({
    id, conversationId, sessionId, archivedSessionIds, title: '测试', prompt: '测试', status: 'completed',
  });
  const statePath = join(workers, 'state.json');
  await writeFile(statePath, JSON.stringify({ version: 1, workers: [], reports: [], members: [], overrides: [],
    assistantModes: { parent: { mode: 'executor', selected: true } }, executorPermissions: { parent: 'read-only' },
    projectExecutions: [
      { conversationId: 'parent', status: 'active' }, { conversationId: 'other', status: 'paused' },
    ],
    tasks: [{ ...task('a', 'parent', current, [previous, shared]), status: 'failed' }, task('b', 'other', unrelated, [shared])],
  }));
  service = await createWorkerService({ dataRoot: root, workspaceRegistry: { list: () => [] }, models: { list: async () => [] } });
  assert.ok(!service.hasPendingConversationWork('parent'), 'A failed stage can be left in an active plan without work running');
  assert.ok(!service.hasPendingConversationWork('other'), 'A paused plan without pending tasks can be deleted');
  await service.deleteConversation('parent');
  await service.deleteConversation('parent');
  for (const path of [join(project, `${current}.jsonl`), join(project, `${previous}.jsonl`), subtree, env]) {
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  }
  for (const id of [unrelated, shared]) assert.equal(await readFile(join(project, `${id}.jsonl`), 'utf8'), '{}\n');
  const saved = await inspectWorkerState(root);
  await assert.rejects(readFile(statePath), { code: 'ENOENT' });
  assert.deepEqual(saved.tasks.map(record => record.id), ['b']);
  assert.deepEqual(saved.projectExecutions, [{ conversationId: 'other', status: 'paused' }]);
});

test('startup removes retired assistant preferences while keeping Worker data', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-retired-assistant-prefs-')));
  const directory = join(root, 'workers');
  const path = join(directory, 'state.json');
  await mkdir(directory);
  const task = { id: 'task', conversationId: 'worker-session', workerId: 'workpai-project-worker',
    origin: 'direct', status: 'completed' };
  const projectSkills = { 'worker-session': ['test-skill'] };
  const retired = {
    defaultAssistantMode: 'executor', assistantModes: { old: { mode: 'executor', selected: true } },
    executorConversations: ['older'], executorPermissions: { old: 'full-access' },
  };
  await writeFile(path, JSON.stringify({ version: 1, workers: [], tasks: [task], members: [],
    reports: [], overrides: [], projectSkills, ...retired }));
  const options = { dataRoot: root, workerOnly: true, workspaceRegistry: { list: () => [] } };
  t.after(() => rm(root, { recursive: true, force: true }));
  for (let boot = 0; boot < 2; boot++) {
    const service = await createWorkerService(options);
    try {
      const saved = await inspectWorkerState(root);
      assert.deepEqual(saved.tasks, [task]);
      assert.deepEqual(saved.projectSkills, projectSkills);
      for (const key of Object.keys(retired)) assert.ok(!Object.hasOwn(saved, key));
      const url = 'http://workpai.local/api/worker/assistant-default';
      assert.equal((await handleWorkerRequest(service, new Request(url))).status, 404);
      const update = new Request(url, { method: 'PUT', headers: { 'x-workpai-worker': '1' } });
      assert.equal((await handleWorkerRequest(service, update)).status, 404);
    } finally {
      await service.close();
    }
  }
});

test('worker directory metadata survives restart and edits from existing callers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-worker-directory-'));
  const options = { dataRoot: root, models: { list: async () => [] } };
  let service = await createWorkerService(options);
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const input = { name: '自动化复核', role: '审核测试', access: 'read-only' };
  const saved = await service.saveWorker(undefined, {
    ...input, category: ' 技术工程 ', description: ' 核对发布流程。 ', tags: ['发布', ' 回归 ', '发布'],
  });
  await service.saveWorker(saved.id, { ...input, prompt: '按发布清单检查。' });
  await service.close();
  service = await createWorkerService(options);
  const restored = service.listWorkers().find(worker => worker.id === saved.id);
  assert.equal(restored.role, input.role);
  assert.equal(restored.category, '技术工程');
  assert.equal(restored.description, '核对发布流程。');
  assert.deepEqual(restored.tags, ['发布', '回归']);
  await assert.rejects(service.saveWorker(saved.id, { ...input, tags: ['发布、回归'] }), /分隔标签/u);
  const cleared = await service.saveWorker(saved.id, { ...input, category: '', description: '', tags: [] });
  assert.equal(cleared.category, '');
  assert.equal(cleared.description, '');
  assert.deepEqual(cleared.tags, []);
});

test('worker groups are reusable and add only missing members after workspace validation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-groups-')));
  const first = join(root, 'first');
  const other = join(root, 'other');
  await Promise.all([mkdir(first), mkdir(other)]);
  const options = {
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'first', path: first }, { id: 'other', path: other }] },
    models: { list: async () => [] },
  };
  let service;
  try {
    service = await createWorkerService(options);
    const dev = service.listWorkers()[0];
    const reviewer = await service.saveWorker(undefined, {
      name: '项目测试', role: '测试', access: 'read-only', workspace: first,
    });
    const group = await service.saveWorkerGroup(undefined, { name: '交付团', workerIds: [dev.id, reviewer.id, dev.id] });
    assert.deepEqual(group.workerIds, [dev.id, reviewer.id]);
    await assert.rejects(service.addSessionWorkerGroup('session-other', group.id, join(root, 'unregistered')), /已添加/u);
    assert.deepEqual((await service.snapshot('session-other', other)).members, []);
    assert.deepEqual(await service.addSessionWorkerGroup('session-other', group.id, other), { added: 2 });
    assert.deepEqual((await service.snapshot('session-other', other)).members.map(member => member.id), group.workerIds);
    await service.addSessionMember('session-first', dev.id, first);
    const before = await service.snapshot('session-first', first);
    assert.equal(before.workerGroups[0].remaining, 1);
    assert.deepEqual(await service.addSessionWorkerGroup('session-first', group.id, first), { added: 1 });
    assert.deepEqual(await service.addSessionWorkerGroup('session-first', group.id, first), { added: 0 });
    await service.close();
    service = await createWorkerService(options);
    assert.equal((await service.snapshot()).workerGroups[0].name, '交付团');
    await service.saveWorkerGroup(group.id, { name: '开发团', workerIds: [dev.id] });
    await service.removeWorkerGroup(group.id);
    const after = await service.snapshot('session-first', first);
    assert.deepEqual(after.workerGroups, []);
    assert.deepEqual(after.members.map(member => member.id), [dev.id, reviewer.id]);
    assert.deepEqual(after.tasks, []);
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('live task snapshots show model waits, output and retries after file activity', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-progress-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const route = { provider: 'example', model: 'fixture', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1' };
  let modelEvent;
  let service;
  try {
    service = await createWorkerService({
      dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'current', path: workspace }] },
      models: { async select() { return route; }, async resolve() { return route; } },
      async startGateway({ onModelActivity }) {
        modelEvent = onModelActivity;
        return { close: async () => {} };
      },
      async run({ onEvent }) {
        await onEvent({ type: 'started', sessionId: 'progress-fixture' });
        await onEvent({ type: 'activity', id: 'read', tool: 'Read', state: 'running' });
        await onEvent({ type: 'activity', id: 'read', state: 'completed' });
        entered.resolve(onEvent);
        await finish.promise;
        return { text: 'done' };
      },
    });
    const task = await service.dispatch({ workerName: '开发专家', workspace, prompt: 'Inspect a file',
      conversationId: 'session-progress', submissionId: 'progress', modelSelection: route, turn: 1 });
    const sdkEvent = await entered.promise;
    await sdkEvent({ type: 'execution', stage: 'waiting-model' });
    assert.equal(service.getTask(task.id).execution?.stage, 'waiting-model');
    const time = new Date().toISOString();
    modelEvent({ type: 'start', requestId: 'first', at: time });
    modelEvent({ type: 'output', outputKind: 'reasoning', requestId: 'first', at: time });
    await sdkEvent({ type: 'execution', stage: 'waiting-model' });
    assert.equal(service.listTasks(task.conversationId)[0].execution?.stage, 'receiving-reasoning');
    assert.equal(service.getTask(task.id).execution?.requestStartedAt, time);
    modelEvent({ type: 'output', outputKind: 'tool', requestId: 'first', at: time });
    assert.equal(service.getTask(task.id).execution?.stage, 'receiving-tool');
    const retry = { type: 'execution', stage: 'retrying-model', attempt: 1, maxAttempts: 3, retryAt: time };
    await sdkEvent(retry);
    modelEvent({ type: 'end', requestId: 'first', at: time });
    const waiting = service.getTask(task.id);
    assert.equal(waiting.execution?.stage, 'retrying-model');
    assert.equal(waiting.execution?.attempt, 1);
    assert.equal(waiting.activity[0].state, 'completed');
    modelEvent({ type: 'start', requestId: 'second', at: time });
    assert.equal(service.getTask(task.id).execution?.stage, 'waiting-model');
    await sdkEvent({ type: 'execution', stage: 'compacting' });
    modelEvent({ type: 'output', requestId: 'second', at: time });
    assert.equal(service.getTask(task.id).execution?.stage, 'compacting');
    await sdkEvent({ type: 'execution', stage: null });
    assert.equal(service.getTask(task.id).execution?.stage, 'receiving-model');
    modelEvent({ type: 'end', requestId: 'second', diagnostic: 'idle-timeout', at: time });
    modelEvent({ type: 'start', requestId: 'fallback', nonStreaming: true, at: time });
    assert.equal(service.getTask(task.id).execution.stage, 'retrying-model');
    assert.equal(service.getTask(task.id).execution.retryReason, 'idle-timeout');
    modelEvent({ type: 'end', requestId: 'fallback', diagnostic: 'output-limit', at: time });
    modelEvent({ type: 'start', requestId: 'continue', at: time });
    assert.equal(service.getTask(task.id).execution.retryReason, 'output-limit');
    modelEvent({ type: 'output', requestId: 'continue', outputKind: 'text', at: time });
    assert.equal(service.getTask(task.id).execution.stage, 'receiving-text');
    assert.equal(service.getTask(task.id).execution.retryReason, undefined);
    modelEvent({ type: 'end', requestId: 'continue', at: time });
    assert.equal(service.getTask(task.id).execution, undefined);
    assert.equal(service.getTask(task.id).lastActivityAt, time);
    finish.resolve();
    const done = await waitForTask(service, task.id, 'completed');
    assert.equal(done.execution, undefined);
    assert.equal(done.errorCode, undefined);
    assert.equal(done.error, '');
    assert.equal(done.lastActivityAt, undefined);
  } finally {
    finish.resolve();
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a rejected non-streaming fallback preserves the timeout unless the provider reports a billing failure', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-model-fallback-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const route = { provider: 'example', model: 'fixture', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1' };
  let report;
  let status;
  const service = await createWorkerService({
    dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'current', path: workspace }] },
    models: { async select() { return route; }, async resolve() { return route; } },
    async startGateway({ onModelActivity }) {
      report = onModelActivity;
      return { close: async () => {} };
    },
    async run() {
      const at = new Date().toISOString();
      report({ type: 'start', requestId: 'stream', at });
      report({ type: 'end', requestId: 'stream', diagnostic: 'idle-timeout', at });
      report({ type: 'start', requestId: 'fallback', nonStreaming: true, at });
      report({ type: 'end', requestId: 'fallback', httpStatus: status, at });
      throw new Error('private detail');
    },
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const [httpStatus, code] of [[400, 'MODEL_IDLE_TIMEOUT'], [402, 'QUOTA']]) {
    status = httpStatus;
    const task = await service.dispatch({ workerName: '开发专家', workspace, prompt: 'Write a page',
      conversationId: 'session-fallback-' + code, submissionId: code, modelSelection: route, turn: 1 });
    const failed = await waitForTask(service, task.id, 'failed');
    assert.equal(failed.errorCode, code);
    assert.doesNotMatch(failed.error, /private/u);
  }
});

test('direct worker chat exposes model progress without putting the chat into the project task list', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-direct-progress-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const route = { provider: 'example', model: 'fixture', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1' };
  let modelEvent;
  let service;
  try {
    service = await createWorkerService({
      dataRoot: join(root, 'data'),
      workspaceRegistry: { list: () => [{ id: 'current', path: workspace }] },
      models: { async list() { return []; }, async select() { return route; }, async resolve() { return route; } },
      async startGateway({ onModelActivity }) {
        modelEvent = onModelActivity;
        return { close: async () => {} };
      },
      async run({ onEvent }) {
        await onEvent({ type: 'started', sessionId: 'direct-progress-fixture' });
        entered.resolve(onEvent);
        await finish.promise;
        return { text: 'Direct reply belongs to the worker chat' };
      },
    });
    const workerId = 'default-development';
    const conversationId = 'session-direct-progress';
    await service.addSessionMember(conversationId, workerId, workspace);
    await service.addSessionMember('other-conversation', workerId, workspace);
    const session = await service.createWorkerSession({
      conversationId, workerId, cwd: workspace, id: randomUUID(),
      text: 'Direct prompt belongs to the worker chat', resolveModel: async () => route,
    });
    const sdkEvent = await entered.promise;
    const at = new Date().toISOString();
    modelEvent({ type: 'start', requestId: 'request', at });
    modelEvent({ type: 'output', requestId: 'request', at, outputKind: 'reasoning' });
    const active = await service.snapshot(conversationId, workspace);
    assert.deepEqual(active.tasks, []);
    assert.equal(active.workerActivity[workerId], 'running');
    const progress = active.workerProgress[workerId];
    assert.equal(progress.execution.stage, 'receiving-reasoning');
    assert.equal(progress.execution.requestStartedAt, at);
    assert.ok(progress.attemptCreatedAt);
    assert.equal(progress.hasToolActivity, false);
    assert.doesNotMatch(JSON.stringify(active), /Direct prompt belongs/u);
    assert.deepEqual((await service.snapshot('other-conversation', workspace)).workerProgress, {});
    await sdkEvent({ type: 'activity', id: 'check', tool: 'Read', state: 'running' });
    assert.equal((await service.snapshot(conversationId, workspace)).workerProgress[workerId].toolRunning, true);
    await sdkEvent({ type: 'activity', id: 'check', tool: 'Read', state: 'completed' });
    assert.equal((await service.snapshot(conversationId, workspace)).workerProgress[workerId].toolRunning, false);
    finish.resolve();
    const deadline = Date.now() + 3000;
    while ((await service.snapshot(conversationId, workspace)).workerProgress[workerId] && Date.now() < deadline) {
      await delay(10);
    }
    assert.deepEqual((await service.snapshot(conversationId, workspace)).workerProgress, {});
    assert.equal((await service.readWorkerSession({ conversationId, workerId, cwd: workspace, id: session.id })).session.status, 'completed');
  } finally {
    finish.resolve();
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('model delegation requires the current workspace and preserves the authorized access scope', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-delegation-test-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const selected = { provider: 'example', model: 'fixture' };
  const runs = [];
  const controller = new AbortController();
  let abortDuringResolution = false;
  const options = {
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'current', path: workspace }] },
    models: {
      async select(model) { return model; },
      async resolve(model) {
        if (abortDuringResolution) controller.abort();
        return model;
      },
    },
    async run({ access, cwd, prompt }) {
      runs.push({ access, cwd, prompt });
      return { sessionId: 'model-delegation-fixture', text: 'done' };
    },
  };

  let service;
  try {
    service = await createWorkerService(options);
    const reader = service.listWorkers().find(worker => worker.id === 'default-product');
    const writer = await service.saveWorker(undefined, { name: '写入专家', role: '开发', access: 'workspace-write' });
    const input = {
      workerName: writer.name, workerId: writer.id, workspace, prompt: 'Inspect README',
      conversationId: 'model-delegation', submissionId: 'original-read', modelSelection: selected,
      delegation: { access: 'read-only', role: writer.role },
    };

    await assert.rejects(service.dispatch({ ...input, workerId: undefined }), /不匹配/u);
    await assert.rejects(service.dispatch({ ...input, delegation: { access: 'all' } }), /不匹配/u);
    await assert.rejects(service.dispatch({ ...input, delegation: { ...input.delegation, role: '审核测试' } }), /不匹配/u);
    await assert.rejects(service.dispatch({
      ...input, imageAttachments: [{ attachmentId: 'a'.repeat(64) }],
    }), /模型未启用图片输入/u);
    await assert.rejects(service.dispatch({ ...input, workspace: join(root, 'unregistered'), workerName: reader.name, workerId: reader.id,
      delegation: { access: 'read-only', role: reader.role } }), /已添加/u);
    await assert.rejects(service.dispatch({
      ...input, workerName: reader.name, workerId: reader.id, delegation: { access: 'workspace-write' },
    }), /没有工作区写入权限/u);
    abortDuringResolution = true;
    await assert.rejects(service.dispatch({ ...input, signal: controller.signal }), { name: 'AbortError' });
    abortDuringResolution = false;
    assert.deepEqual(service.listTasks(), []);
    assert.deepEqual(service.sessionMembers(input.conversationId, workspace), []);

    const first = await service.dispatch(input);
    await waitForTask(service, first.id, 'completed');
    assert.deepEqual(service.sessionMembers(input.conversationId, workspace).map(({ id }) => id), [writer.id]);
    assert.deepEqual(runs, [{ access: 'read-only', cwd: workspace, prompt: input.prompt }]);
    const writing = await service.dispatch({
      ...input, submissionId: 'authorized-write', prompt: 'Create a README', delegation: { access: 'workspace-write' },
    });
    await waitForTask(service, writing.id, 'completed');
    assert.deepEqual(runs[1], { access: 'workspace-write', cwd: workspace, prompt: writing.prompt });

    await service.close();
    service = await createWorkerService(options);
    assert.equal((await service.dispatch(input)).id, first.id);
    const explanation = await service.dispatch({ ...input, submissionId: 'explanation', prompt: 'Explain the result', sourceTaskId: first.id });
    await waitForTask(service, explanation.id, 'completed');
    assert.equal(service.getTask(explanation.id).sourceTaskId, first.id);
    assert.equal(runs[2].access, 'read-only');
    assert.equal(runs[2].cwd, workspace);
    assert.match(runs[2].prompt, /^Explain the result\n\n/);
    assert.equal(runs.length, 3);
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('one worker runs independently across projects while tasks for the same directory wait', { timeout: 8000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-projects-')));
  const projectA = join(root, 'a');
  const projectB = join(root, 'b');
  const dataRoot = join(root, 'data');
  await Promise.all([mkdir(projectA), mkdir(projectB)]);
  const model = { provider: 'example', model: 'fixture' };
  const enteredA = Promise.withResolvers();
  const enteredB = Promise.withResolvers();
  const releaseB = Promise.withResolvers();
  const runs = new Map();
  const options = {
    dataRoot,
    workspaceRegistry: { list: () => [
      { id: 'a', path: projectA }, { id: 'b', path: projectB },
      { id: 'missing', path: join(root, 'missing') }, { id: 'internal', path: dataRoot },
    ] },
    models: { list: async () => [], select: async () => model, resolve: async () => model },
    async run({ cwd, onEvent, prompt, sessionId, signal }) {
      runs.set(prompt, { cwd, resume: sessionId, signal });
      const id = sessionId ?? `claude-${prompt}`;
      await onEvent({ type: 'started', sessionId: id });
      if (prompt === 'a-first' || prompt === 'b-next') {
        const entered = prompt === 'a-first' ? enteredA : enteredB;
        const abort = Promise.withResolvers();
        signal.addEventListener('abort', abort.resolve, { once: true });
        entered.resolve();
        await Promise.race([abort.promise, releaseB.promise]);
        signal.removeEventListener('abort', abort.resolve);
        signal.throwIfAborted();
      }
      return { sessionId: id, text: prompt };
    },
  };
  let service;
  try {
    service = await createWorkerService(options);
    const [worker] = service.listWorkers();
    const dispatch = (conversationId, workspace, prompt, formal = false) => service.dispatch({
      workerName: worker.name, conversationId, workspace, prompt, submissionId: prompt, modelSelection: model,
      ...(formal && { workerId: worker.id, delegation: { role: worker.role, access: 'read-only' } }),
    });
    const old = await dispatch('group-b', projectB, 'b-old');
    await waitForTask(service, old.id, 'completed');
    await service.close();
    await inspectWorkerState(dataRoot, state => { state.workers[0].workspace = projectB; });

    service = await createWorkerService(options);
    const migrated = await inspectWorkerState(dataRoot);
    assert.equal(Object.hasOwn(migrated.workers[0], 'workspace'), false);
    assert.equal(migrated.tasks[0].workspace, projectB);
    assert.equal(migrated.tasks[0].sessionId, 'claude-b-old');
    assert.deepEqual((await service.snapshot()).workspaces.map(item => item.id), ['a', 'b']);
    assert.equal(service.hasPendingTasks(), false);
    const firstA = await dispatch('group-a', projectA, 'a-first');
    await enteredA.promise;
    const nextA = await dispatch('group-a', projectA, 'a-next', true);
    const lastA = await dispatch('group-a', projectA, 'a-last', true);
    const otherConversation = await dispatch('group-other', projectA, 'a-other', true);
    const nextB = await dispatch('group-b', projectB, 'b-next', true);
    await enteredB.promise;
    assert.equal(service.getTask(firstA.id).status, 'running');
    assert.equal(service.getTask(nextB.id).status, 'running');
    assert.equal(service.getTask(nextA.id).status, 'queued');
    assert.equal(service.hasPendingTasks(), true);
    assert.equal(runs.has('a-next'), false);
    assert.equal(runs.get('a-first').cwd, projectA);
    assert.equal(runs.get('a-first').resume, undefined);
    assert.equal(runs.get('b-next').cwd, projectB);
    assert.equal(runs.get('b-next').resume, 'claude-b-old');
    const queue = async (conversation, workspace) => (await service.snapshot(conversation, workspace)).workerQueues;
    assert.deepEqual(await queue('group-a', projectA), { [worker.id]: [
      { id: nextA.id, title: 'a-next' }, { id: lastA.id, title: 'a-last' },
    ] });
    assert.deepEqual(await queue('group-other', projectA), { [worker.id]: [{ id: otherConversation.id, title: 'a-other' }] });
    assert.deepEqual(await queue('group-b', projectB), {});
    assert.deepEqual(await queue('group-a', projectB), {});
    await service.cancel(lastA.id);
    await service.cancel(otherConversation.id);
    assert.deepEqual(await queue('group-a', projectA), { [worker.id]: [{ id: nextA.id, title: 'a-next' }] });
    assert.deepEqual(new Set(service.listTasks('group-a', projectA).map(task => task.id)), new Set([firstA.id, nextA.id, lastA.id]));
    assert.deepEqual(service.listTasks('group-a', projectB), []);

    await service.stopWorker({ conversationId: 'group-a', workerId: worker.id, cwd: projectA });
    await waitForTask(service, firstA.id, 'cancelled');
    await waitForTask(service, nextA.id, 'completed');
    assert.deepEqual(await queue('group-a', projectA), {});
    assert.equal(runs.get('a-next').resume, 'claude-a-first');
    assert.equal(runs.get('b-next').signal.aborted, false);
    assert.equal(service.getTask(nextB.id).status, 'running');
    releaseB.resolve();
    await waitForTask(service, nextB.id, 'completed');
  } finally {
    releaseB.resolve();
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('unnamed dispatch checks permissions, prefers matching members and searches beyond the Router shortlist', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-matching-')));
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const firstStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const modelSelection = { provider: 'fixture', model: 'text' };
  const followUpPrompt = Promise.withResolvers();
  const service = await createWorkerService({
    dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'project', path: workspace }] },
    models: { list: async () => [], select: async input => input, resolve: async input => ({ acceptsImages: input.model === 'image' }) },
    async run({ prompt }) {
      if (prompt === 'first') {
        firstStarted.resolve();
        await release.promise;
      }
      if (prompt.startsWith('follow up\n\n')) followUpPrompt.resolve(prompt);
      return { text: '完成' };
    },
  });
  try {
    for (let index = 0; index < 30; index++) {
      await service.saveWorker(undefined, { name: `调研专家 ${index}`, role: '调研', access: 'workspace-write' });
    }
    const frontEnd = { role: '前端开发', access: 'workspace-write', tags: ['响应式布局'] };
    const library = await service.saveWorker(undefined, { ...frontEnd, name: '前端专员', tags: ['响应式布局', 'CSS'],
      model: { ...modelSelection, model: 'image' } });
    const member = await service.saveWorker(undefined, { ...frontEnd, name: '前端成员' });
    const idle = await service.saveWorker(undefined, { ...frontEnd, name: '前端成员二' });
    const readOnly = await service.saveWorker(undefined, { ...frontEnd, name: '只读前端成员', access: 'read-only' });
    const conversationId = 'matching-members';
    for (const worker of [member, idle, readOnly]) await service.addSessionMember(conversationId, worker.id, workspace);
    await service.addSessionMember('other-chat', readOnly.id, workspace);
    const dispatch = (id, prompt, overrides) => service.dispatch({
      conversationId: id, submissionId: prompt, prompt, workspace, modelSelection,
      delegation: { access: 'workspace-write' }, capabilities: ['前端开发', '响应式布局', 'CSS'], ...overrides,
    });
    const first = await dispatch(conversationId, 'first');
    await firstStarted.promise;
    assert.equal(first.workerId, member.id);
    const followUp = await dispatch(conversationId, 'follow up', { continuationTaskId: first.id });
    assert.notEqual(followUp.id, first.id);
    assert.equal(followUp.workerId, member.id);
    assert.equal(followUp.status, 'queued');
    assert.equal(followUp.continuationTaskId, first.id);
    const second = await dispatch(conversationId, 'second');
    assert.equal(second.workerId, idle.id);
    assert.equal(second.status, 'queued');
    const fallback = await dispatch('other-chat', 'fallback');
    assert.equal(fallback.workerId, library.id);
    assert.ok(!service.sessionWorkers('other-chat', workspace).slice(0, 30).some(item => item.id === library.id));
    const imageTask = await dispatch(conversationId, 'image', { imageAttachments: [{ attachmentId: 'image' }] });
    assert.equal(imageTask.workerId, library.id);
    const imageFollowUp = await dispatch(conversationId, 'image follow up', {
      continuationTaskId: first.id, imageAttachments: [{ attachmentId: 'image' }],
    });
    assert.equal(imageFollowUp.workerId, library.id);
    const explicit = await dispatch(conversationId, 'explicit handoff', {
      continuationTaskId: first.id, workerName: idle.name, workerId: idle.id,
    });
    assert.equal(explicit.workerId, idle.id);
    await assert.rejects(dispatch('other-chat', 'foreign follow up', { continuationTaskId: first.id }), /当前会话找不到/u);
    await assert.rejects(dispatch(conversationId, 'unready evidence', { sourceTaskId: first.id }), /尚无可交接/u);
    await assert.rejects(dispatch(conversationId, 'no permission', { delegation: { access: 'full-access' } }), /没有匹配/u);
    await assert.rejects(dispatch(conversationId, 'no capability', { capabilities: ['数据库迁移'] }), /没有匹配/u);
    assert.equal(service.listTasks(conversationId, workspace).length, 6);
    release.resolve();
    await waitForTask(service, followUp.id, 'completed');
    assert.match(await followUpPrompt.promise, /"resultExcerpt":"完成"/u);
  } finally {
    release.resolve();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('website development reuses a general developer before creating a temporary worker', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-website-matching-')));
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const modelSelection = { provider: 'fixture', model: 'text' };
  const executions = [];
  const service = await createWorkerService({
    dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'project', path: workspace }] },
    models: { select: async model => model, resolve: async model => model },
    async run({ access }) {
      executions.push(access);
      return { text: '完成' };
    },
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const developer = await service.saveWorker('default-development', {
    name: '开发专家', role: '开发', tags: ['开发'], access: 'full-access', model: modelSelection,
  });
  const request = {
    conversationId: 'website', workspace, modelSelection,
    delegation: { access: 'workspace-write' }, capabilities: ['前端开发', '官网搭建', '页面设计', 'HTML/CSS'],
    submissionId: 'website', prompt: '根据现有资料搭建产品官网初版',
    temporaryWorker: { name: '官网开发', role: '前端开发工程师', tags: ['官网', '前端', '页面设计', '静态站点'] },
  };
  const task = await service.dispatch(request);
  assert.equal(task.workerId, developer.id);
  assert.equal(task.temporaryWorker, undefined);
  await waitForTask(service, task.id, 'completed');
  assert.deepEqual(executions, ['workspace-write']);

  const specialist = await service.saveWorker(undefined, { name: '官网工程师', role: '前端开发', access: 'workspace-write' });
  const other = await service.dispatch({ ...request, conversationId: 'another-website' });
  assert.equal(other.workerId, specialist.id);

  const unrelated = await service.dispatch({ ...request, conversationId: 'training', capabilities: ['课程开发', '培训材料'],
    temporaryWorker: { name: '课程开发', role: '课程设计' } });
  assert.equal(unrelated.temporaryWorker, true);
});

test('an analysis-only dispatch carries the user goal without opening file write approval', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-analysis-scope-')));
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const runs = [];
  const modelSelection = { provider: 'fixture', model: 'text' };
  const service = await createWorkerService({
    dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'project', path: workspace }] },
    models: { select: async model => model, resolve: async model => model },
    async run(input) {
      runs.push(input);
      return { text: '已梳理官网素材，待开发实现。' };
    },
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const worker = await service.saveWorker(undefined, { name: '官网策划', role: '产品', access: 'read-only' });
  const request = { workerName: worker.name, workerId: worker.id, conversationId: 'website', workspace, modelSelection,
    delegation: { access: 'read-only', role: worker.role }, prompt: '盘点资料并给出内容建议',
    sourceRequests: [{ id: 'website', text: '我想给我的产品写一个官网，资料放在当前目录。' }] };

  const planning = await service.dispatch({ ...request, submissionId: 'planning', analysisOnly: true });
  await waitForTask(service, planning.id, 'completed');
  assert.equal(runs[0].requestFileApproval, undefined);
  assert.equal(typeof runs[0].requestUserQuestions, 'function');
  assert.match(runs[0].prompt, /我想给我的产品写一个官网/u);
  assert.match(runs[0].prompt, /本次交办范围为只读分析/u);
  assert.doesNotMatch(runs[0].prompt, /盘点资料并给出内容建议/u);

  const implementation = await service.dispatch({ ...request, submissionId: 'implementation' });
  await waitForTask(service, implementation.id, 'completed');
  assert.equal(typeof runs[1].requestFileApproval, 'function');
});

test('a personal worker created from chat persists once and can be dispatched after restart', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-personal-worker-')));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'project');
  const skillDir = join(dataRoot, 'workers', 'claude', 'skills', 'layout-check');
  await Promise.all([mkdir(workspace), mkdir(skillDir, { recursive: true })]);
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: layout-check\ndescription: Check responsive layout\n---\nInspect the narrow screen.\n');
  const fixedModel = { provider: 'fixture-fixed', model: 'nova-pro' };
  const options = {
    dataRoot, workspaceRegistry: { list: () => [{ id: 'project', path: workspace }] },
    models: { list: async () => [
      { ...fixedModel, label: 'Nova Pro', providerLabel: '模拟供应商' },
      { ...fixedModel, provider: 'other', label: 'Nova Pro', providerLabel: '其他供应商' },
    ], select: async input => input, resolve: async () => ({}) },
    run: async () => ({ text: '窄屏验收完成。' }),
  };
  const conversationId = 'project-chat';
  const configuration = { name: '前端验收专家', role: '前端验收', category: '技术开发',
    description: '检查窄屏布局和交互。', prompt: '只读验收前端，发现问题只给建议。',
    tags: ['窄屏布局', '交互验收'], skills: ['layout-check'] };
  const request = { conversationId, cwd: workspace, requestId: 'create-worker', configuration };
  let service;
  try {
    service = await createWorkerService(options);
    assert.deepEqual((await service.findWorkerSkills('layout-check')).map(skill => skill.id), configuration.skills);
    assert.deepEqual(await service.findWorkerSkills('中文字幕审校，检查断句和时间轴'), []);
    await service.setMarketSkill(false, 'layout-check');
    assert.deepEqual(await service.findWorkerSkills('layout-check'), []);
    await service.setMarketSkill(true, 'layout-check');
    const [first, retry] = await Promise.all([service.createPersonalWorker(request), service.createPersonalWorker(request)]);
    assert.deepEqual(first, retry);
    assert.deepEqual(first, { ...configuration, id: first.id, access: 'read-only', model: null });
    assert.deepEqual(service.sessionMembers(conversationId, workspace), []);
    assert.deepEqual(service.listTasks(conversationId, workspace), []);
    await assert.rejects(service.createPersonalWorker({ ...request, requestId: 'other' }), /已有同名专家/u);
    await assert.rejects(service.createPersonalWorker({ ...request, cwd: root }), /请打开已添加的工作区/u);
    const second = { ...request, requestId: 'pinned-worker', configuration: { ...configuration, name: '固定模型专家' } };
    await assert.rejects(service.createPersonalWorker({ ...second, modelRequest: { name: 'Nova Pro' } }), /多个供应商/u);
    await assert.rejects(service.createPersonalWorker({ ...second, modelRequest: { name: 'Nova Missing' } }), /找不到指定/u);
    const pinned = await service.createPersonalWorker({ ...second, modelRequest: { name: 'Nova Pro', provider: '模拟供应商' } });
    assert.deepEqual(pinned.model, fixedModel);
    await service.close();
    service = await createWorkerService(options);
    assert.deepEqual(await service.createPersonalWorker({ ...request, configuration: { ...configuration, name: '不同的模型重试名称' } }), first);
    const task = await service.dispatch({ conversationId, workspace, submissionId: 'review', prompt: '验收页面',
      delegation: { access: 'read-only' }, capabilities: ['窄屏布局'], modelSelection: { provider: 'fixture', model: 'test' } });
    assert.equal(task.workerId, first.id);
    await waitForTask(service, task.id, 'completed');
    assert.deepEqual((await service.snapshot('another-project-chat', workspace)).workerUsage, { [first.id]: 1 });
    const fixed = await service.dispatch({ conversationId, workspace, submissionId: 'fixed', prompt: '按指定模型验收',
      workerName: pinned.name, modelSelection: { provider: 'fixture', model: 'test' } });
    assert.equal(fixed.model.model, fixedModel.model);
    assert.equal(fixed.model.provider, fixedModel.provider);
    await waitForTask(service, fixed.id, 'completed');
    await service.saveWorker(pinned.id, { ...pinned, model: null });
    assert.equal(service.listWorkers().find(worker => worker.id === pinned.id).model, null);
  } finally {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a temporary worker stays in its project conversation until a completed assignment is saved', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-temporary-worker-')));
  const workspace = join(root, 'project');
  const otherWorkspace = join(root, 'other-project');
  const dataRoot = join(root, 'data');
  const skillDir = join(dataRoot, 'workers', 'claude', 'skills', 'formula-check');
  await Promise.all([mkdir(workspace), mkdir(otherWorkspace), mkdir(skillDir, { recursive: true })]);
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: 公式核查\ndescription: 核对 Excel 公式与汇总口径\n---\nInspect formulas.\n');
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const options = {
    dataRoot, workspaceRegistry: { list: () => [
      { id: 'one', path: workspace }, { id: 'two', path: otherWorkspace },
    ] },
    models: { list: async () => [], select: async input => input, resolve: async () => ({}) },
    async run({ prompt, access, skills, systemPrompt }) {
      if (prompt === '检查公式') {
        started.resolve({ access, skills, systemPrompt });
        await release.promise;
      }
      return { text: '已交付核查结果。' };
    },
  };
  const conversationId = 'project-chat';
  const temporaryWorker = { name: '公式验收专家', role: 'Excel 公式验收', tags: ['公式验收'], prompt: '核对公式和汇总口径。' };
  const input = { conversationId, workspace, submissionId: 'inspect', prompt: '检查公式', capabilities: ['公式验收'],
    temporaryWorker, delegation: { access: 'workspace-write' }, modelSelection: { provider: 'fixture', model: 'test' } };
  let service;
  try {
    service = await createWorkerService(options);
    const [task, retry] = await Promise.all([service.dispatch(input), service.dispatch(input)]);
    assert.equal(task.id, retry.id);
    assert.equal(task.temporaryWorker, true);
    const run = await started.promise;
    assert.equal(run.access, 'read-only');
    assert.deepEqual(run.skills, ['formula-check']);
    assert.match(run.systemPrompt, /自行决定执行和验证方式/u);
    assert.doesNotMatch(run.systemPrompt, /核对公式和汇总口径/u);
    assert.equal(service.sessionMembers(conversationId, workspace)[0].temporary, true);
    assert.equal(service.listWorkers().some(worker => worker.id === task.workerId), false);
    const save = { conversationId, cwd: workspace, taskId: task.id };
    await assert.rejects(service.saveTemporaryWorker(save), /交付后/u);
    await assert.rejects(service.saveTemporaryWorker({ ...save, reminder: 'skip' }), /交付后/u);
    await assert.rejects(service.saveTemporaryWorker({ ...save, conversationId: 'other-chat' }), /当前会话找不到/u);
    await assert.rejects(service.addSessionMember('other-chat', task.workerId, otherWorkspace), /找不到这个专家/u);
    await assert.rejects(service.dispatch({ ...input, conversationId: 'other-chat', workspace: otherWorkspace,
      temporaryWorker: undefined }), /没有匹配/u);
    await assert.rejects(service.dispatch({ ...input, submissionId: 'full', delegation: { access: 'full-access' } }), /没有匹配/u);
    const followup = await service.dispatch({ ...input, submissionId: 'followup', prompt: '复查汇总表', continuationTaskId: task.id });
    assert.equal(followup.workerId, task.workerId);
    assert.equal(followup.status, 'queued');
    release.resolve();
    await waitForTask(service, followup.id, 'completed');
    await service.saveTemporaryWorker({ ...save, reminder: 'skip' });
    await service.close();
    service = await createWorkerService(options);
    assert.equal(service.getTask(task.id).workerSaveReminderDismissed, true);
    assert.equal(service.getTask(followup.id).workerSaveReminderDismissed, undefined);
    await assert.rejects(service.saveTemporaryWorker({ ...save, conversationId: 'other-chat', reminder: 'mute' }), /当前会话找不到/u);
    await service.saveTemporaryWorker({ ...save, taskId: followup.id, reminder: 'mute' });
    await service.close();
    service = await createWorkerService(options);
    const another = await service.dispatch({ ...input, submissionId: 'another', prompt: '再核对一项公式', continuationTaskId: task.id });
    assert.equal(another.workerId, task.workerId);
    assert.equal(another.workerSaveReminderDismissed, true);
    await waitForTask(service, another.id, 'completed');
    const [saved, savedAgain] = await Promise.all([service.saveTemporaryWorker(save), service.saveTemporaryWorker(save)]);
    assert.deepEqual(saved, savedAgain);
    assert.deepEqual(saved, { ...temporaryWorker, prompt: run.systemPrompt, id: task.workerId, model: null,
      access: 'read-only', skills: ['formula-check'] });
    assert.equal(service.getTask(task.id).savedWorkerName, saved.name);
    await service.deleteConversation(conversationId);
    const reused = await service.dispatch({ ...input, conversationId: 'other-chat', workspace: otherWorkspace,
      submissionId: 'reuse', prompt: '核对另一项目的公式', delegation: { access: 'read-only' } });
    assert.equal(reused.workerId, saved.id);
    assert.equal(reused.temporaryWorker, undefined);
    await waitForTask(service, reused.id, 'completed');
  } finally {
    release.resolve();
    await service?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('review dispatch snapshots same-conversation delivery and keeps the reviewer scope', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-review-')));
  const workspace = join(root, 'work');
  const otherWorkspace = join(root, 'other');
  await Promise.all([mkdir(workspace), mkdir(otherWorkspace)]);
  const selected = { provider: 'example', model: 'fixture' };
  const handoff = {
    verification: [{ check: '启动检查', outcome: 'passed', evidence: '启动返回预期页面。' }],
    artifacts: [{ label: '入口文件', ref: 'src/start.mjs' }],
  };
  const runs = [];
  const service = await createWorkerService({
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'work', path: workspace }, { id: 'other', path: otherWorkspace }] },
    models: { select: async model => model, resolve: async model => model },
    async run(input) {
      runs.push({ prompt: input.prompt, access: input.access });
      const output = '已更新项目入口，启动检查通过。';
      await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output, handoff });
      return { text: output };
    },
  });
  try {
    const [developer] = service.listWorkers();
    const reviewer = await service.saveWorker(undefined, { name: '启动复核专家', role: '审核测试', access: 'read-only' });
    const request = { conversationId: 'delivery', workspace, modelSelection: selected, turn: 1 };
    const attachment = { attachmentId: 'fixture', name: '原始需求.md', bytes: 12 };
    const source = await service.dispatch({ ...request, workerName: developer.name, workerId: developer.id,
      submissionId: 'implementation', title: '更新入口并按 Router 建议执行', prompt: '使用指定脚本更新启动入口。',
      sourceRequests: [{ id: 'implementation', text: '请按附件里的要求改启动入口。保留原启动命令。' }], fileAttachments: [attachment] });
    await waitForTask(service, source.id, 'completed');
    assert.match(runs[0].prompt, /请按附件里的要求改启动入口。保留原启动命令。/u);
    assert.doesNotMatch(runs[0].prompt, /使用指定脚本|按 Router 建议执行/u);
    assert.equal(service.getTask(source.id).title, source.title);
    assert.equal(service.getTask(source.id).prompt, source.prompt);
    const history = await service.readWorkerSession({ conversationId: request.conversationId, cwd: workspace, workerId: developer.id });
    assert.equal(history.entries.find(entry => entry.type === 'user' && entry.taskId === source.id).text,
      '请按附件里的要求改启动入口。保留原启动命令。');
    const review = { ...request, workerName: reviewer.name, workerId: reviewer.id, submissionId: 'review',
      prompt: '只运行指定脚本并用表格写复核结果。', sourceTaskId: source.id,
      sourceRequests: [{ id: 'review', text: '请独立复核刚才的交付，确认原启动命令仍可用。' }],
      delegation: { access: 'read-only', role: reviewer.role } };
    for (const scope of [{ conversationId: 'unrelated' }, { workspace: otherWorkspace }]) {
      await assert.rejects(service.dispatch({ ...review, ...scope }), /当前会话找不到/u);
    }
    const receiving = await service.dispatch(review);
    assert.equal((await service.dispatch(review)).id, receiving.id);
    await waitForTask(service, receiving.id, 'completed');
    assert.equal(service.getTask(receiving.id).sourceTaskId, source.id);
    assert.equal(runs[1].access, 'read-only');
    assert.match(runs[1].prompt, /请按附件里的要求改启动入口。保留原启动命令。/u);
    assert.match(runs[1].prompt, /请独立复核刚才的交付，确认原启动命令仍可用。/u);
    assert.doesNotMatch(runs[1].prompt, /指定脚本|用表格|按 Router 建议执行/u);
    const evidence = JSON.parse(runs[1].prompt.split('\n\n').at(-1));
    assert.equal(evidence.taskId, source.id);
    assert.equal(evidence.assignment, undefined);
    assert.deepEqual(evidence.handoff, handoff);
    assert.equal(evidence.resultExcerpt, '已更新项目入口，启动检查通过。');
    assert.ok(evidence.reportId);
    assert.equal(runs.length, 2);

    const replacement = await service.dispatch({ ...review, submissionId: 'redo', sourceTaskId: undefined,
      replacementTaskId: source.id, sourceRequests: [{ id: 'request-redo', text: '换质量专家按原材料重新核查。' }] });
    await waitForTask(service, replacement.id, 'completed');
    assert.equal(service.getTask(replacement.id).sourceTaskId, source.id);
    assert.deepEqual(service.getTask(replacement.id).sourceRequests.map(message => message.text),
      ['请按附件里的要求改启动入口。保留原启动命令。', '换质量专家按原材料重新核查。']);
    assert.match(runs[2].prompt, /换质量专家按原材料重新核查/u);
    assert.doesNotMatch(runs[2].prompt, /已更新项目入口|src\/start\.mjs/u);
    const saved = await inspectWorkerState(join(root, 'data'));
    assert.deepEqual(saved.tasks.find(task => task.id === replacement.id).fileAttachments, [attachment]);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('committed skill review takeover aborts the original and waits for its execution to exit', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-skill-takeover-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const selected = { provider: 'example', model: 'fixture' };
  const originalStarted = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const exitOriginal = Promise.withResolvers();
  const runs = [];
  let rejectModel = false;
  const service = await createWorkerService({
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'work', path: workspace }] },
    models: { select: async model => model, resolve: async model => {
      if (rejectModel) throw new Error('fixture model unavailable');
      return model;
    } },
    async run(input) {
      runs.push(input.prompt);
      if (runs.length === 1) {
        input.signal.addEventListener('abort', () => stopped.resolve(), { once: true });
        await input.onEvent({ type: 'activity', id: 'attachment-read', tool: 'read_attachment', state: 'running' });
        await input.onEvent({ type: 'activity', id: 'attachment-read', tool: 'read_attachment', state: 'completed' });
        originalStarted.resolve();
        await exitOriginal.promise;
      }
      return { text: '只读核查' };
    },
  });
  try {
    const developer = service.listWorkers().find(worker => worker.id !== skillAuthorId);
    const admin = service.listWorkers().find(worker => worker.id === skillAuthorId);
    const request = { conversationId: 'skill-review', workspace, modelSelection: selected, turn: 1, delegation: { access: 'read-only' } };
    const attachment = { attachmentId: 'fixture-document', name: 'UI优化.md', bytes: 10 };
    const original = await service.dispatch({ ...request, workerName: developer.name, workerId: developer.id,
      submissionId: 'first', prompt: '核查 UI优化.md', fileAttachments: [attachment],
      sourceRequests: [{ id: 'first', text: '看看文档里说的插件。' }] });
    await originalStarted.promise;
    const replacement = { ...request, workerName: admin.name, workerId: admin.id, turn: 2,
      submissionId: 'second', prompt: '核查这些技能能否装进 WorkPai',
      fileAttachments: [attachment], sourceRequests: [{ id: 'second', text: '要装进 WorkPai 的技能库' }],
      replacementTaskId: original.id, takeover: true };
    const unrelated = await service.dispatch({ ...replacement, submissionId: 'unrelated-doc',
      fileAttachments: [{ ...attachment, attachmentId: 'a-different-document' }] });
    assert.equal(unrelated.takeoverFromTaskId, undefined);
    assert.equal(service.getTask(original.id).status, 'running');
    await service.cancel(unrelated.id);
    rejectModel = true;
    await assert.rejects(service.dispatch(replacement), /model unavailable/u);
    rejectModel = false;
    assert.equal(service.getTask(original.id).status, 'running');
    const receiving = await service.dispatch(replacement);
    assert.equal((await service.dispatch(replacement)).id, receiving.id);
    await stopped.promise;
    const old = service.getTask(original.id);
    assert.equal(old.status, 'cancelled');
    assert.equal(old.transferredToTaskId, receiving.id);
    assert.equal(old.activity[0].state, 'completed');
    assert.equal(service.getTask(receiving.id).status, 'queued');
    assert.equal(runs.length, 1);
    exitOriginal.resolve();
    await waitForTask(service, receiving.id, 'completed');
    assert.equal(service.getTask(original.id).transferredToTaskId, receiving.id);
    assert.equal(service.pendingReports().filter(report => report.taskId === original.id && report.status).length, 1);
    assert.match(runs[1], /看看文档里说的插件/u);
    assert.match(runs[1], /read_attachment/u);
    assert.match(runs[1], /要装进 WorkPai 的技能库/u);
    assert.equal(runs.length, 2);
  } finally {
    exitOriginal.resolve();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
