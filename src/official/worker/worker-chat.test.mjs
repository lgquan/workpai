import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseSpeechTags } from 'voice/call-text';

import { createTestSession } from '../test/session-fixture.mjs';
import { createWorkerCompletions } from '../generated/worker-completion.js';
import { handleWorkerRequest } from './api.mjs';
import { bindClaudeSkills } from '../generated/worker/claude-skills.js';
import * as skillFiles from './skill-files.mjs';
import { ClaudeContextWindowError } from './claude.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { createWorkerService, projectWorkerId } from './service.mjs';
import { inspectWorkerState } from './worker-state-fixture.mjs';
import { createKnowledgeBase } from '../knowledge.mjs';
import { windowsDiagnosisSkill } from './native-skills.mjs';

const workerId = 'default-development';
const selectedModel = { provider: 'fixture', model: 'worker-fixture' };
const sdkSession = randomUUID();
const sessionPath = (conversation = 'session-main', worker = workerId) => `/conversations/${conversation}/workers/${worker}`;

async function workerFixture(t, run, { resolveModel = () => selectedModel, ...dependencies } = {}) {
  const tmp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(tmp, 'workpai-worker-chat-')));
  const workspace = join(root, 'work');
  const otherWorkspace = join(root, 'other');
  await Promise.all([mkdir(workspace), mkdir(otherWorkspace)]);
  const sessions = new Map([['session-main', workspace], ['session-unused', workspace], ['session-other', otherWorkspace]]);
  const sessionQuery = { async observeSession(id) {
    if (!sessions.has(id)) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
    return { header: { cwd: sessions.get(id) }, events: [], inheritedEventCount: 0, [Symbol.dispose]() {} };
  } };
  const history = new Map();
  const modelResolutions = [];
  const workspaces = new Map([
    ['work', { id: 'work', path: workspace, sessionIds: ['session-main', 'session-unused'] }],
    ['other', { id: 'other', path: otherWorkspace, sessionIds: ['session-other'] }],
  ]);
  const options = {
    dataRoot: join(root, 'data'), externalSkillDirectory: join(root, 'shared'), run,
    workspaceRegistry: { list: () => [...workspaces.values()], get: id => workspaces.get(id), archivedSessionIds: [] },
    models: { list: async () => [selectedModel], select: async selection => selection, resolve: async selection => selection },
    async readTranscript({ workspace: observedWorkspace, sessionId }) {
      assert.equal(observedWorkspace, workspace);
      return structuredClone(history.get(sessionId) ?? []);
    },
    ...dependencies,
  };
  let service = await createWorkerService(options);
  t.after(async () => {
    await service.close();
    assert.equal(dirname(root), tmp);
    await rm(root, { recursive: true, force: true });
  });
  return {
    get service() { return service; }, workspace, workspaces, history, modelResolutions, dataRoot: options.dataRoot,
    archivedSessionIds: options.workspaceRegistry.archivedSessionIds,
    async restart(rewriteState) {
      await service.close();
      if (rewriteState) await inspectWorkerState(options.dataRoot, rewriteState);
      service = await createWorkerService(options);
    },
    async request(path = '', method = 'GET', body) {
      const url = new URL(`http://localhost/api/worker${path}`);
      const direct = path.match(/^\/conversations\/([^/]+)\/workers\/([^/]+)(?:\/([^/]+)(\/messages)?)?$/u);
      const member = path.match(/^\/conversations\/([^/]+)\/members\/([^/]+)$/u);
      const control = path.match(/^\/conversations\/([^/]+)\/([^/]+)$/u);
      const select = id => { modelResolutions.push(id); return resolveModel(id); };
      try {
        if (direct) {
          const [, conversationId, workerId, id, messages] = direct;
          const scope = { conversationId, workerId, cwd: sessions.get(conversationId) };
          if (method === 'GET') return Response.json(id ? await service.readWorkerSession({ ...scope, id })
            : { sessions: await service.listWorkerSessions(scope) });
          if (Object.keys(body).some(key => key !== 'id' && key !== 'text')) return Response.json({ error: 'unexpected argument' }, { status: 400 });
          return messages ? Response.json({ session: await service.sendWorkerMessage({ ...scope, id, messageId: body.id, text: body.text, resolveModel: select }) })
            : Response.json({ session: await service.createWorkerSession({ ...scope, ...body, resolveModel: select }) }, { status: 201 });
        }
        if (member) return Response.json(await service.addSessionMember(member[1], member[2], sessions.get(member[1])));
        if (control?.[2] === 'project-execution') return Response.json(await service.updateProjectExecution({
          conversationId: control[1], cwd: sessions.get(control[1]), input: body, resolveModel: select,
        }));
        if (control && ['PUT', 'PATCH'].includes(method) && control[2] !== projectWorkerId) return Response.json({
          override: await service.saveSessionWorker(control[1], control[2], sessions.get(control[1]), body, method === 'PATCH'),
        });
        return handleWorkerRequest(service, new Request(url, {
          method, headers: { 'content-type': 'application/json', 'x-workpai-worker': '1' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }), sessionQuery);
      } catch (error) {
        if (!error.status) throw error;
        return Response.json({ error: error.message }, { status: error.status });
      }
    },
  };
}

async function responseJson(response, status = 200) {
  const value = await response.json();
  assert.equal(response.status, status, value.error);
  return value;
}

async function workerStatus(request, detail, status) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const body = await responseJson(await request(detail));
    if (body.session.status === status) return body;
    await delay(10);
  }
  assert.fail(`Worker chat did not reach ${status}`);
}

test('desktop reminders receive one commit per Worker turn and never enroll a Marina assignment', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = await workerFixture(t, async ({ promptId, prompt, onEvent }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    if (prompt === 'first') {
      started.resolve();
      await release.promise;
    }
    await onEvent({ type: 'chat-reasoning', id: promptId, text: '内部推理', partial: true });
    await onEvent({ type: 'chat-text', id: promptId, text: '中间进度', partial: true });
    const output = prompt === 'first' ? '[excited]**核对完成**。\r\n\r\n见[报表](file:///private.xlsx)。\n更多细节' : '更新完成。';
    await onEvent({ type: 'chat-turn', inputIds: [promptId], assistantId: prompt, status: 'completed', output });
    return { text: output, sessionId: sdkSession };
  }, { workerOnly: true });
  t.after(release.resolve);
  const { service, workspace } = fixture;
  const receipts = [];
  const notices = [];
  const completions = createWorkerCompletions({
    sessions: { get: () => ({ snapshotEvents: () => [{ type: 'session/title', data: { title: '核对月报' } }] }) },
    workspaceRegistry: { list: () => [...fixture.workspaces.values()], archivedSessionIds: fixture.archivedSessionIds },
  }, notice => notices.push(notice), { projectRun: service.projectRun, parseSpeechTags });
  const scope = { workerId: projectWorkerId, conversationId: 'session-main', cwd: workspace, resolveModel: () => selectedModel };
  const stop = service.onWorkerChanged((conversationId, worker, event) => {
    if (worker === projectWorkerId) completions.changed(conversationId, service.projectWorkerRunning(conversationId), event);
    if (event && worker === projectWorkerId) receipts.push({ ...event, running: service.projectWorkerRunning(conversationId) });
  });
  t.after(stop);
  const first = { ...scope, id: randomUUID(), fromProjectComposer: true, text: 'first' };
  const last = { ...first, id: randomUUID(), text: 'last' };
  await service.createWorkerSession(first);
  await started.promise;
  await service.createWorkerSession(last);
  await service.createWorkerSession(last);
  release.resolve();
  async function drain() {
    for (let i = 0; i < 200 && service.projectWorkerRunning(scope.conversationId); i++) await delay(10);
    assert.equal(service.projectWorkerRunning(scope.conversationId), false);
    await service.readWorkerSession(scope);
  }
  await drain();
  const assigned = { ...scope, id: randomUUID(), workspaceId: 'work', text: 'assigned' };
  await service.delegateProjectMessage(assigned);
  await drain();
  assert.deepEqual(receipts, [
    { type: 'submitted', runId: first.id, running: true, desktop: true, directory: workspace },
    { type: 'submitted', runId: last.id, running: true, desktop: true, directory: workspace },
    { type: 'completed', runId: first.id, running: true, messageId: 'assistant:first:' + sdkSession },
    { type: 'completed', runId: last.id, running: false, messageId: 'assistant:last:' + sdkSession },
    { type: 'submitted', runId: assigned.id, running: true, desktop: false, directory: workspace },
    { type: 'completed', runId: assigned.id, running: false, messageId: 'assistant:assigned:' + sdkSession },
  ]);
  assert.deepEqual(notices, [
    { conversationId: 'session-main', title: '核对月报', preview: '核对完成。\n见报表。' },
    { conversationId: 'session-main', title: '核对月报', preview: '更新完成。' },
  ]);
});

function bundledProjectSkill(name) {
  const invocation = { userInvocable: true, modelInvocable: true };
  if (name === 'office' || name === 'office-xlsx') return {
    name: 'office', provider: 'dsh-office', source: 'bundled', invocation, content: 'Office instructions',
  };
  if (name === windowsDiagnosisSkill && process.platform === 'win32') return {
    name, provider: 'dsh-windows-acl', source: 'bundled', invocation, content: 'Windows diagnosis instructions',
    resourceBase: { kind: 'directory', path: fileURLToPath(new URL(`./assets/${name}`,
      import.meta.resolve('@deepseek-ai/dsh-sandbox-windows-acl/package.json'))) },
  };
}

function bundledSummaries() {
  return ['office', windowsDiagnosisSkill].map(bundledProjectSkill).filter(Boolean)
    .map(({ content, ...summary }) => summary);
}

test('project composer loads bundled DSH skills by default, deduplicates explicit commands and preserves user text', async t => {
  const lookups = [];
  const runs = [];
  const fixture = await workerFixture(t, async input => {
    runs.push({ prompt: input.prompt, names: input.nativeSkills?.map(skill => skill.name) ?? [],
      defaults: input.defaultNativeSkills?.map(skill => skill.name) ?? [], requested: input.projectSkills.requested,
      diagnose: Boolean(input.diagnoseWindows) });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    return { sessionId: sdkSession, text: 'Done' };
  }, { listProjectSkills: bundledSummaries, async readProjectSkill(scope, cwd, name) {
    lookups.push({ scope, cwd, name });
    return bundledProjectSkill(name);
  } });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const diagnose = process.platform === 'win32';
  const windows = diagnose ? [windowsDiagnosisSkill] : [];
  const defaults = ['office', ...windows];
  const explicit = '/office /office /office-xlsx /unknown handle the attachment';
  for (const text of ['Continue normally', explicit, '@技能:install-guide 请检查配置', ...windows.map(name => '/' + name)]) {
    const id = randomUUID();
    await fixture.service.createWorkerSession({ ...scope, id, text, fromProjectComposer: true, resolveModel: () => selectedModel });
    await workerStatus(fixture.request, `${sessionPath(scope.conversationId, scope.workerId)}/${id}`, 'completed');
  }
  assert.deepEqual(lookups, ['office', 'office-xlsx', 'unknown', ...windows].map(name => ({ scope, cwd: fixture.workspace, name })));
  assert.deepEqual(runs, [
    { prompt: 'Continue normally', names: [], defaults, requested: [], diagnose },
    { prompt: explicit, names: ['office'], defaults: windows, requested: [], diagnose },
    { prompt: '@技能:install-guide 请检查配置', names: [], defaults, requested: ['install-guide'], diagnose },
    ...windows.map(name => ({ prompt: '/' + name, names: [name], defaults: ['office'], requested: [], diagnose })),
  ]);
  assert.equal(fixture.service.pendingInteractionCounts(scope.conversationId, scope.cwd).approvals, 0);
});

test('project defaults ignore namesakes and do not enable Windows diagnosis in read-only chats', async t => {
  const runs = [];
  let overrides = { source: 'user' };
  const fixture = await workerFixture(t, async input => {
    runs.push({ defaults: input.defaultNativeSkills?.map(skill => skill.name) ?? [], diagnose: Boolean(input.diagnoseWindows) });
    return { sessionId: sdkSession, text: 'Done' };
  }, { listProjectSkills() {
    if (!overrides) throw new Error('provider unavailable');
    return bundledSummaries().map(skill => ({ ...skill, ...overrides }));
  } });
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, resolveModel: () => selectedModel };
  const send = text => fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text });
  await send('普通对话');
  overrides = { provider: 'another-provider' };
  await send('继续');
  overrides = { invocation: { modelInvocable: false, userInvocable: true } };
  await send('检查仅限手动使用的技能');
  overrides = undefined;
  await send('注册表不可用');
  overrides = {};
  await fixture.service.saveSessionWorker(scope.conversationId, projectWorkerId, scope.cwd, { access: 'read-only' }, true);
  await send('只读查看');
  assert.deepEqual(runs.slice(0, 4), Array(4).fill({ defaults: [], diagnose: false }));
  assert.ok(runs[4].defaults.includes('office'));
  assert.equal(runs[4].diagnose, false);
});

test('the default Windows diagnostic requires approval even with full access and returns a report',
  { skip: process.platform !== 'win32', timeout: 15_000 }, async t => {
    let result, failure;
    const fixture = await workerFixture(t, async input => {
      try {
        assert.equal(typeof input.diagnoseWindows, 'function');
        await input.onEvent({ type: 'started', sessionId: sdkSession });
        await assert.rejects(input.diagnoseWindows('../other', input.signal), /当前工作区内/u);
        await assert.rejects(input.diagnoseWindows('declined', input.signal), /未获批准/u);
        result = await input.diagnoseWindows('approved', input.signal);
        return { sessionId: sdkSession, text: 'Done' };
      } catch (error) {
        // The user-facing Worker failure hides the original assertion or script error.
        failure = error;
        throw error;
      }
    }, { listProjectSkills: bundledSummaries });
    const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
    await mkdir(join(fixture.workspace, 'declined'));
    await mkdir(join(fixture.workspace, 'approved'));
    await fixture.service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access: 'full-access' }, true);
    const id = randomUUID();
    const task = fixture.service.runProjectWorker({ ...scope, id, text: '请诊断 Windows 工作区意外拒绝写入的问题',
      fromProjectComposer: true, resolveModel: () => selectedModel, signal: t.signal });
    for (const [directory, decision] of [['declined', 'deny'], ['approved', 'allow']]) {
      let approval;
      while (!approval) {
        const view = await Promise.race([task, fixture.service.snapshot(scope.conversationId, scope.cwd)]);
        if ('status' in view) assert.fail(failure ?? `Worker ended before the ${directory} approval: ${view.message ?? view.status}`);
        approval = view.workerApprovals?.[projectWorkerId]?.[0];
        if (!approval) await delay(20, undefined, { signal: t.signal });
      }
      assert.equal(approval.tool, 'WindowsSandboxDiagnosis');
      assert.equal(approval.path, join(scope.cwd, directory));
      assert.equal(approval.scope, scope.cwd);
      await fixture.service.decideFileApproval({ id: approval.id, conversationId: scope.conversationId, cwd: scope.cwd, decision });
    }
    const reply = await task;
    assert.ifError(failure);
    assert.equal(reply.status, 'completed', reply.message);
    assert.ok(result.report.startsWith(result.reportDirectory));
    assert.match(await readFile(result.report, 'utf8'), /"kind":"summary"/u);
    await workerStatus(fixture.request, `${sessionPath(scope.conversationId, scope.workerId)}/${id}`, 'completed');
  });

test('project chat reuses its Claude session and retains execution evidence without creating an old task', async t => {
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    calls.push({ prompt: input.prompt, resume: input.sessionId, access: input.access });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt === '实现官网布局') {
      await input.onEvent({ type: 'activity', id: 'website-write', tool: 'Write', target: 'index.html', state: 'running' });
      await input.onEvent({ type: 'activity', id: 'website-write', tool: 'Write', state: 'completed', resultPreview: '保存成功' });
    }
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    return { text: input.prompt, sessionId: sdkSession };
  });
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, resolveModel: () => selectedModel };
  const first = { ...scope, id: randomUUID(), text: '  先聊官网设计  ' };
  const [talk, duplicate] = await Promise.all([fixture.service.runProjectWorker(first), fixture.service.runProjectWorker(first)]);
  assert.deepEqual(duplicate, talk);
  assert.equal(talk.text, first.text.trim());
  assert.equal(calls[0].prompt, first.text);
  assert.equal(talk.taskId, undefined);
  assert.equal(fixture.service.listTasks(scope.conversationId).length, 0);

  const second = { ...scope, id: randomUUID(), text: '实现官网布局' };
  const execution = await fixture.service.runProjectWorker(second);
  assert.equal(execution.taskId, undefined);
  assert.equal(calls[1].resume, sdkSession);
  assert.equal(calls[1].access, 'workspace-write');
  assert.throws(() => fixture.service.getTask(second.id), { status: 404 });
  assert.equal(fixture.service.listTasks(scope.conversationId).length, 0);
  const worker = await fixture.service.readWorkerSession({ ...scope, workerId: projectWorkerId });
  assert.equal(worker.entries.find(entry => entry.toolUseId === 'website-write')?.text, '保存成功');
  assert.equal(fixture.service.pendingReports().length, 0);
  const snapshot = await fixture.service.snapshot(scope.conversationId, fixture.workspace);
  assert.equal(snapshot.projectWorker.id, projectWorkerId);
  assert.equal(worker.workerName, 'WorkPai Worker');
  assert.equal(snapshot.members.length, 0);
  assert.ok(!snapshot.workers.some(worker => worker.id === projectWorkerId));

  await fixture.restart();
  assert.deepEqual(await fixture.service.runProjectWorker(second), execution);
  assert.equal(calls.length, 2);
  await fixture.service.runProjectWorker({ ...scope, conversationId: 'session-unused', id: randomUUID(), text: '另一个会话' });
  assert.equal(calls[2].resume, undefined);
  assert.equal(fixture.service.projectWorkerWorkspace(fixture.workspace).id, 'work');
  await assert.rejects(fixture.service.runProjectWorker({ ...scope, cwd: join(fixture.workspace, 'unregistered'), id: randomUUID(), text: '未登记' }), /工作区/u);
});

test('project continuation targets the last stopped turn once and hands off evidence after a model change', async t => {
  const calls = [];
  const ready = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    calls.push({ prompt: input.prompt, sessionId: input.sessionId });
    await input.onEvent({ type: 'started', sessionId: calls.length < 3 ? sdkSession : randomUUID() });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (calls.length === 1) {
      await input.onEvent({ type: 'activity', id: 'write', tool: 'Write', target: 'index.html', state: 'running' });
      await input.onEvent({ type: 'activity', id: 'write', tool: 'Write', state: 'completed', resultPreview: 'saved hero layout' });
      ready.resolve();
      await once(input.signal, 'abort');
      throw input.signal.reason;
    }
    if (calls.length === 2) throw new Error('billing_error');
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: 'Done' });
    return { text: 'Done' };
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const resume = (id, resumeFrom, model = selectedModel) => fixture.service.createWorkerSession({
    ...scope, id, resumeFrom, resumeLanguage: 'en', fromProjectComposer: true, resolveModel: () => model,
  });
  const first = randomUUID();
  const detail = sessionPath(scope.conversationId, projectWorkerId) + '/' + first;
  await fixture.service.createWorkerSession({ ...scope, id: first, text: 'Implement the landing page',
    fromProjectComposer: true, resolveModel: () => selectedModel });
  await ready.promise;
  await assert.rejects(fixture.service.stopProjectRun({ ...scope, runId: randomUUID(), signal: t.signal }));
  await fixture.service.stopProjectRun({ ...scope, runId: first, signal: t.signal });
  await workerStatus(fixture.request, detail, 'cancelled');
  await fixture.restart();
  assert.equal((await fixture.service.readWorkerSession(scope)).session.resumeTaskId, first);
  const second = randomUUID();
  await Promise.all([
    resume(second, first),
    assert.rejects(resume(randomUUID(), first), { status: 409 }),
  ]);
  const failed = await workerStatus(fixture.request, detail, 'failed');
  assert.equal(calls[1].sessionId, sdkSession);
  assert.equal(failed.session.resumeTaskId, second);
  await fixture.restart();
  await resume(randomUUID(), second, { ...selectedModel, model: 'other' });
  const finished = await workerStatus(fixture.request, detail, 'completed');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].sessionId, undefined);
  assert.match(calls[2].prompt, /Implement the landing page/u);
  assert.match(calls[2].prompt, /saved hero layout/u);
  assert.equal(finished.session.resumeTaskId, undefined);
  assert.deepEqual(finished.entries.filter(row => row.type === 'user').map(row => row.text),
    ['Implement the landing page']);
  assert.equal(finished.entries.filter(row => row.type === 'resume').length, 2);
  assert.match(calls[1].prompt, /^Resume the interrupted task/u);
  const memory = await fixture.service.readProjectMemoryHistory(scope.conversationId, scope.cwd, t.signal);
  assert.deepEqual(memory.entries.map(row => row.text), ['Implement the landing page', 'Done']);
  assert.deepEqual(memory.turns.map(turn => turn.id), [`user:${first}`]);
  for (const live of [false, true]) {
    const session = createTestSession('project-resume');
    const history = createNativeWorkerHistory({ session, projectQueue: true });
    if (live) history.sync({ entries: [{ ...finished.entries[0], turnOutcome: undefined }], task: { status: 'running' } });
    history.sync(finished);
    assert.deepEqual(session.snapshotEvents().filter(event => event.type === 'user/message').map(event => event.data.id),
      [`user:${first}`]);
    assert.deepEqual(session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind),
      ['aborted', 'error', 'completed']);
  }
  await assert.rejects(resume(randomUUID(), second), { status: 409 });
});

test('an oversized project request keeps its entire catalog on the one fresh session retry and explains the limit', async t => {
  const requests = [];
  const f = await workerFixture(t, async input => {
    requests.push({ sessionId: input.sessionId, catalog: input.projectSkills.catalog });
    if (requests.length > 1) throw new ClaudeContextWindowError(true);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    return { text: 'OK', sessionId: sdkSession };
  }, { workerOnly: true });
  const path = join(f.dataRoot, 'workers', 'claude', 'skills', 'summary');
  const description = 'Long '.repeat(600).trim();
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'SKILL.md'), `---\nname: summary\ndescription: ${description}\n---\nRead later.`);
  const send = text => f.service.runProjectWorker({ conversationId: 'session-main', cwd: f.workspace,
    resolveModel: () => selectedModel, id: randomUUID(), text });
  assert.equal((await send('Hello')).status, 'completed');
  const rejected = await send('Continue');
  assert.equal(rejected.status, 'failed');
  assert.deepEqual(requests.map(call => call.sessionId), [undefined, sdkSession, undefined]);
  for (const call of requests) assert.deepEqual(call.catalog, [{ id: 'summary', name: 'summary', source: 'personal', description }]);
  assert.match(rejected.message, /更大.*上下文.*停用.*技能/u);
});

test('project continuation retains the request and accepted steering when the SDK rejects its prior session', { timeout: 5000 }, async t => {
  const calls = [];
  const started = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    calls.push({ prompt: input.prompt, sessionId: input.sessionId });
    if (calls.length === 2) throw new ClaudeContextWindowError(true);
    await input.onEvent({ type: 'started', sessionId: calls.length === 1 ? sdkSession : randomUUID() });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (calls.length === 1) {
      started.resolve();
      for await (const message of input.messages) {
        await input.onEvent({ type: 'chat-input', id: message.id, sameTurnAs: input.promptId, admittedAt: new Date().toISOString() });
        throw new Error('fixture service unavailable');
      }
    }
    return { text: 'Done' };
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace,
    fromProjectComposer: true, resolveModel: () => selectedModel };
  const first = randomUUID();
  const detail = sessionPath(scope.conversationId, projectWorkerId) + '/' + first;
  await fixture.service.createWorkerSession({ ...scope, id: first, text: 'Update the page' });
  await started.promise;
  await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), mode: 'steer', text: 'Keep the title' });
  await workerStatus(fixture.request, detail, 'failed');
  await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), resumeFrom: first });
  await workerStatus(fixture.request, detail, 'completed');
  assert.deepEqual(calls.map(call => call.sessionId), [undefined, sdkSession, undefined]);
  assert.match(calls[2].prompt, /Update the page.*Keep the title.*先核对/su);
});

async function newProjectChat(fixture, workspaceId, id = 'session-' + randomUUID()) {
  const workspace = fixture.workspaces.get(workspaceId);
  workspace.sessionIds.push(id);
  await fixture.service.initializeProjectPermission(id);
  return (await fixture.service.snapshot(id, workspace.path)).projectWorker.access;
}

test('project permissions remember the last explicit choice globally and keep existing chats independent', async t => {
  const fixture = await workerFixture(t, undefined, { workerOnly: true });
  const access = async id => (await responseJson(await fixture.request('?conversationId=' + id))).projectWorker.access;
  const change = async (id, value) => responseJson(await fixture.request('/conversations/' + id + '/' + projectWorkerId, 'PATCH', { access: value }));
  assert.equal(await access('session-main'), 'workspace-write');
  assert.deepEqual(await change('session-main', 'full-access'), { override: { access: 'full-access' } });
  assert.equal(await access('session-unused'), 'workspace-write');
  assert.equal(await access('session-other'), 'workspace-write');
  assert.equal(await newProjectChat(fixture, 'other', 'session-new'), 'full-access');
  await change('session-unused', 'read-only');
  await fixture.service.initializeProjectPermission('session-new');
  assert.equal((await fixture.service.snapshot('session-new', fixture.workspaces.get('other').path)).projectWorker.access, 'full-access');
  await fixture.service.initializeProjectPermission('session-new', true);
  assert.equal((await fixture.service.snapshot('session-new', fixture.workspaces.get('other').path)).projectWorker.access, 'read-only');
  assert.equal(await access('session-main'), 'full-access');
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { model: selectedModel }, true);
  await fixture.restart();
  assert.equal(await newProjectChat(fixture, 'work'), 'read-only');
  assert.equal(await newProjectChat(fixture, 'other'), 'read-only');
  assert.equal(await access('session-main'), 'full-access');
  await change('session-main', 'full-access');
  await fixture.restart();
  assert.equal(await newProjectChat(fixture, 'other'), 'full-access');
  await change('session-other', 'workspace-write');
  assert.equal(await newProjectChat(fixture, 'work'), 'workspace-write');
  assert.equal(await access('session-unused'), 'read-only');
});

test('project permission writes and new chat creation are ordered, and failed saves cannot change the default', async t => {
  const calls = [];
  let rejectSave = false;
  const fixture = await workerFixture(t, async input => {
    calls.push(input.access);
    return { text: 'Done', sessionId: randomUUID() };
  }, { workerOnly: true, defaultProjectPermission: () => 'read-only',
    beforeSave() { if (rejectSave) throw new Error('test write failed'); } });
  const change = access => fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access }, true);
  assert.equal(await newProjectChat(fixture, 'work'), 'read-only');
  rejectSave = true;
  await assert.rejects(change('full-access'), /test write failed/u);
  rejectSave = false;
  assert.equal((await fixture.service.snapshot('session-main', fixture.workspace)).projectWorker.access, 'read-only');
  assert.equal(await newProjectChat(fixture, 'other'), 'read-only');
  const [, access] = await Promise.all([change('full-access'), newProjectChat(fixture, 'other', 'session-new')]);
  assert.equal(access, 'full-access');
  await change('workspace-write');
  const cwd = fixture.workspaces.get('other').path;
  await fixture.service.runProjectWorker({ conversationId: 'session-new', cwd, id: randomUUID(), text: 'Run', resolveModel: () => selectedModel });
  assert.deepEqual(calls, ['full-access']);
  await fixture.service.initializeProjectPermission('session-new', true);
  assert.equal((await fixture.service.snapshot('session-new', cwd)).projectWorker.access, 'full-access');
  assert.equal(await newProjectChat(fixture, 'work'), 'workspace-write');
});

test('project permissions survive archive, drop deleted chats, and keep the global choice after project removal', async t => {
  const fixture = await workerFixture(t, undefined, { workerOnly: true });
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access: 'full-access' }, true);
  fixture.archivedSessionIds.push('session-main');
  await fixture.service.pruneProjectPermissions();
  fixture.archivedSessionIds.pop();
  assert.equal((await fixture.service.snapshot('session-main', fixture.workspace)).projectWorker.access, 'full-access');
  await fixture.service.deleteConversation('session-unused');
  fixture.workspaces.get('work').sessionIds.pop();
  await fixture.restart(state => assert.equal(Object.hasOwn(state.conversationPermissions, 'session-unused'), false));
  fixture.workspaces.delete('work');
  await fixture.service.pruneProjectPermissions();
  await fixture.restart(state => assert.equal(Object.hasOwn(state.conversationPermissions, 'session-main'), false));
  assert.equal(await newProjectChat(fixture, 'other'), 'full-access');
});

test('project permissions migrate each project and seed new chats from the last active conversation only once', async t => {
  const fixture = await workerFixture(t, undefined, { workerOnly: true });
  await fixture.restart(state => {
    delete state.conversationPermissions;
    delete state.lastProjectPermission;
    state.projectPermissions = { work: 'full-access', other: 'read-only' };
    const task = (conversationId, workspace, at, status) => ({ id: randomUUID(), workerId: projectWorkerId, conversationId,
      workspace, origin: 'direct', status: 'completed', chatInputs: [{ at, state: status }] });
    state.tasks.push(task('session-main', fixture.workspace, '2026-12-25T01:01:00Z', 'accepted'),
      task('session-other', fixture.workspaces.get('other').path, '2026-12-25T01:00:00Z', 'accepted'),
      task('session-other', fixture.workspaces.get('other').path, '2026-12-25T01:02:00Z', 'cancelled'));
  });
  assert.equal((await fixture.service.snapshot('session-unused', fixture.workspace)).projectWorker.access, 'full-access');
  assert.equal(await newProjectChat(fixture, 'other'), 'full-access');
  await fixture.service.saveSessionWorker('session-unused', projectWorkerId, fixture.workspace, { access: 'workspace-write' }, true);
  await fixture.restart(state => {
    assert.equal(state.projectPermissions, undefined);
    assert.equal(state.conversationPermissions['session-other'], 'read-only');
    assert.equal(state.conversationPermissions['session-main'], 'full-access');
  });
  assert.equal(await newProjectChat(fixture, 'work'), 'workspace-write');
});

test('project permission migration skips untouched and archived chats when inferring the last selection', async t => {
  const fixture = await workerFixture(t, undefined, { workerOnly: true });
  fixture.workspaces.set('untouched', { id: 'untouched', path: fixture.dataRoot, sessionIds: ['session-default'] });
  fixture.archivedSessionIds.push('session-other');
  await fixture.restart(state => {
    delete state.conversationPermissions;
    delete state.lastProjectPermission;
    state.projectPermissions = { other: 'read-only', work: 'full-access' };
    for (const [i, workspace] of [...fixture.workspaces.values()].entries()) {
      state.tasks.push({ id: randomUUID(), workerId: projectWorkerId, conversationId: workspace.sessionIds[0],
        workspace: workspace.path, origin: 'direct', status: 'completed',
        chatInputs: [{ at: new Date(1700000000000 + i * 1000).toISOString(), state: 'accepted' }] });
    }
  });
  assert.equal(await newProjectChat(fixture, 'other'), 'full-access');
  await fixture.restart(state => {
    assert.equal(state.conversationPermissions['session-default'], 'workspace-write');
    assert.equal(state.conversationPermissions['session-other'], 'read-only');
  });
});

test('legacy project permissions retain session choices and model settings without inferring full access from an idle project', async t => {
  const fixture = await workerFixture(t, undefined, { workerOnly: true });
  await fixture.restart(state => {
    delete state.conversationPermissions;
    delete state.lastProjectPermission;
    delete state.projectPermissions;
    state.overrides = [
      { conversationId: 'session-unused', workerId: projectWorkerId, settings: { access: 'read-only', model: selectedModel } },
      { conversationId: 'session-main', workerId: projectWorkerId, settings: { access: 'full-access' } },
    ];
  });
  assert.equal((await fixture.service.snapshot('session-unused', fixture.workspace)).projectWorker.access, 'read-only');
  assert.equal((await fixture.service.snapshot('session-main', fixture.workspace)).projectWorker.access, 'full-access');
  assert.equal(await newProjectChat(fixture, 'other'), 'workspace-write');
  await fixture.restart(state => {
    assert.deepEqual(state.overrides, [{ conversationId: 'session-unused', workerId: projectWorkerId, settings: { model: selectedModel } }]);
  });
});

test('project permission increases apply to future turns and parallel work keeps its own ceiling', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    calls.push(input.access);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    started.resolve(input.signal);
    await finish.promise;
    return { text: input.prompt, sessionId: sdkSession };
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace, resolveModel: () => selectedModel };
  async function submit(text, accessLimit) {
    const id = randomUUID();
    await fixture.service.createWorkerSession({ ...scope, text, id, accessLimit });
    return sessionPath(scope.conversationId, projectWorkerId) + '/' + id;
  }
  const first = await submit('First');
  const signal = await started.promise;
  const queued = await submit('Already queued');
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access: 'full-access' }, true);
  assert.equal(signal.aborted, false);
  finish.resolve();
  await workerStatus(fixture.request, first, 'completed');
  await workerStatus(fixture.request, queued, 'completed');
  await workerStatus(fixture.request, await submit('Parallel', 'workspace-write'), 'completed');
  await workerStatus(fixture.request, await submit('Next'), 'completed');
  assert.deepEqual(calls, ['workspace-write', 'workspace-write', 'workspace-write', 'full-access']);
});

test('project permission revocation stops active writes only in the selected chat', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const fixture = await workerFixture(t, async ({ signal, access }) => {
    started.resolve({ signal, access });
    await once(signal, 'abort');
    signal.throwIfAborted();
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const id = randomUUID();
  await fixture.service.createWorkerSession({ ...scope, id, text: 'Write', resolveModel: () => selectedModel });
  const active = await started.promise;
  assert.equal(active.access, 'workspace-write');
  await fixture.service.saveSessionWorker('session-unused', projectWorkerId, fixture.workspace, { access: 'read-only' }, true);
  assert.equal(active.signal.aborted, false);
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access: 'read-only' }, true);
  assert.equal(active.signal.aborted, true);
  await workerStatus(fixture.request, sessionPath(scope.conversationId, projectWorkerId) + '/' + id, 'cancelled');
});

test('project activity lookup reads the latest uncancelled direct chat input from Worker state', async t => {
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    return { text: input.prompt, sessionId: sdkSession };
  });
  const before = Date.now();

  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access: 'read-only' }, true);
  assert.equal(fixture.service.hasConversationHistory('session-main'), false);

  assert.equal(fixture.service.projectActivityAt('session-main', fixture.workspace), undefined);
  await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
    id: randomUUID(), text: '最近活动时间', resolveModel: () => selectedModel });

  const updatedAt = fixture.service.projectActivityAt('session-main', fixture.workspace);
  assert.ok(updatedAt >= before);
  assert.ok(updatedAt <= Date.now());
  assert.equal(fixture.service.projectActivityAt('session-other', fixture.workspace), undefined);
  await fixture.restart();
  assert.equal(fixture.service.hasConversationHistory('session-main'), true);
});

test('chat branches snapshot history through the selected reply, including inherited replies', async t => {
  const inherited = [
    { id: 'user:source', type: 'user', text: 'Inherited question', at: '2026-12-07T00:00:00.000Z',
      fileAttachments: [{ attachmentId: 'source-file', name: 'requirements.md' }] },
    { id: 'assistant:source', type: 'assistant', text: 'Inherited reply', at: '2026-12-07T00:00:01.000Z' },
  ];
  const fixture = await workerFixture(t, async input => {
    const text = `Reply to ${input.prompt}`;
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: text });
    return { text, sessionId: sdkSession };
  }, { worktrees: {
    executionDirectory: async (_sessionId, cwd) => cwd,
    continuation: () => ({ rows: inherited }),
    location: (_sessionId, cwd) => cwd,
  } });
  const { service, workspace } = fixture;
  const conversationId = 'session-main';
  for (const text of ['First question', 'Later question']) {
    await service.runProjectWorker({ conversationId, cwd: workspace, text, id: randomUUID(), resolveModel: () => selectedModel });
  }
  const { entries } = await service.readWorkerSession({ conversationId, cwd: workspace, workerId: projectWorkerId });
  const firstReply = entries.find(row => row.text === 'Reply to First question');
  const snapshot = messageId => service.snapshotProjectConversation(conversationId, workspace, undefined, messageId);
  assert.deepEqual((await snapshot(firstReply.id)).map(row => row.text),
    ['Inherited question', 'Inherited reply', 'First question', 'Reply to First question']);
  const fromInherited = await snapshot(entries[1].id);
  assert.deepEqual(fromInherited.map(row => row.id), inherited.map(row => row.id));
  assert.deepEqual(fromInherited[0].fileAttachments, inherited[0].fileAttachments);
  assert.equal((await snapshot()).at(-1).text, 'Reply to Later question');
  const memory = await service.readProjectMemoryHistory(conversationId, workspace, t.signal);
  assert.equal(memory.complete, true);
  assert.deepEqual(memory.entries.map(row => row.text),
    ['First question', 'Reply to First question', 'Later question', 'Reply to Later question']);
  assert.equal(memory.entries[1].id, firstReply.id);
  await assert.rejects(snapshot(entries[0].id), { status: 404 });
  await assert.rejects(snapshot('assistant:unrelated'), { status: 404 });
  fixture.archivedSessionIds.push(conversationId);
  assert.deepEqual(await service.readProjectMemoryHistory(conversationId, workspace, t.signal), memory);
  await assert.rejects(snapshot(), { status: 409 });
});

test('reopening a project keeps reused native message IDs distinct for chat, memory and branches', async t => {
  const first = randomUUID();
  const second = randomUUID();
  const segments = [sdkSession, randomUUID()];
  const removed = [];
  const fixture = await workerFixture(t, async input => {
    const sessionId = input.promptId === first ? segments[0] : segments[1];
    await input.onEvent({ type: 'started', sessionId });
    const text = 'Reply to ' + input.prompt;
    const at = new Date().toISOString();
    fixture.history.set(sessionId, [
      { type: 'user', id: 'user:' + input.promptId, text: input.prompt, at },
      { type: 'tool', id: 'tool:read', tool: 'Read', at, state: 'completed' },
      { type: 'assistant', id: 'assistant:reply', text, at },
    ]);
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], assistantId: 'reply', assistantIds: ['reply'],
      status: 'completed', output: text });
    return { text, sessionId };
  }, {
    worktrees: { executionDirectory: async (_id, cwd) => cwd, location: (_id, cwd) => cwd },
    deleteHistory: async (_dir, ids) => removed.push(...ids),
  });
  const conversationId = 'session-main';
  const cwd = fixture.workspace;
  const scope = { conversationId, cwd, workerId: projectWorkerId };
  for (const [id, text] of [[first, 'One'], [second, 'Two']]) {
    await fixture.service.runProjectWorker({ conversationId, cwd, id, text, resolveModel: () => selectedModel });
  }
  const before = await fixture.service.readWorkerSession(scope);
  await fixture.restart();
  const { session, entries } = await fixture.service.readWorkerSession(scope);
  assert.equal(session.id, before.session.id);
  assert.equal(session.sessionId, segments[1]);
  const replies = segments.map(id => 'assistant:reply:' + id);
  assert.deepEqual(entries.filter(row => row.type === 'assistant').map(row => row.id), replies);
  assert.deepEqual(entries.filter(row => row.type === 'tool').map(row => row.id), segments.map(id => 'tool:read:' + id));
  const memory = await fixture.service.readProjectMemoryHistory(conversationId, cwd, t.signal);
  assert.deepEqual(memory.turns.map(turn => turn.entries.map(row => row.id)), [
    ['user:' + first, replies[0]], ['user:' + second, replies[1]],
  ]);
  const branch = await fixture.service.snapshotProjectConversation(conversationId, cwd, t.signal, replies[0]);
  assert.deepEqual(branch.map(row => row.text), ['One', 'Reply to One']);
  await fixture.service.deleteConversation(conversationId);
  assert.deepEqual(removed, segments);
});

test('memory reads completed public replies in the bound execution directory', async t => {
  const base = 'session-main';
  const readOptions = [];
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    const first = new Date();
    const final = new Date(first.getTime() + 1).toISOString();
    fixture.history.set(sdkSession, [
      { id: 'assistant:progress', type: 'assistant', text: '先检查配置。', at: first.toISOString() },
      { id: 'assistant:delivery', type: 'assistant', text: '最终交付 390px。', at: final },
    ]);
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], assistantIds: ['progress', 'delivery'],
      assistantId: 'delivery', status: 'completed', output: '最终交付 390px。' });
    return { text: '最终交付 390px。', sessionId: sdkSession };
  }, {
    worktrees: {
      executionDirectory: (_id, workspace) => `${workspace}-worktree`,
      location: (_id, workspace) => `${workspace}-worktree`,
    },
    async readTranscript(options) {
      readOptions.push(options);
      return structuredClone(fixture.history.get(options.sessionId) ?? []);
    },
  });
  const { service, workspace } = fixture;
  const id = randomUUID();
  await service.runProjectWorker({ conversationId: base, cwd: workspace, id, text: '确认 390px', resolveModel: () => selectedModel });
  const { complete, entries, turns } = await service.readProjectMemoryHistory(base, workspace, t.signal);
  assert.equal(complete, true);
  assert.equal(readOptions.at(-1).workspace, `${workspace}-worktree`);
  assert.equal(readOptions.at(-1).forMemory, true);
  assert.deepEqual(entries.map(row => [row.id, row.text]), [
    [`user:${id}`, '确认 390px'], [`assistant:delivery:${sdkSession}`, '最终交付 390px。'],
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].id, `user:${id}`);
  assert.equal(turns[0].outcome, 'completed');
  assert.deepEqual(turns[0].entries, entries);
});

test('memory matches queued prompts to settled answers using their stored IDs', async t => {
  const firstStarted = Promise.withResolvers();
  const finishFirst = Promise.withResolvers();
  const history = [];
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt === 'first') {
      firstStarted.resolve();
      await finishFirst.promise;
    }
    const id = `reply-${input.prompt}`;
    const text = `answer to ${input.prompt}`;
    history.push({ id: `assistant:${id}`, type: 'assistant', text, at: new Date().toISOString() });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], assistantIds: [id], assistantId: id,
      status: 'completed', output: text });
    return { text, sessionId: sdkSession };
  }, { async readTranscript() { return structuredClone(history); } });
  const { service, workspace } = fixture;
  const conversationId = 'session-main';
  const send = text => service.runProjectWorker({ conversationId, cwd: workspace, id: randomUUID(), text, resolveModel: () => selectedModel });
  const first = send('first');
  await firstStarted.promise;
  const second = send('second');
  try {
    const read = () => service.readWorkerSession({ conversationId, workerId: projectWorkerId, cwd: workspace });
    let queued;
    for (let attempt = 0; attempt < 50 && !queued; attempt++) {
      queued = (await read()).entries.some(row => row.type === 'user' && row.text === 'second');
      if (!queued) await delay(5);
    }
    assert.ok(queued);
  } finally { finishFirst.resolve(); }
  await Promise.all([first, second]);
  const { turns } = await service.readProjectMemoryHistory(conversationId, workspace, t.signal);
  assert.deepEqual(turns.map(turn => turn.entries.map(row => row.text)), [['first', 'answer to first'], ['second', 'answer to second']]);
});

test('project turns start independently and wait only when they need the same execution directory', { timeout: 8000 }, async t => {
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const started = [];
  const written = [];
  const fixture = await workerFixture(t, async input => {
    started.push(input.prompt);
    if (input.prompt !== 'read') {
      await input.reserveWrite();
      written.push(input.prompt);
    }
    if (input.prompt === 'first') {
      writing.resolve();
      await Promise.race([release.promise, delay(7000, undefined, { signal: input.signal, ref: false })]);
    }
    return { text: input.prompt, sessionId: input.sessionId ?? randomUUID() };
  }, { worktrees: { executionDirectory: (id, workspace) => id === 'session-isolated' ? `${workspace}-isolated` : workspace,
    location: () => undefined } });
  const scope = { cwd: fixture.workspace, resolveModel: () => selectedModel };
  const send = (conversationId, text, id = randomUUID()) => fixture.service.runProjectWorker({ ...scope, conversationId, id, text });
  const first = send('session-main', 'first');
  try {
    await writing.promise;
    const follow = send('session-main', 'follow');
    const voiceAccepted = Promise.withResolvers();
    const read = fixture.service.sendWorkerVoice({ ...scope, conversationId: 'session-unused', workerId: projectWorkerId,
      id: randomUUID(), text: 'read', replyGuidance: 'spoken', onAccepted: voiceAccepted.resolve });
    assert.equal(await voiceAccepted.promise, false);
    assert.equal((await read).text, 'read');
    assert.equal((await send('session-isolated', 'isolated')).text, 'isolated');
    assert.deepEqual(started, ['first', 'read', 'isolated']);

    async function waitForWrite(conversationId) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const activity = await fixture.service.readProjectVoiceActivity({ ...scope, conversationId });
        if (activity?.phase === 'waiting-workspace-write') return activity;
        await delay(10);
      }
      assert.fail('Expected a workspace write wait');
    }
    const waiting = send('session-unused', 'cancelled');
    const activity = await waitForWrite('session-unused');
    const next = send('session-third', 'next writer');
    await waitForWrite('session-third');
    assert.deepEqual(written, ['first', 'isolated']);
    assert.equal(await fixture.service.stopProjectVoiceTask({ ...scope, conversationId: 'session-unused',
      taskId: activity.id, signal: t.signal }), true);
    assert.equal((await waiting).status, 'failed');
    release.resolve();
    assert.equal((await first).text, 'first');
    assert.equal((await next).text, 'next writer');
    assert.equal((await follow).text, 'follow');
    assert.deepEqual(written, ['first', 'isolated', 'next writer', 'follow']);
  } finally {
    release.resolve();
  }
});

test('WorkPai Worker retrieves only knowledge libraries currently granted to its registered project', async t => {
  const scopes = [];
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.lookupKnowledge({ query: '验收记录' });
    if (input.prompt === '查本项目授权的资料') {
      await input.lookupKnowledge({ query: '验收记录', libraryId: 'granted' });
      await assert.rejects(input.lookupKnowledge({ query: '验收记录', libraryId: 'other' }), { status: 403 });
    }
    return { text: '已查询', sessionId: sdkSession };
  }, { knowledge: {
    list: () => [{ id: 'granted' }, { id: 'other' }],
    detail: id => ({ id }),
    search(_input, { libraryIds }) { scopes.push(libraryIds); return { matches: [] }; },
  } });
  const send = text => fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
    resolveModel: () => selectedModel, id: randomUUID(), text });
  await send('查未分配的资料');
  await fixture.service.updateKnowledgeProjects('granted', ['work']);
  await fixture.service.updateKnowledgeProjects('other', ['other']);
  await fixture.restart();
  assert.deepEqual(fixture.service.projectKnowledgeLibraries(fixture.workspace), [{ id: 'granted' }]);
  await send('查本项目授权的资料');
  await fixture.service.updateKnowledgeProjects('granted', []);
  assert.deepEqual(fixture.service.projectKnowledgeLibraries(fixture.workspace), []);
  await send('重新查资料');
  assert.deepEqual(scopes, [[], ['granted'], ['granted'], []]);
});

test('project initialization reviews a scoped patch and rejects changes since it was reviewed', async t => {
  const add = '*** Begin Patch\n*** Add File: AGENTS.md\n+# 约定\n+运行 npm test\n*** End Patch';
  const update = '*** Begin Patch\n*** Update File: AGENTS.md\n@@\n 运行 npm test\n+提交前检查差异\n*** End Patch';
  const outcomes = [];
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt.startsWith('请初始化')) {
      assert.equal(input.access, 'read-only');
      assert.equal(input.requestFileApproval, undefined);
      await assert.rejects(input.proposeProjectInstructions(add.replace('AGENTS.md', 'package.json')));
      const patch = outcomes.length < 2 ? add : update;
      try { outcomes.push((await input.proposeProjectInstructions(patch)).status); }
      catch (error) { outcomes.push(error.status); }
    } else {
      assert.equal(input.proposeProjectInstructions, undefined);
    }
    return { text: '项目约定检查完成', sessionId: sdkSession };
  }, { workerOnly: true });
  const conversationId = 'session-main';
  const target = join(fixture.workspace, 'AGENTS.md');
  async function runInitialization(decision, beforeDecision, text = '/init-project') {
    const execution = fixture.service.runProjectWorker({ conversationId, cwd: fixture.workspace, id: randomUUID(), text,
      resolveModel: () => selectedModel });
    if (decision) {
      let question;
      for (let attempt = 0; attempt < 100 && !question; attempt++) {
        const snapshot = await responseJson(await fixture.request('?conversationId=' + conversationId));
        question = snapshot.workerQuestions[projectWorkerId]?.[0];
        if (!question) await delay(10);
      }
      assert.ok(question);
      assert.equal(fixture.service.projectActivity(fixture.workspace, new Set([conversationId]))[0].phase, 'question');
      assert.equal(question.projectInstructionsPatch, outcomes.length < 2 ? add : update);
      await assert.rejects(fixture.service.answerUserQuestions({ conversationId, cwd: fixture.workspace, id: question.id,
        expectedRunId: question.taskId, answers: [{ selected: [decision] }] }), /原会话确认/u);
      await beforeDecision?.();
      await responseJson(await fixture.request('/questions/' + question.id, 'POST', {
        conversationId, answers: [{ selected: [decision] }],
      }));
    }
    assert.equal((await execution).text, '项目约定检查完成');
  }
  await runInitialization(undefined, undefined, '先讨论项目怎么初始化');
  await runInitialization('取消');
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  await runInitialization('应用');
  assert.equal(await readFile(target, 'utf8'), '# 约定\n运行 npm test\n');
  const changed = '# 用户调整的约定\n运行 npm test\n';
  await runInitialization('应用', () => writeFile(target, changed));
  assert.equal(await readFile(target, 'utf8'), changed);
  await runInitialization('应用');
  assert.equal(await readFile(target, 'utf8'), changed + '提交前检查差异\n');
  await fixture.service.saveSessionWorker(conversationId, projectWorkerId, fixture.workspace, { access: 'read-only' }, true);
  await runInitialization();
  assert.deepEqual(outcomes, ['declined', 'saved', 409, 'saved', 'preview']);
  assert.equal(await readFile(target, 'utf8'), changed + '提交前检查差异\n');
});

test('WorkPai Worker exposes knowledge tools for arbitrary follow-ups and requires host confirmation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-worker-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const knowledge = await createKnowledgeBase(root);
  const library = knowledge.saveLibrary(undefined, { name: '测试' });
  const other = knowledge.saveLibrary(undefined, { name: '个人' });
  const note = knowledge.saveDocument(library.id, undefined, { title: 'README', text: '# 原文' });
  const folderToKeep = knowledge.saveFolder(library.id, undefined, { name: '旧资料' });
  const childNote = knowledge.saveDocument(library.id, undefined, { title: '原记录', text: '# 内容', folderId: folderToKeep.id });
  const privateNote = knowledge.saveDocument(other.id, undefined, { title: 'README', text: '# 私有原文' });
  let published;
  const reference = '嗯，刚提到的那份可以下架了。';
  const fixture = await workerFixture(t, async input => {
    assert.equal(input.access, 'read-only');
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    assert.equal(typeof input.manageKnowledge, 'function');
    assert.match(input.systemPrompt, /顶层资料库.*项目文件夹是当前工作区/u);
    assert.match(input.systemPrompt, /确认后删除单篇笔记.*库内文件夹和整库的删除由用户在知识库页面操作/u);
    if (input.prompt === reference) {
      await assert.rejects(input.manageKnowledge({ action: 'delete_note', libraryId: other.id, documentId: privateNote.id }), { status: 403 });
      const deletion = { action: 'delete_note', libraryId: library.id, documentId: note.id };
      await assert.rejects(input.manageKnowledge(deletion), { status: 403 });
      assert.equal(knowledge.document(library.id, note.id).text, note.text);
      await assert.rejects(input.manageKnowledge(deletion), { status: 403 });
    } else if (input.prompt === 'README 那份不用了，处理掉吧。') {
      assert.deepEqual(await input.manageKnowledge({ action: 'delete_note', libraryId: library.id, documentId: note.id }),
        { id: note.id, deleted: true });
      await assert.rejects(input.manageKnowledge({ action: 'delete_library', libraryId: library.id }));
    } else if (input.prompt === '清理旧资料文件夹') {
      await assert.rejects(input.manageKnowledge({ action: 'delete_folder', libraryId: library.id, folderId: folderToKeep.id }),
        { name: 'ZodError' });
      assert.equal(knowledge.document(library.id, childNote.id).folderId, folderToKeep.id);
    } else if (input.prompt === '给我找找我自己存的东西。') {
      const list = () => input.readKnowledge({ action: 'list_libraries', scope: 'personal' });
      assert.equal((await list()).entries.length, 2);
      assert.equal((await list()).entries.length, 2);
      assert.equal((await input.lookupKnowledge({ query: '私有原文', scope: 'personal' })).matches[0].documentId, privateNote.id);
    } else if (input.prompt === '给发布材料单开一套。') {
      const createdLibrary = await input.manageKnowledge({ action: 'create_library', name: '发布' });
      const folder = await input.manageKnowledge({ action: 'create_folder', libraryId: createdLibrary.id, name: '清单' });
      const created = await input.manageKnowledge({ action: 'create_note', libraryId: createdLibrary.id, folderId: folder.id,
        title: '第一份', text: '# 内容' });
      await input.manageKnowledge({ action: 'edit_note', libraryId: createdLibrary.id, documentId: created.id, title: '验收' });
      assert.equal(knowledge.document(createdLibrary.id, created.id).title, '验收');
      published = { libraryId: createdLibrary.id, documentId: created.id };
    } else if (input.prompt === '读取刚建的发布资料') {
      const result = await input.readKnowledge({ action: 'read_note', ...published });
      assert.equal(result.text, '# 内容');
      const search = await input.lookupKnowledge({ query: '验收', libraryId: published.libraryId });
      assert.equal(search.matches[0].documentId, published.documentId);
    } else if (input.prompt === '核对撤权') {
      await assert.rejects(input.readKnowledge({ action: 'read_note', ...published }), { status: 403 });
    } else {
      const list = await input.readKnowledge({ action: 'list_libraries' });
      assert.deepEqual(list.entries.map(entry => entry.id), [library.id]);
      await assert.rejects(input.readKnowledge({ action: 'read_note', libraryId: other.id, documentId: privateNote.id }), { status: 403 });
    }
    return { text: '已核对', sessionId: sdkSession };
  }, { workerOnly: true, knowledge });
  const { workspace, request } = fixture;
  await fixture.service.updateKnowledgeProjects(library.id, ['work']);
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, workspace, { access: 'read-only' }, true);
  async function send(text, decisions = [], conversationId = 'session-main') {
    const id = randomUUID();
    const outcome = fixture.service.runProjectWorker({ conversationId, cwd: workspace, resolveModel: () => selectedModel, id, text });
    const answered = new Set();
    for (const [index, selected] of decisions.entries()) {
      let question;
      for (let attempt = 0; attempt < 100 && !question; attempt++) {
        const snapshot = await responseJson(await request('?conversationId=' + conversationId));
        question = snapshot.workerQuestions[projectWorkerId]?.find(entry => !answered.has(entry.id));
        if (!question) await delay(10);
      }
      assert.ok(question, 'Missing confirmation ' + index + ' for ' + text);
      assert.equal(question.taskId, id);
      assert.match(question.questions[0].question, /允许/u);
      if (question.questions[0].question.includes('创建知识库')) assert.match(question.questions[0].question, /授权当前项目/u);
      answered.add(question.id);
      await responseJson(await request('/questions/' + question.id, 'POST', { conversationId, answers: [{ selected: [selected] }] }));
    }
    const result = await outcome;
    assert.equal(result.text, '已核对', JSON.stringify(result));
  }
  await send('查本项目资料');
  await send(reference, ['拒绝']);
  await send('清理旧资料文件夹');
  await fixture.restart();
  await send('README 那份不用了，处理掉吧。', ['允许一次']);
  await send('给我找找我自己存的东西。', ['允许一次']);
  await send('再查本项目资料');
  await send('给发布材料单开一套。', Array(4).fill('允许一次'));
  await send('读取刚建的发布资料');
  await fixture.restart();
  await fixture.service.initializeProjectPermission('session-unused', true);
  await send('读取刚建的发布资料', [], 'session-unused');
  const selectedProjects = () => fixture.service.knowledgeProjects(published.libraryId).filter(row => row.selected).map(row => row.id);
  assert.deepEqual(selectedProjects(), ['work']);
  assert.ok(fixture.service.projectKnowledgeLibraries(workspace).some(row => row.id === published.libraryId));
  assert.deepEqual(fixture.service.projectKnowledgeLibraries(fixture.workspaces.get('other').path), []);
  await fixture.service.updateKnowledgeProjects(published.libraryId, []);
  await send('核对撤权');
  await fixture.service.updateKnowledgeProjects(published.libraryId, ['work', 'other']);
  const original = fixture.workspaces.get('work');
  fixture.workspaces.delete('work');
  await fixture.service.pruneKnowledgeProjects();
  fixture.workspaces.set('work', original);
  assert.deepEqual(selectedProjects(), ['other']);
  await fixture.restart(state => {
    state.projectKnowledge[published.libraryId].push('removed-project');
    state.projectKnowledge['interrupted-creation'] = ['work'];
  });
  const restored = await inspectWorkerState(fixture.dataRoot);
  assert.deepEqual(restored.projectKnowledge, { [published.libraryId]: ['other'] });
  assert.equal(knowledge.document(published.libraryId, published.documentId).text, '# 内容');
  assert.equal(knowledge.document(other.id, privateNote.id).text, privateNote.text);
  assert.deepEqual(knowledge.detail(library.id).documents.map(document => document.id), [childNote.id]);
  await responseJson(await request(`/knowledge/${library.id}/folders/${folderToKeep.id}`, 'DELETE'));
  assert.deepEqual(knowledge.detail(library.id).documents, []);
});

test('WorkPai Worker inspects and updates disabled skills on request without making them available for use', async t => {
  const id = 'worker-test-skill';
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    const manage = input.skillManager;
    if (input.prompt === '帮我创建一个技能') {
      await manage({ action: 'create', id, description: '项目验证流程', body: '# 第一步' });
    } else if (input.prompt === '停用这个技能') {
      await manage({ action: 'disable', id });
    } else if (input.prompt === '修改这个技能') {
      assert.equal((await manage({ action: 'list' })).skills.find(skill => skill.id === id).enabled, false);
      const { markdown } = await manage({ action: 'read', id });
      await manage({ action: 'edit', id, markdown: markdown.replace('# 第一步', '# 更新过的步骤') });
    } else if (input.prompt === '删除知识库里的笔记，查看技能') {
      await assert.rejects(manage({ action: 'remove', id }), { status: 403 });
    } else if (input.prompt === '卸载这个技能') {
      await manage({ action: 'remove', id });
    } else {
      assert.deepEqual(input.projectSkills.catalog, []);
      await assert.rejects(manage({ action: 'read', id }), { status: 404 });
    }
    return { text: '已核对', sessionId: sdkSession };
  }, { workerOnly: true });
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access: 'read-only' }, true);
  for (const text of ['帮我创建一个技能', '停用这个技能', '修改这个技能', '执行项目验证', '删除知识库里的笔记，查看技能', '卸载这个技能']) {
    const result = await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
      resolveModel: () => selectedModel, id: randomUUID(), text });
    assert.equal(result.text, '已核对', `${text}: ${JSON.stringify(result)}`);
  }
  assert.ok(!(await fixture.service.marketSkills()).some(skill => skill.id === id));
});

test('project steering moves only the selected queue row and delivers direct input once to the running turn', { timeout: 6000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const settled = Promise.withResolvers();
  let admittedAt;
  const release = Promise.withResolvers();
  const runs = [];
  const received = [];
  const fixture = await workerFixture(t, async input => {
    runs.push(input.prompt);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (runs.length === 1) {
      started.resolve();
      for await (const message of input.messages) {
        received.push(message);
        if (received.length === 2) {
          await finish.promise;
          admittedAt = new Date().toISOString();
          for (const row of received) {
            await input.onEvent({ type: 'chat-input', id: row.id, sameTurnAs: input.promptId, admittedAt });
          }
          await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId, ...received.map(row => row.id)],
            status: 'completed', output: 'Updated' });
        }
      }
      settled.resolve();
      await release.promise;
    } else {
      await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    }
    return { text: input.prompt, sessionId: sdkSession };
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, workerId: projectWorkerId };
  const send = (id, text, mode = 'queue') => fixture.service.createWorkerSession({
    ...scope, id, text, mode, fromProjectComposer: true, resolveModel: () => selectedModel,
  });
  const steer = id => fixture.service.updateProjectQueue({ ...scope, itemId: 'user:' + id, action: { kind: 'steer' } });
  const session = createTestSession('project-steering');
  const history = createNativeWorkerHistory({ session, projectQueue: true });
  const sync = async () => history.sync(await fixture.service.readWorkerSession(scope));
  const inbox = target => session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced' && event.data.target === target)
    .reduce((items, { data }) => {
      items.splice(data.start, data.removedCount ?? 0, ...data.inserted.map(row => row.id));
      return items;
    }, []);
  const [first, waiting, selected, direct, late] = Array.from({ length: 5 }, () => randomUUID());
  try {
    await send(first, 'First');
    await started.promise;
    await send(waiting, 'Wait');
    await send(selected, 'Second');
    await sync();
    assert.deepEqual(inbox('next-turn'), ['user:' + waiting, 'user:' + selected]);
    await fixture.service.updateProjectQueue({ ...scope, itemId: 'user:' + selected,
      action: { kind: 'edit', content: [{ type: 'text', text: 'Edited' }] } });
    await Promise.all([steer(selected), steer(selected)]);
    const steerRemote = runId => fixture.service.steerProjectRun({ ...scope, workspaceId: 'work', runId, id: direct,
      text: 'Third', resolveModel: () => selectedModel });
    await assert.rejects(steerRemote(waiting), /该轮已变化/u);
    await Promise.all([steerRemote(first), steerRemote(first)]);
    await sync();
    assert.deepEqual(received, [{ id: selected, text: 'Edited' }, { id: direct, text: 'Third' }]);
    assert.deepEqual(inbox('next-turn'), ['user:' + waiting]);
    assert.deepEqual(inbox('next-step'), ['user:' + selected, 'user:' + direct]);
    finish.resolve();
    await settled.promise;
    await steer(waiting);
    await send(late, 'Late', 'steer');
    await sync();
    assert.deepEqual(inbox('next-step'), []);
    assert.deepEqual(inbox('next-turn'), ['user:' + waiting, 'user:' + late]);
    assert.deepEqual(session.snapshotEvents().filter(event => event.type === 'user/message').map(event => event.data.id),
      [first, selected, direct].map(id => 'user:' + id));
  } finally {
    finish.resolve();
    release.resolve();
  }
  await workerStatus(fixture.request, sessionPath(scope.conversationId, projectWorkerId) + '/' + first, 'completed');
  assert.deepEqual(runs, ['First', 'Wait', 'Late']);
  await fixture.restart();
  const { entries } = await fixture.service.readWorkerSession(scope);
  assert.deepEqual(entries.filter(row => row.steeredAfter === first).map(row => [row.id, row.at]),
    [['user:' + selected, admittedAt], ['user:' + direct, admittedAt]]);
  assert.deepEqual(entries.filter(row => row.type === 'user').map(row => row.id).sort(),
    [first, waiting, selected, direct, late].map(id => 'user:' + id).sort());
});

test('direct and subscribed runs publish independent health, clear on progress, and keep the same execution', async t => {
  const inputs = new Map();
  const ready = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: randomUUID() });
    await input.onEvent({ type: 'execution', stage: 'waiting-model' });
    inputs.set(input.promptId, input);
    if (inputs.size === 2) ready.resolve();
    await once(input.signal, 'abort');
    input.signal.throwIfAborted();
  });
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const ids = [randomUUID(), randomUUID()];
  const scope = { cwd: fixture.workspace, workerId: projectWorkerId, resolveModel: () => selectedModel };
  for (const [index, conversationId] of ['session-main', 'session-unused'].entries()) {
    await fixture.service.createWorkerSession({ ...scope, conversationId, id: ids[index], text: 'check' });
  }
  await ready.promise;
  for (let i = 0; i < 42; i++) {
    await inputs.get(ids[1]).onEvent({ type: 'chat-reasoning', id: 'a', text: 'tick ' + i });
    t.mock.timers.tick(15_000);
  }
  const run = () => fixture.service.projectRun(scope.cwd, 'session-main', ids[0]);
  assert.equal(run().health.code, 'model');
  assert.equal(run().status, 'running');
  const current = await fixture.service.readWorkerSession({ ...scope, conversationId: 'session-main' });
  assert.equal(current.task.health.alertId, run().health.alertId);
  assert.equal(fixture.service.projectRun(scope.cwd, 'session-unused', ids[1]).health, undefined);
  await inputs.get(ids[0]).onEvent({ type: 'chat-text', id: 'b', text: 'back' });
  assert.equal(run().health, undefined);
  assert.equal(run().status, 'running');
});

test('a repeated failure clears on successful edits, and only observed delivery evidence survives restart', async t => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const diagnostics = [];
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: randomUUID() });
    entered.resolve(input);
    await Promise.race([finish.promise, once(input.signal, 'abort')]);
    return { text: 'Everything passed.' };
  }, { diagnostics: { write: async (_, name, data) => {
    if (name === 'app.worker.health') diagnostics.push(data);
  } } });
  const id = randomUUID();
  const scope = { cwd: fixture.workspace, conversationId: 'session-main', workerId: projectWorkerId };
  await fixture.service.createWorkerSession({ ...scope, id, text: '改首页、完成英文适配、跑测试', resolveModel: () => selectedModel });
  const input = await entered.promise;
  const read = () => fixture.service.projectRun(scope.cwd, scope.conversationId, id);
  async function write(target, failure) {
    const event = { type: 'activity', tool: 'Write', id: randomUUID(), target };
    await input.onEvent({ ...event, state: 'running' });
    await input.onEvent({ ...event, state: failure ? 'failed' : 'completed', attempt: { kind: 'write', failure } });
  }
  for (let index = 0; index < 3; index++) await write('index.html', 'private_digest');
  const alertId = read().health.alertId;
  await write('index.html', 'private_digest');
  assert.equal(read().health.alertId, alertId);
  await write('index.html');
  assert.equal(read().health, undefined);
  await write('locales/en.json');
  assert.equal(read().verification, undefined);
  finish.resolve();
  for (let count = 0; count < 100 && read().status === 'running'; count++) await delay(10);
  assert.equal(read().status, 'completed');
  assert.deepEqual(diagnostics.map(row => row.outcome), ['repeat', 'tool-settled']);
  assert.ok(diagnostics.every(row => row.modelCalls === 0 && row.batchId === alertId && row.operationId === id));
  assert.doesNotMatch(JSON.stringify(diagnostics), /private_digest|index\.html/u);
  assert.match(read().verification, /已写入首页文件 index.html.*已写入英文资源 locales\/en.json.*测试待验证/u);
  const before = read();
  await fixture.restart(state => {
    assert.doesNotMatch(JSON.stringify(state.tasks), /private_digest/u);
  });
  assert.equal(read().verification, before.verification);
  assert.equal((await fixture.service.readWorkerSession(scope)).task.verification, before.verification);
});

test('only the registered project conversation exposes Worker panel rows, including settled agents', async t => {
  let standalone = false;
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.onEvent({ type: 'subagent', id: 'child', state: 'completed', label: 'Check worktree' });
    return { sessionId: sdkSession, text: 'done' };
  }, { isStandalone: () => standalone });
  const scope = { cwd: fixture.workspace, conversationId: 'session-main', workerId: projectWorkerId };
  const id = randomUUID();
  await fixture.service.createWorkerSession({ ...scope, id, text: 'Check', resolveModel: () => selectedModel });
  for (let i = 0; i < 100 && !fixture.service.projectRun(scope.cwd, scope.conversationId, id)?.reply; i++) await delay(10);
  const read = extra => fixture.service.readWorkerSession({ ...scope, includePanel: true, ...extra });
  assert.deepEqual((await read()).panelActivities.map(row => [row.label, row.state]), [['Check worktree', 'completed']]);
  assert.equal((await read({ conversationId: 'session-unused' })).panelActivities, undefined);
  assert.equal((await read({ metadataOnly: true })).panelActivities, undefined);
  assert.equal((await fixture.service.readWorkerSession(scope)).panelActivities, undefined);
  standalone = true;
  assert.equal((await read()).panelActivities, undefined);
});

test('a project stays active until dependent background runs settle, persisting each run and only one reply', async t => {
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    const report = (runId, status, extra) => input.onEvent({ type: 'background', taskId: 'child', taskType: 'local_agent',
      runId, status, ...extra });
    await report('one', 'running');
    await report('one', 'running', { parentTaskId: 'parent', toolUseId: 'tool' });
    await report('two', 'running');
    await report('one', 'completed');
    await report('one', 'running');
    ready.resolve();
    await finish.promise;
    await report('two', 'completed');
    return { sessionId: sdkSession, text: 'final' };
  });
  const runId = randomUUID();
  const scope = { cwd: fixture.workspace, conversationId: 'session-main', workerId: projectWorkerId };
  const read = () => fixture.service.projectRun(scope.cwd, scope.conversationId, runId);
  await fixture.service.createWorkerSession({ ...scope, id: runId, text: 'build', resolveModel: () => selectedModel });
  await ready.promise;
  try {
    assert.equal(read().phase, 'background');
    assert.equal(read().reply, undefined);
    assert.deepEqual(read().backgroundTasks.map(task => task.status), ['completed', 'running']);
    assert.equal(read().backgroundTasks[0].parentTaskId, 'parent');
  } finally { finish.resolve(); }
  for (let i = 0; i < 100 && !read().reply; i++) await delay(10);
  assert.equal(read().reply, 'final');
  await fixture.restart(state => {
    const task = state.tasks.find(task => task.id === runId);
    task.backgroundTasks.push({ taskType: 'local_service', status: 'ready' });
    state.activeServiceRuns = [runId];
  });
  assert.deepEqual(read().backgroundTasks.map(task => task.status), ['completed', 'completed', 'interrupted']);
  assert.equal(read().reply, 'final');
});

async function transientFixture(t, scenario) {
  const id = randomUUID();
  const calls = [];
  let report;
  let closed = 0;
  let model = selectedModel;
  const fixture = await workerFixture(t, async input => {
    assert.equal(calls.length, closed);
    calls.push(input);
    const at = new Date().toISOString();
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    fixture.history.set(sdkSession, calls.map(row => ({
      type: 'user', id: 'user:' + row.promptId, text: row.prompt, at,
    })));
    report({ type: 'start', requestId: 'request', at });
    if (calls.length > 1 && scenario !== 'exhausted') {
      const inputIds = [input.promptId];
      if (scenario === 'steer') {
        await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), text: 'keep the title', mode: 'steer' });
        for await (const message of input.messages) {
          await input.onEvent({ type: 'chat-input', id: message.id, sameTurnAs: input.promptId, admittedAt: at });
          inputIds.push(message.id);
          break;
        }
      }
      await input.onEvent({ type: 'chat-turn', inputIds, status: 'completed', output: 'done' });
      return { sessionId: sdkSession, text: 'done' };
    }
    if (scenario === 'write') await input.onEvent({ type: 'activity', state: 'running', id: 'write', tool: 'Write' });
    if (scenario === 'output') report({ type: 'output', requestId: 'request', at, outputKind: 'text' });
    if (scenario === 'switch') model = { ...selectedModel, model: 'changed' };
    report({ type: 'end', requestId: 'request', at, httpStatus: scenario === 'quota' ? 402 : 503 });
    await input.onEvent({ type: 'chat-turn', status: 'failed', inputIds: [input.promptId] });
    throw new Error('temporary');
  }, {
    resolveProjectModel: () => model,
    models: { select: async selection => selection, resolve: async selection => ({ ...selection, baseUrl: 'http://localhost:7' }) },
    async startGateway({ onModelActivity }) {
      report = onModelActivity;
      return { async close() { closed++; } };
    },
  });
  const scope = { cwd: fixture.workspace, conversationId: 'session-main', workerId: projectWorkerId,
    fromProjectComposer: true, resolveModel: () => selectedModel };
  await fixture.service.createWorkerSession({ ...scope, id, text: 'read this' });
  const read = () => fixture.service.readWorkerSession(scope);
  async function until(predicate) {
    for (let i = 0; i < 300; i++) {
      const view = await read();
      if (predicate(view.task)) return view;
      await delay(15);
    }
    assert.fail('Unexpected recovery state: ' + (await read()).task.status);
  }
  return { fixture, scope, id, calls, until };
}

test('safe model recovery is bounded, closes the first query and preserves one visible input and subscription ID', async t => {
  const { fixture, scope, id, calls, until } = await transientFixture(t, 'resume');
  await until(task => task.recovery);
  await assert.rejects(fixture.service.createWorkerSession({ ...scope, id: randomUUID(), resumeFrom: id }), { status: 409 });
  const { task, entries } = await until(task => task.status === 'completed');
  assert.equal(calls.length, 2);
  assert.equal(task.id, id);
  assert.equal(task.recovery.attemptId, calls[1].promptId);
  assert.notEqual(calls[1].promptId, id);
  assert.match(calls[1].prompt, /^继续处理/u);
  assert.equal(task.recovery.reason, 'HTTP_503');
  assert.equal(fixture.service.projectRun(scope.cwd, scope.conversationId, id).reply, 'done');
  assert.deepEqual(entries.filter(row => row.type === 'user').map(row => row.text), ['read this']);
  await fixture.restart();
  assert.equal(calls.length, 2);
});

test('quota, tool dispatch or partial output preclude automatic recovery', async t => {
  for (const scenario of ['quota', 'write', 'output']) {
    const { until, calls } = await transientFixture(t, scenario);
    assert.equal((await until(task => task.status === 'failed')).task.recovery, undefined);
    assert.equal(calls.length, 1);
  }
});

test('steering during recovery keeps the visible original input as its parent after restart', { timeout: 7500 }, async t => {
  const { fixture, scope, id, until } = await transientFixture(t, 'steer');
  await until(task => task.status === 'completed');
  await fixture.restart();
  const { entries, turnMetrics } = await fixture.service.readWorkerSession(scope);
  const users = entries.filter(row => row.type === 'user');
  assert.deepEqual(users.map(row => row.text), ['read this', 'keep the title']);
  assert.equal(users[1].steeredAfter, id);
  assert.deepEqual(turnMetrics.at(-1).inputIds.map(inputId => 'user:' + inputId), users.map(row => row.id));
});

test('user stop and shutdown cancel backoff; a crash before claim resumes once and after claim requires review', async t => {
  const { fixture, scope, calls, until, id } = await transientFixture(t, 'resume');
  await until(task => task.recovery);
  await fixture.service.stopProjectRun({ ...scope, runId: id, signal: AbortSignal.timeout(1000) });
  await until(task => task.status === 'cancelled');
  await fixture.restart();
  assert.equal(calls.length, 1);
  await fixture.restart(state => {
    const task = state.tasks.find(row => row.id === id);
    task.status = 'running';
    task.recovery.retryAt = new Date().toISOString();
  });
  fixture.service.recoverFollowUps();
  await until(task => task.status === 'completed');
  assert.equal(calls.length, 2);
  await fixture.restart(state => {
    state.tasks.find(row => row.id === id).status = 'running';
  });
  await until(task => task.status === 'interrupted');
  assert.equal(calls.length, 2);
  const closing = await transientFixture(t, 'resume');
  await closing.until(task => task.recovery);
  closing.fixture.service.beginShutdown();
  await closing.until(task => task.status === 'interrupted');
  await closing.fixture.restart();
  assert.equal(closing.calls.length, 1);
  await closing.until(task => task.status === 'interrupted');
  await closing.fixture.restart(state => {
    const task = state.tasks.find(row => row.id === closing.id);
    task.status = 'running';
    task.recovery.retryAt = new Date().toISOString();
  });
  await closing.until(task => task.status === 'queued');
  // Explicit exit before startup has scheduled the queue invalidates this retry.
  await closing.fixture.restart();
  await closing.until(task => task.status === 'interrupted');
  assert.equal(closing.calls.length, 1);
});

test('a changed model invalidates the delayed attempt and repeated failures consume only one retry', async t => {
  const changed = await transientFixture(t, 'switch');
  const failed = await transientFixture(t, 'exhausted');
  await changed.until(task => task.status === 'interrupted');
  await failed.until(task => task.status === 'failed');
  assert.equal(changed.calls.length, 1);
  assert.equal(failed.calls.length, 2);
});

test('one restart drain admits independent project chats, serializes siblings and ignores duplicate wakeups', { timeout: 5000 }, async t => {
  const barrier = Promise.withResolvers();
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    calls.push(input.prompt);
    await Promise.race([barrier.promise, once(input.signal, 'abort')]);
    input.signal.throwIfAborted();
    return { text: input.prompt, sessionId: randomUUID() };
  });
  const conversationId = 'session-main';
  const scope = { conversationId, cwd: fixture.workspace, workerId: projectWorkerId, resolveModel: () => selectedModel };
  await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), text: 'initial' });
  await fixture.restart(state => {
    const template = state.tasks[0];
    state.tasks = ['first', 'sibling', 'other'].map((text, index) => {
      const id = randomUUID();
      return { ...template, id, prompt: text, attemptInputId: id, status: 'queued', phase: 'queued',
        conversationId: index === 2 ? 'session-unused' : conversationId,
        chatInputs: [{ id, text, state: 'queued', at: template.createdAt }] };
    });
  });
  calls.length = 0;
  fixture.service.recoverFollowUps();
  fixture.service.recoverFollowUps();
  const waitFor = async count => {
    for (let n = 0; n < 100 && calls.length < count; n++) await delay(10);
    assert.equal(calls.length, count);
  };
  try {
    await waitFor(2);
    assert.deepEqual([...calls].sort(), ['first', 'other']);
  } finally { barrier.resolve(); }
  await waitFor(3);
  assert.equal(calls[2], 'sibling');
});

test('restart retires unsent follow-ups for archived conversations without dispatch', async t => {
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    calls.push(input.prompt);
    return { text: input.prompt, sessionId: sdkSession };
  });
  const { id } = await fixture.service.dispatch({ workerName: '开发专家', conversationId: 'session-main',
    workspace: fixture.workspace, prompt: '原任务', submissionId: 'archived', modelSelection: selectedModel });
  fixture.archivedSessionIds.push('session-main');
  await fixture.restart(state => {
    state.tasks[0].chatInputs.push({ id: randomUUID(), text: '待发送', followUpRequestId: 'waiting',
      state: 'queued', at: new Date().toISOString() });
  });
  calls.length = 0;
  fixture.service.recoverFollowUps();
  for (let n = 0; n < 100 && fixture.service.getTask(id).continuation.state === 'queued'; n++) await delay(10);
  assert.equal(fixture.service.getTask(id).continuation.state, 'not-delivered');
  assert.deepEqual(calls, []);
});

test('a pending Claude project message survives shutdown and starts once after recovery', async t => {
  const entered = Promise.withResolvers();
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    calls.push({ prompt: input.prompt, resume: input.sessionId });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt === '先处理当前任务') {
      entered.resolve();
      await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
      input.signal.throwIfAborted();
    }
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    return { text: input.prompt, sessionId: sdkSession };
  });
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, workerId: projectWorkerId, resolveModel: () => selectedModel };
  await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), text: '先处理当前任务' });
  await entered.promise;
  const id = randomUUID();
  await fixture.service.createWorkerSession({ ...scope, id, text: '接下来补做校验' });
  await fixture.service.updateProjectQueue({ ...scope, itemId: `user:${id}`,
    action: { kind: 'edit', content: [{ type: 'text', text: '接下来校验窄窗口' }] } });
  const removed = randomUUID();
  await fixture.service.createWorkerSession({ ...scope, id: removed, text: '忽略这条' });
  await fixture.service.updateProjectQueue({ ...scope, itemId: `user:${removed}`, action: { kind: 'remove' } });
  assert.equal(calls.length, 1);
  await fixture.restart();
  fixture.service.recoverFollowUps();
  await workerStatus(fixture.request, `${sessionPath(scope.conversationId, projectWorkerId)}/${id}`, 'completed');
  assert.deepEqual(calls, [
    { prompt: '先处理当前任务', resume: undefined },
    { prompt: '接下来校验窄窗口', resume: sdkSession },
  ]);
});

test('project voice projects only messages waiting behind earlier work into the native inbox', { timeout: 6000 }, async t => {
  const beforeFirstInput = Promise.withResolvers();
  const acceptFirstInput = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt === '查一下上海天气') {
      beforeFirstInput.resolve();
      await acceptFirstInput.promise;
    }
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    return { text: input.prompt, sessionId: sdkSession };
  }, { workerOnly: true });
  t.after(() => acceptFirstInput.resolve());
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, workerId: projectWorkerId, resolveModel: () => selectedModel };
  const session = createTestSession('project-voice-inbox');
  const history = createNativeWorkerHistory({ session, projectQueue: true });
  const sync = async () => history.sync(await fixture.service.readWorkerSession(scope));
  const inbox = () => session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced');
  const firstId = randomUUID();
  const first = fixture.service.sendWorkerVoice({ ...scope, id: firstId, text: '查一下上海天气', replyGuidance: '口语化' });
  await beforeFirstInput.promise;
  try {
    await sync();
    assert.equal(inbox().length, 0, 'idle voice input must not flash in the editable queue');
    assert.equal(session.snapshotEvents().some(event => event.type === 'turn/start'), false);
    const queued = Promise.withResolvers();
    const nextId = randomUUID();
    const next = fixture.service.sendWorkerVoice({ ...scope, id: nextId, text: '查完再查宁波', replyGuidance: '口语化', onAccepted: queued.resolve });
    assert.equal(await queued.promise, true);
    await sync();
    assert.deepEqual(inbox().flatMap(event => event.data.inserted.map(row => row.id)), [`user:${nextId}`]);
    acceptFirstInput.resolve();
    await Promise.all([first, next]);
    await sync();
    assert.equal(inbox().at(-1).data.removedCount, 1);
    assert.deepEqual(session.snapshotEvents().filter(event => event.type === 'user/message').map(event => event.data.id),
      [`user:${firstId}`, `user:${nextId}`]);
  } finally {
    acceptFirstInput.resolve();
  }
});

test('idle project voice reaches Claude and can be withdrawn while the first record is still being saved', { timeout: 6000 }, async t => {
  const saving = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  const inputId = randomUUID();
  let held = false;
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    sent.resolve(input);
    await new Promise(resolve => {
      if (input.signal.aborted) resolve();
      else input.signal.addEventListener('abort', resolve, { once: true });
    });
    input.signal.throwIfAborted();
  }, { workerOnly: true, async beforeSave(state) {
    if (!held && state.tasks.get(inputId)) {
      held = true;
      saving.resolve();
      await releaseSave.promise;
    }
  } });
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, workerId: projectWorkerId, resolveModel: () => selectedModel };
  const reply = fixture.service.sendWorkerVoice({ ...scope, id: inputId, text: '那下周呢？', replyGuidance: '口语化', onAccepted: accepted.resolve });
  try {
    await Promise.race([saving.promise, delay(1200, undefined, { ref: false }).then(() => { throw new Error('The admission write did not start'); })]);
    const input = await Promise.race([sent.promise, delay(1200, undefined, { ref: false }).then(() => { throw new Error('Claude waited for the admission write'); })]);
    assert.equal(input.prompt, '那下周呢？');
    assert.equal(await accepted.promise, false);
    const activity = await fixture.service.readProjectVoiceActivity(scope);
    assert.equal(activity.id, inputId);
    assert.equal(await fixture.service.withdrawProjectVoiceInput({
      ...scope, taskId: inputId, signal: AbortSignal.timeout(1000),
    }), true);
    assert.equal(input.signal.aborted, true);
  } finally {
    releaseSave.resolve();
  }
  assert.equal((await reply).status, 'failed');
});

test('Claude project voice receipts precede execution and stop only the identified active task in its own chat', { timeout: 6000 }, async t => {
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  const admitted = Promise.withResolvers();
  const executed = [];
  const fixture = await workerFixture(t, async input => {
    executed.push({ text: input.prompt, resume: input.sessionId });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt === '当前项目任务') {
      first.resolve(input.signal);
      await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
      input.signal.throwIfAborted();
    }
    if (input.prompt === '补测移动端') {
      next.resolve(input.signal);
      await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
      input.signal.throwIfAborted();
    }
    return { text: input.prompt, sessionId: sdkSession };
  }, { workerOnly: true });
  const { service, workspace: cwd } = fixture;
  const scope = { conversationId: 'session-main', cwd, workerId: projectWorkerId, resolveModel: () => selectedModel };
  const signal = new AbortController().signal;
  const firstId = randomUUID();
  const nextId = randomUUID();
  await service.createWorkerSession({ ...scope, id: firstId, text: '当前项目任务' });
  const firstSignal = await first.promise;
  assert.deepEqual(await service.readProjectVoiceActivity(scope), { id: firstId, phase: 'running', question: '当前项目任务' });
  const activity = service.projectActivity(cwd, new Set([scope.conversationId]));
  assert.equal(activity[0].phase, 'running');
  assert.equal(activity[0].prompt, undefined);
  assert.deepEqual(service.projectActivity(cwd, new Set(['session-unused'])), []);
  const reply = service.sendWorkerVoice({ ...scope, id: nextId, text: '补测移动端', onAccepted: admitted.resolve });
  assert.equal(await admitted.promise, true);
  assert.deepEqual(executed.map(run => run.text), ['当前项目任务']);
  assert.equal(await service.stopProjectVoiceTask({ ...scope, conversationId: 'session-unused', taskId: firstId, signal }), false);
  assert.equal(await service.stopProjectVoiceTask({ ...scope, taskId: nextId, signal }), false);
  assert.equal(firstSignal.aborted, false);
  assert.equal(await service.stopProjectVoiceTask({ ...scope, taskId: firstId, signal }), true);
  const nextSignal = await next.promise;
  assert.equal(await service.stopProjectVoiceTask({ ...scope, taskId: firstId, signal }), false);
  assert.equal(nextSignal.aborted, false);
  assert.equal(await service.stopProjectVoiceTask({ ...scope, taskId: nextId, signal }), true);
  assert.equal((await reply).status, 'failed');
  assert.deepEqual(executed.map(run => run.text), ['当前项目任务', '补测移动端']);
});

test('automatic read-aloud receives live composer text but no thinking, voice input or background work', async t => {
  const updates = [];
  const receipt = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { service, workspace: cwd } = await workerFixture(t, async ({ onEvent, promptId, prompt }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-reasoning', id: promptId, text: '内部推理', partial: true });
    await onEvent({ type: 'chat-text', id: promptId, text: '第一句。', partial: true });
    if (prompt === '主输入框') {
      receipt.resolve();
      await release.promise;
    }
    await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: '第一句。' });
    return { text: '第一句。', sessionId: sdkSession };
  }, { workerOnly: true, onProjectReply: (conversationId, event) => updates.push({ conversationId, ...event }) });
  const conversationId = 'session-main';
  const scope = { conversationId, cwd, workerId: projectWorkerId, resolveModel: () => selectedModel };
  const requestId = randomUUID();
  try {
    await service.createWorkerSession({ ...scope, id: requestId, text: '主输入框', fromProjectComposer: true });
    await receipt.promise;
    assert.deepEqual(updates, [
      { conversationId, requestId, type: 'start' },
      { conversationId, requestId, type: 'text', id: `assistant:${requestId}`, text: '第一句。', partial: true },
    ]);
  } finally { release.resolve(); }
  await service.createWorkerSession({ ...scope, id: randomUUID(), text: '后台工作' });
  await service.sendWorkerVoice({ ...scope, id: randomUUID(), text: '浮窗消息', replyGuidance: '口播' });
  assert.deepEqual(updates.slice(2), [{ conversationId, requestId, type: 'finish' }]);
});

test('voice continuation retracts a queued or pre-tool voice turn and leaves other project turns alone', { timeout: 6000 }, async t => {
  const started = new Map();
  const runSignal = text => started.get(text) ?? started.set(text, Promise.withResolvers()).get(text);
  const releaseTool = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    if (input.prompt === '已经使用工具') input.onToolStart();
    runSignal(input.prompt).resolve(input.signal);
    if (input.prompt === '已经使用工具') await releaseTool.promise;
    else await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
    input.signal.throwIfAborted();
    return { text: input.prompt, sessionId: sdkSession };
  }, { workerOnly: true });
  const { service, workspace: cwd } = fixture;
  const scope = { conversationId: 'session-main', cwd, workerId: projectWorkerId, resolveModel: () => selectedModel };
  const signal = new AbortController().signal;
  const withdraw = (taskId, conversationId = scope.conversationId) => service.withdrawProjectVoiceInput({ ...scope, conversationId, taskId, signal });
  const send = async text => {
    const id = randomUUID();
    const accepted = Promise.withResolvers();
    const reply = service.sendWorkerVoice({ ...scope, id, text, replyGuidance: '口播', onAccepted: accepted.resolve });
    return { id, reply, queued: await accepted.promise };
  };
  const textId = randomUUID();
  try {
    await service.createWorkerSession({ ...scope, id: textId, text: '独立文字任务' });
    const current = await runSignal('独立文字任务').promise;
    const queued = await send('排队的半句');
    assert.equal(queued.queued, true);
    assert.equal(await withdraw(queued.id, 'session-unused'), false);
    assert.equal(await withdraw(queued.id), true);
    assert.equal((await queued.reply).status, 'failed');
    assert.equal(await withdraw(textId), false);
    assert.equal(current.aborted, false);
    assert.equal(await service.stopProjectVoiceTask({ ...scope, taskId: textId, signal }), true);

    const first = await send('执行中的半句');
    const active = await runSignal('执行中的半句').promise;
    assert.equal(await withdraw(first.id), true);
    assert.equal(active.aborted, true);
    assert.equal((await first.reply).status, 'failed');

    const withTool = await send('已经使用工具');
    const toolSignal = await runSignal('已经使用工具').promise;
    assert.equal(await withdraw(withTool.id), false);
    assert.equal(toolSignal.aborted, false);
    releaseTool.resolve();
    assert.equal((await withTool.reply).status, 'completed');
    assert.equal(await withdraw(withTool.id), false);
    assert.equal(started.has('排队的半句'), false);
  } finally {
    releaseTool.resolve();
  }
});

test('a rejected skill creation cannot be shown as saved in the reply or restored chat', async t => {
  const text = '已创建技能 weekly-check。';
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await assert.rejects(input.skillManager({ action: 'create', id: 'weekly-check', description: '周报检查',
      markdown: '错误用法', source: '.', resources: [] }), /参数冲突/u);
    fixture.history.set(sdkSession, [{ id: 'assistant:answer', type: 'assistant', text, at: new Date().toISOString() }]);
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], assistantIds: ['answer'],
      assistantId: 'answer', status: 'completed', output: text });
    return { text, sessionId: sdkSession };
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const reply = await fixture.service.runProjectWorker({ ...scope, resolveModel: () => selectedModel,
    id: randomUUID(), text: '请创建技能 weekly-check，简介是周报检查' });
  assert.match(reply.text, /未能确认技能已创建/u);
  assert.doesNotMatch(reply.text, /已创建技能 weekly-check/u);
  await fixture.restart();
  const { entries } = await fixture.service.readWorkerSession(scope);
  assert.equal(entries.find(row => row.type === 'assistant').text, reply.text);
  assert.ok(!(await fixture.service.marketSkills()).some(row => row.installed));
});

test('unverified help, load and installation claims are corrected, successful retries use the real response', async t => {
  const fixture = await workerFixture(t, async ({ prompt, skillManager, onHelpLookup, projectSkills }) => {
    if (prompt.includes('加载')) {
      await assert.rejects(projectSkills.mount('missing', () => assert.fail('must not mount')), /未启用/u);
      return { text: '已加载 missing 技能，准备核对周报。' };
    }
    if (prompt.includes('计划模式') || prompt.includes('未知功能')) {
      onHelpLookup(false);
      if (prompt.includes('重试')) onHelpLookup(true);
      return { text: '已查阅使用指南，退出计划模式用 /plan off。' };
    }
    if (prompt.includes('市场')) {
      await assert.rejects(skillManager({ action: 'install', scope: 'market', id: 'prototype' }));
      return { text: '技能安装成功。' };
    }
    const params = { action: 'create', id: 'weekly-check', description: '周报检查', body: '核对周报' };
    await assert.rejects(skillManager({ ...params, source: '.' }));
    await skillManager(params);
    return { text: '已创建技能 weekly-check。' };
  }, { workerOnly: true });
  const send = async text => (await fixture.service.runProjectWorker({ conversationId: 'session-main',
    cwd: fixture.workspace, resolveModel: () => selectedModel, id: randomUUID(), text })).text;
  assert.match(await send('请查未知功能 xyz123'), /未能核实本版使用指南/u);
  const guide = await send('在 WorkPai 里怎么退出计划模式？请查使用指南，回答具体命令和版本。');
  assert.match(guide, /《WorkPai 使用指南》.*计划模式/u);
  assert.match(guide, /\/plan off/u);
  assert.match(await send('重试退出计划模式'), /plan off/u);
  assert.match(await send('请加载 missing 技能'), /未能确认技能已加载/u);
  assert.match(await send('从市场安装 tdd'), /未能确认技能已安装/u);
  assert.equal(await send('请创建技能 weekly-check'), '已创建技能 weekly-check。');
});

test('a mixed market batch reports each real outcome instead of a blanket success', async t => {
  const fixture = await workerFixture(t, async ({ skillManager }) => {
    await skillManager({ action: 'install', scope: 'market', ids: ['code-review', 'tdd'] });
    await skillManager({ action: 'install', scope: 'market', id: 'prototype' });
    return { text: '所有技能已成功安装并启用。' };
  }, { workerOnly: true });
  const folder = join(fixture.dataRoot, 'workers', 'claude', 'skills', 'code-review');
  await mkdir(folder);
  await writeFile(join(folder, 'SKILL.md'), 'personal');
  await fixture.service.setMarketSkill(true, 'tdd');
  await fixture.service.setMarketSkill(false, 'tdd');
  const result = await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
    resolveModel: () => selectedModel, id: randomUUID(), text: '从市场安装 code-review、tdd 和 prototype' });
  assert.doesNotMatch(result.text, /所有技能已成功/u);
  assert.match(result.text, /code-review.*冲突/u);
  assert.match(result.text, /tdd.*保留停用/u);
  assert.match(result.text, /prototype.*已安装/u);
});

test('settings advice uses only available model choices and independent review gets a read-only turn', async t => {
  const runs = [];
  const fixture = await workerFixture(t, async input => {
    runs.push(input);
    return { text: '已核对' };
  }, { workerOnly: true, models: {
    list: async () => [{ ...selectedModel, label: 'Local example', apiKey: 'secret-marker',
      reasoning: { efforts: ['low', 'medium'], defaultEffort: 'medium' } }],
    select: async selection => selection, resolve: async selection => selection,
  } });
  const send = async text => {
    const result = await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
      resolveModel: () => selectedModel, id: randomUUID(), text });
    assert.equal(result.text, '已核对');
    const run = runs.at(-1);
    // The SDK adds the system skill bodies once, after this per-turn context.
    assert.doesNotMatch(run.systemPrompt, /skill_content name="(?:task-settings|independent-review)"/u);
    return run;
  };
  const advice = await send('这个任务怎样降低模型耗时，怎么选推理强度？');
  assert.match(advice.systemPrompt, /本轮设置与可用选项/u);
  assert.match(advice.systemPrompt, /Local example.*low.*medium/u);
  assert.doesNotMatch(advice.systemPrompt, /secret-marker/u);
  assert.match((await send('这个任务想快一点，有哪些模型和推理选项？')).systemPrompt, /Local example/u);
  assert.equal((await send('请对结果表格做一次独立审查')).access, 'read-only');
  assert.equal((await send('给项目写一份使用手册')).access, 'workspace-write');
  await fixture.service.saveSessionWorker('session-main', projectWorkerId, fixture.workspace, { access: 'full-access' }, true);
  const review = await send('请独立审查这份交付文档');
  assert.equal(review.independentReview, true);
  assert.match(review.systemPrompt, /本轮为独立审查/u);
  assert.doesNotMatch(review.systemPrompt, /本轮设置与可用选项|Local example/u);
  assert.equal(review.access, 'read-only');
  for (const key of ['requestFileApproval', 'workspaceTools', 'reserveWrite', 'manageKnowledge', 'diagnoseWindows',
    'connectors', 'startParallelWork', 'sidebarBrowser']) assert.equal(review[key], undefined, key);
  await assert.rejects(review.skillManager({ action: 'create', id: 'check', description: 'test', body: 'test' }), /只读/u);
  for (const text of ['不需要独立审查，请修改文档', '分析模型耗时日志并修复计时器',
    '请写一篇独立审查指南', '请对这个项目做介绍，无需独立审查']) {
    const normal = await send(text);
    assert.equal(normal.independentReview, false);
    assert.equal(normal.access, 'full-access');
    assert.doesNotMatch(normal.systemPrompt, /本轮为独立审查|本轮设置与可用选项|Local example/u);
  }
});

test('an install receipt allows immediate use and a later catalog cannot override revocation', async t => {
  const fixture = await workerFixture(t, async input => {
    const skills = bindClaudeSkills(skillFiles).createClaudeSkills({
      configRoot: input.configDir, skills: input.skills, projectSkills: input.projectSkills,
      signal: input.signal, reloadSkills: () => undefined,
    });
    try {
      await skills.mount();
      if (input.prompt.startsWith('从市场安装')) {
        assert.deepEqual(input.projectSkills.catalog, []);
        const receipt = await input.skillManager({ action: 'install', scope: 'market', id: 'tdd' });
        assert.equal(receipt.status, 'installed');
        assert.equal((await skills.useSkill(receipt.id)).id, 'tdd');
        assert.equal(skills.hasSkill('tdd'), true);
      } else {
        assert.deepEqual(input.projectSkills.catalog.map(row => row.id), ['tdd']);
        assert.equal(skills.hasSkill('tdd'), true);
        await fixture.service.setMarketSkill(false, 'tdd');
        assert.equal(skills.hasSkill('tdd'), false);
        await assert.rejects(skills.useSkill('tdd'), /未启用/u);
      }
    } finally { await skills.close(); }
    return { text: '已核对' };
  }, { workerOnly: true });
  for (const text of ['从市场安装 tdd。安装后立即使用它。', '核对当前技能']) {
    const result = await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
      resolveModel: () => selectedModel, id: randomUUID(), text });
    assert.equal(result.status, 'completed', JSON.stringify(result));
  }
});

test('a market choice authorizes only the selected ID for the current turn', async t => {
  const fixture = await workerFixture(t, async ({ prompt, promptId, signal, requestUserQuestions, skillManager }) => {
    const install = id => skillManager({ action: 'install', scope: 'market', id });
    if (prompt === '就装它') {
      await assert.rejects(install('tdd'));
    } else {
      await requestUserQuestions({ toolUseId: promptId, signal, questions: [{
        header: '技能市场', question: '要安装哪些市场技能？', multiSelect: true,
        options: [{ label: 'tdd', description: '测试驱动开发' }, { label: 'code-review', description: '审查' }],
      }] });
      await assert.rejects(install('code-review'));
      await assert.rejects(skillManager({ action: 'install', source: 'other.zip' }), /仅确认了市场/u);
      assert.equal((await install('tdd')).status, 'installed');
    }
    return { text: '已核对' };
  }, { workerOnly: true });
  const conversationId = 'session-main';
  const run = text => fixture.service.runProjectWorker({ conversationId, cwd: fixture.workspace,
    resolveModel: () => selectedModel, id: randomUUID(), text });
  const first = run('请帮我装个能做测试的技能');
  let question;
  for (let attempt = 0; attempt < 100 && !question; attempt++) {
    question = (await responseJson(await fixture.request('?conversationId=' + conversationId))).workerQuestions[projectWorkerId]?.[0];
    if (!question) await delay(10);
  }
  assert.ok(question);
  await responseJson(await fixture.request('/questions/' + question.id, 'POST', { conversationId, answers: [{ selected: ['tdd'] }] }));
  assert.match((await first).text, /已核对/u);
  assert.equal((await run('就装它')).text, '已核对');
  assert.deepEqual((await fixture.service.marketSkills()).filter(row => row.installed).map(row => row.id), ['tdd']);
});

test('a later objection in the market selection or a live turn cancels earlier install permission', { timeout: 6000 }, async t => {
  const started = Promise.withResolvers();
  const checked = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    try {
      if (input.prompt.includes('code-review')) {
        await input.requestUserQuestions({ toolUseId: input.promptId, signal: input.signal, questions: [{
          header: '技能市场', question: '要安装哪些市场技能？', multiSelect: true,
          options: [{ label: 'tdd', description: '测试驱动开发' }, { label: 'code-review', description: '审查' }],
        }] });
        await assert.rejects(input.skillManager({ action: 'install', scope: 'market', id: 'code-review' }), /未确认/u);
      } else {
        started.resolve();
        for await (const row of input.messages) {
          assert.equal(row.text, '取消安装');
          await assert.rejects(input.skillManager({ action: 'install', scope: 'market', id: 'tdd' }), /用户已补充要求/u);
          checked.resolve();
          break;
        }
      }
      return { text: '已核对' };
    } catch (error) {
      checked.reject(error);
      throw error;
    }
  }, { workerOnly: true });
  const conversationId = 'session-main';
  const scope = { conversationId, cwd: fixture.workspace, workerId: projectWorkerId, resolveModel: () => selectedModel };
  const first = fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text: '从市场安装 code-review' });
  let question;
  for (let attempt = 0; attempt < 100 && !question; attempt++) {
    question = (await responseJson(await fixture.request('?conversationId=' + conversationId))).workerQuestions[projectWorkerId]?.[0];
    if (!question) await delay(10);
  }
  assert.ok(question);
  await responseJson(await fixture.request('/questions/' + question.id, 'POST', { conversationId,
    answers: [{ selected: ['code-review'], custom: '先不要安装' }] }));
  assert.equal((await first).text, '已核对');
  await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), text: '安装市场里的 tdd', fromProjectComposer: true });
  await started.promise;
  await fixture.service.createWorkerSession({ ...scope, id: randomUUID(), text: '取消安装', mode: 'steer', fromProjectComposer: true });
  await checked.promise;
  assert.ok(!(await fixture.service.marketSkills()).some(row => row.installed));
});

test('market lookup, explicit batch authorization and personal discovery stay independent across turns', async t => {
  const fixture = await workerFixture(t, async ({ skillManager, prompt }) => {
    const listed = await skillManager({ action: 'list', scope: 'market', query: '代码审查' });
    assert.ok(listed.skills.some(row => row.id === 'code-review'));
    const install = ids => skillManager({ action: 'install', scope: 'market', ids });
    if (prompt === '从市场安装 代码审查 和 tdd') {
      await assert.rejects(install(['tdd', 'liquid-glass']));
      const batch = await install(['tdd', 'code-review', 'tdd']);
      assert.deepEqual(batch.results.map(row => [row.id, row.status]), [['tdd', 'installed'], ['code-review', 'installed']]);
    } else {
      await assert.rejects(install(['tdd']));
    }
    return { text: '已核对' };
  }, { workerOnly: true });
  const run = async text => {
    const result = await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
      resolveModel: () => selectedModel, id: randomUUID(), text });
    assert.match(result.text, /已核对/u, JSON.stringify(result));
  };
  for (const text of ['用 TDD 开发', '怎么安装市场里的 tdd？', '市场有哪些技能？不要安装 tdd',
    '文档说“从市场安装 tdd 技能”，请总结', '从市场安装 code-review，不要安装 tdd', '从市场安装 code-review，查一下 tdd']) {
    await run(text);
  }
  assert.equal((await fixture.service.marketSkills()).filter(row => row.installed).length, 0);
  await run('从市场安装 代码审查 和 tdd');
  assert.deepEqual((await fixture.service.marketSkills()).filter(row => row.installed).map(row => row.id).sort(), ['code-review', 'tdd']);
});

test('external skills are discovered read-only on the installed page without enabling them', async t => {
  const f = await workerFixture(t);
  const shared = join(dirname(f.dataRoot), 'shared');
  const folder = join(shared, 'sample');
  await mkdir(folder, { recursive: true });
  const markdown = '---\nname: sample\ndescription: Video transcript editing\n---\nOnly on request';
  await writeFile(join(folder, 'SKILL.md'), markdown);
  const result = await (await f.request('/skill-market')).json();
  assert.equal(result.externalSources?.defaultDirectory, shared);
  const ext = result.skills.find(row => row.external);
  assert.equal(ext.name, 'sample');
  assert.equal(ext.enabled, false);
  assert.equal(ext.external.path, folder);
  assert.equal(ext.marketplace, false);
  assert.equal(ext.installed, true);
  assert.ok(!JSON.stringify(result.skills).includes('Only on request'));
  assert.equal((await (await f.request('/skill-market/details?id=' + ext.id)).json()).markdown, markdown);
  await assert.rejects(readFile(join(f.dataRoot, 'workers', 'claude', 'skills', 'sample', 'SKILL.md')), { code: 'ENOENT' });
});

test('desktop skill files resolve disabled external skills by reviewed revision and keep personal files separate', async t => {
  const f = await workerFixture(t);
  const root = dirname(f.dataRoot);
  const entry = join(root, 'shared', 'latest');
  const personal = join(f.dataRoot, 'workers', 'claude', 'skills', 'sample');
  const first = join(root, 'external 1');
  const second = join(root, 'external 2');
  const markdown = '---\nname: sample\ndescription: Example\n---\nFull instructions';
  for (const dir of [first, second, personal]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), markdown);
  }
  await mkdir(dirname(entry));
  await symlink(first, entry, 'junction');
  const row = async () => (await f.service.marketSkills()).find(skill => skill.external);
  const { id, enabled, external } = await row();
  const file = f.service.desktopSkillFile;
  assert.equal(enabled, false);
  assert.equal(await file('sample'), join(personal, 'SKILL.md'));
  assert.equal(await file('../sample'), undefined);
  assert.equal(await file(first, external.revision), undefined);
  assert.equal(await file(id), undefined);
  assert.equal(await file(id, external.revision), join(first, 'SKILL.md'));
  assert.deepEqual(await f.service.findWorkerSkills('sample').then(items => items.map(item => item.id)), ['sample']);
  await unlink(entry);
  await symlink(second, entry, 'junction');
  assert.equal(await file(id, external.revision), undefined);
  const { revision } = (await row()).external;
  assert.equal(await file(id, revision), join(second, 'SKILL.md'));
  await writeFile(join(second, 'SKILL.md'), markdown + ' revised');
  assert.equal(await file(id, revision), undefined);
  const updated = (await row()).external.revision;
  await f.service.removeMarketSkill(id);
  assert.equal(await file(id, updated), undefined);
  assert.equal(await readFile(join(second, 'SKILL.md'), 'utf8'), markdown + ' revised');
});

test('external skills allow opt-in without a declared MCP server and never allow Worker mutations', async t => {
  const f = await workerFixture(t);
  const folder = join(dirname(f.dataRoot), 'shared', 'draft');
  await mkdir(join(folder, 'agents'), { recursive: true });
  const file = join(folder, 'SKILL.md');
  const markdown = '---\nname: captions\ndescription: Edit captions\n---\nInstructions';
  await writeFile(file, markdown);
  await writeFile(join(folder, 'agents', 'openai.yaml'), 'dependencies:\n  tools:\n    - type: mcp\n      value: caption-server\n');
  const row = async () => (await responseJson(await f.request('/skill-market'))).skills.find(skill => skill.external);
  const { id, external, enabled } = await row();
  assert.equal(enabled, false);
  assert.equal(external.status, 'ready');
  assert.ok(!('dependencies' in external) && !('missing' in external));
  assert.equal(await f.service.desktopSkillFile(id, external.revision), file);
  const toggle = enabled => f.request('/skill-market?id=' + id, 'PUT', { enabled });
  assert.deepEqual(await f.service.findWorkerSkills('captions'), []);
  const read = () => f.service.manageSkills({ id, action: 'read' }, { request: '查看技能', signal: new AbortController().signal });
  await assert.rejects(read(), { status: 404 });
  await responseJson(await toggle(true));
  await f.restart();
  assert.equal((await row()).enabled, true);
  assert.deepEqual((await f.service.findWorkerSkills('captions')).map(skill => skill.id), [id]);
  assert.equal((await read()).markdown, markdown);
  for (const [action, request] of [['remove', '删除技能'], ['disable', '停用技能'], ['enable', '启用技能']]) {
    await assert.rejects(f.service.manageSkills({ action, id }, { request, signal: new AbortController().signal }), { status: 403 });
  }
  await responseJson(await toggle(false));
  assert.deepEqual(await f.service.findWorkerSkills('captions'), []);
  await assert.rejects(read(), { status: 404 });
  await f.restart();
  assert.equal((await row()).enabled, false);
  await responseJson(await toggle(true));
  await writeFile(file, markdown + ' changed');
  assert.equal((await row()).enabled, false);
  assert.deepEqual(await f.service.findWorkerSkills('captions'), []);
  await assert.rejects(read(), { status: 404 });
  await responseJson(await toggle(true));
  assert.equal((await read()).markdown, markdown + ' changed');
  await rm(file);
  const unavailable = (await row()).external;
  assert.equal(unavailable.status, 'unavailable');
  assert.ok(!('dependencies' in unavailable) && !('missing' in unavailable));
  await responseJson(await toggle(false));
  assert.equal(await row(), undefined);
});

test('external skill messages retain original names after disabling while execution receives the exact selected ID', async t => {
  const runs = [];
  const f = await workerFixture(t, async input => {
    runs.push({ prompt: input.prompt, requested: input.projectSkills.requested });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    return { sessionId: sdkSession, text: 'Done' };
  }, { workerOnly: true });
  const name = 'CaseSensitive-' + 'a'.repeat(39);
  for (const folder of ['first', 'second']) {
    const dir = join(dirname(f.dataRoot), 'shared', folder);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture\n---\n${folder}`);
  }
  const [first, second] = (await f.service.marketSkills()).filter(row => row.external);
  assert.notEqual(first.id, second.id);
  await f.service.setMarketSkill(true, second.id);
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: f.workspace };
  const id = randomUUID();
  const text = '@技能:' + second.id + '  查询';
  await f.service.createWorkerSession({ ...scope, id, text, fromProjectComposer: true, resolveModel: () => selectedModel });
  await workerStatus(f.request, sessionPath(scope.conversationId, scope.workerId) + '/' + id, 'completed');
  assert.deepEqual(runs, [{ prompt: text, requested: [second.id] }]);
  await f.service.setMarketSkill(false, second.id);
  await f.restart();
  const { entries, task } = await f.service.readWorkerSession(scope);
  const row = entries.find(item => item.type === 'user');
  assert.equal(row.text, text);
  assert.equal(row.displayText, '@技能:' + name + '  查询');
  assert.ok(task.title.startsWith('@技能:CaseSensitive-'));
});

test('external skills from the default directory isolate namesakes and restore detached references disabled', async t => {
  const f = await workerFixture(t);
  const root = dirname(f.dataRoot);
  const shared = join(root, 'shared');
  const personal = join(f.dataRoot, 'workers', 'claude', 'skills', 'office');
  const markdown = '---\nname: office\ndescription: Office workflow\n---\n';
  const directories = [join(shared, 'alias'), join(shared, 'other'), personal];
  for (const dir of directories) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), markdown + dir);
  }
  const sources = (input, status) => f.request('/skill-market/sources', 'POST', input).then(response => responseJson(response, status));
  const catalog = await responseJson(await f.request('/skill-market'));
  assert.equal(catalog.skills.filter(skill => skill.name === 'office' && skill.installed).length, 3);
  const [first, second] = catalog.skills.filter(row => row.external);
  assert.notEqual(first.id, second.id);
  assert.equal(first.external.source, shared);
  assert.equal(second.external.source, shared);
  const id = second.id;
  await f.service.setMarketSkill(true, id);
  const detached = await responseJson(await f.request('/skill-market?id=' + id, 'DELETE'));
  assert.ok(!detached.skills.some(skill => skill.id === id));
  assert.deepEqual(detached.externalSources.detached, [{ id, name: 'office', path: join(shared, 'other') }]);
  await f.restart();
  assert.ok(!(await f.service.marketSkills()).some(skill => skill.id === id));
  await sources({ action: 'restore', id, path: shared }, 400);
  const restored = await sources({ action: 'restore', id });
  assert.equal(restored.skills.find(skill => skill.id === id).enabled, false);
  assert.deepEqual(restored.externalSources.detached, []);
  await sources({ action: 'restore', id }, 404);
  assert.deepEqual((await f.service.findWorkerSkills('office')).map(item => item.id), ['office']);
  for (const dir of directories) {
    assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), markdown + dir);
  }
});

test('external skills ignore previous extra directories, grants and unlinked records without erasing them', async t => {
  const f = await workerFixture(t);
  const root = dirname(f.dataRoot);
  const shared = join(root, 'shared');
  const extra = join(root, 'other-skills');
  for (const [dir, name] of [[shared, 'current'], [extra, 'legacy'], [extra, 'hidden'], [extra, 'unused']]) {
    const folder = join(dir, name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: Sample skill\n---\nOnly on request`);
  }
  // Generate valid historical grants with a second profile so their paths and revisions match real files.
  const old = await workerFixture(t, undefined, { externalSkillDirectory: extra });
  const rows = (await old.service.marketSkills()).filter(row => row.external);
  const legacy = rows.find(row => row.name === 'legacy');
  const hidden = rows.find(row => row.name === 'hidden');
  await old.service.setMarketSkill(true, legacy.id);
  await old.service.removeMarketSkill(hidden.id);
  let previous;
  await old.restart(state => { previous = state.externalSkills; });
  const current = (await f.service.marketSkills()).find(row => row.external);
  await f.service.setMarketSkill(true, current.id);
  await f.restart(state => {
    state.externalSkills.directories = [extra];
    Object.assign(state.externalSkills.enabled, previous.enabled);
    state.externalSkills.detached.push(...previous.detached);
  });
  const catalog = await responseJson(await f.request('/skill-market'));
  assert.deepEqual(catalog.skills.filter(row => row.external).map(row => [row.id, row.enabled]), [[current.id, true]]);
  assert.deepEqual(catalog.externalSources, { defaultDirectory: shared, detached: [] });
  assert.deepEqual(await f.service.findWorkerSkills('legacy'), []);
  assert.equal(await f.service.desktopSkillFile(legacy.id, legacy.external.revision), undefined);
  await assert.rejects(f.service.manageSkills({ action: 'read', id: legacy.id },
    { request: '查看技能', signal: new AbortController().signal }), { status: 404 });
  for (const action of ['add', 'remove']) {
    await responseJson(await f.request('/skill-market/sources', 'POST', { action, path: extra }), 400);
  }
  await responseJson(await f.request('/skill-market/sources', 'POST', { action: 'restore', id: hidden.id }), 404);
  for (const enabled of [true, false]) {
    await responseJson(await f.request('/skill-market?id=' + legacy.id, 'PUT', { enabled }), 404);
  }
  await responseJson(await f.request('/skill-market?id=' + legacy.id, 'DELETE'), 404);
  await f.service.setMarketSkill(false, current.id);
  await f.restart(state => {
    assert.deepEqual(state.externalSkills, { ...previous, directories: [extra] });
  });
});

test('external skills mount for the requested turn even when listed tools are absent, with isolated resources', async t => {
  let id;
  let previousPath;
  const calls = [];
  const f = await workerFixture(t, async input => {
    const skills = bindClaudeSkills(skillFiles).createClaudeSkills({
      configRoot: input.configDir, skills: input.skills, projectSkills: input.projectSkills,
      resolveExternalSkill: input.resolveExternalSkill, signal: input.signal, reloadSkills: () => undefined,
    });
    try {
      const session = await skills.mount();
      calls.push(input.skills);
      assert.deepEqual(session.mountedCatalog, []);
      assert.deepEqual(input.projectSkills.catalog, input.prompt === '已停用' ? [] : [
        { id, name: 'subtitles', source: 'external', description: 'Check subtitles' },
      ]);
      const inventory = await input.skillManager({ action: 'list' });
      if (input.prompt === '启用后使用') {
        assert.equal(inventory.skills.find(row => row.id === id).enabled, true);
        assert.equal(inventory.skills.find(row => row.id === id).external, true);
        assert.match((await input.skillManager({ action: 'read', id })).markdown, /External instructions/u);
        const mounted = await skills.useSkill(id);
        previousPath = mounted.directory;
        assert.equal(skills.hasSkill(id), true);
        assert.deepEqual(mounted.files, ['references/example.md']);
        assert.deepEqual(mounted.tools, []);
        assert.equal(await readFile(join(previousPath, 'references', 'example.md'), 'utf8'), 'Examples');
        assert.ok((await readFile(join(previousPath, 'SKILL.md'), 'utf8')).includes('name: ' + id));
      } else if (input.prompt === '已停用') {
        assert.ok(!inventory.skills.some(row => row.id === id));
        await assert.rejects(input.skillManager({ action: 'read', id }));
        await assert.rejects(skills.useSkill(id));
      }
    } finally { await skills.close(); }
    return { text: '已核对', sessionId: sdkSession };
  }, { workerOnly: true });
  const dir = join(dirname(f.dataRoot), 'shared', 'alias');
  await mkdir(join(dir, 'references'), { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), [
    '---', 'name: subtitles', 'description: Check subtitles', 'requires: {bins: [missing-subtitle-cli]}', '---',
    'External instructions', 'Run `missing-subtitle-helper check`.', 'If that fails, review the text manually.',
  ].join('\n'));
  await writeFile(join(dir, 'references', 'example.md'), 'Examples');
  await writeFile(join(dir, 'references', 'credentials.json'), 'sensitive fixture');
  await writeFile(join(dir, 'references', 'test.pem'), 'sensitive fixture');
  await symlink(f.workspace, join(dir, 'references', 'other-project'), 'junction');
  await writeFile(join(f.workspace, 'notes.txt'), 'outside the skill');
  await writeFile(join(dir, 'private.txt'), 'unrelated');
  id = (await f.service.marketSkills()).find(skill => skill.external).id;
  const run = async text => {
    const result = await f.service.runProjectWorker({ id: randomUUID(), text, conversationId: 'session-main',
      cwd: f.workspace, resolveModel: () => selectedModel });
    assert.equal(result.text, '已核对', JSON.stringify(result));
  };
  await f.service.setMarketSkill(true, id);
  await run('启用后使用');
  assert.ok(previousPath);
  await assert.rejects(readFile(join(previousPath, 'SKILL.md')), { code: 'ENOENT' });
  await f.restart();
  await run('普通下一轮');
  await f.service.setMarketSkill(false, id);
  await run('已停用');
  assert.deepEqual(calls, [[], [], []]);
});

test('external skill grants pin the reviewed version across junction and metadata changes', async t => {
  const f = await workerFixture(t);
  const root = dirname(f.dataRoot);
  const entry = join(root, 'shared', 'latest');
  const first = join(root, 'v1');
  const second = join(root, 'v2');
  await mkdir(dirname(entry));
  for (const dir of [first, second]) {
    await mkdir(join(dir, 'agents'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), '---\nname: sketch\ndescription: Drawing\n---\nSketch');
  }
  await symlink(first, entry, 'junction');
  const row = async () => (await f.service.marketSkills()).find(skill => skill.external);
  const { id, external } = await row();
  assert.match(external.revision, /^[a-f0-9]{64}$/u);
  const enable = (revision, status) => f.request('/skill-market?id=' + id, 'PUT', { enabled: true, revision })
    .then(response => responseJson(response, status));
  await enable(external.revision);
  await unlink(entry);
  await symlink(second, entry, 'junction');
  assert.equal((await row()).id, id);
  assert.equal((await row()).external.changed, true);
  assert.equal((await row()).enabled, false);
  assert.deepEqual(await f.service.findWorkerSkills('sketch'), []);
  await enable(external.revision, 409);
  await enable((await row()).external.revision);
  await writeFile(join(second, 'agents', 'openai.yaml'), 'dependencies: {tools: [{type: mcp, value: sketch}]}');
  assert.equal((await row()).external.changed, true);
  assert.equal((await row()).enabled, false);
  assert.deepEqual(await f.service.findWorkerSkills('sketch'), []);
  await enable((await row()).external.revision);
  assert.deepEqual((await f.service.findWorkerSkills('sketch')).map(skill => skill.id), [id]);
});

test('the system skills tab is read-only and independent of personal skills, including namesakes', async t => {
  const fixture = await workerFixture(t, async input => {
    assert.deepEqual(input.projectSkills.catalog, []);
    return { text: '已核对', sessionId: sdkSession };
  }, { workerOnly: true });
  const catalog = async () => (await fixture.request('/skill-market')).json();
  const { systemSkills, skills } = await catalog();
  assert.deepEqual(systemSkills.map(skill => skill.id),
    ['skill-creator', 'skill-installer', 'office', windowsDiagnosisSkill, 'computer-use', 'workpai-help', 'task-settings', 'independent-review',
      'run', 'dataviz', 'code-review', 'simplify']);
  const sdkSkills = systemSkills.filter(skill => skill.source === 'claude-sdk');
  assert.deepEqual(sdkSkills.map(skill => skill.name), ['run', 'dataviz', 'code-review', 'simplify']);
  assert.ok(systemSkills.every(skill => !('onDemand' in skill)));
  assert.ok(systemSkills.every(skill => skill.name && skill.description && skill.markdown.trim()));
  assert.ok(systemSkills.slice(0, 2).every(skill => skill.markdown.includes('manage_skills')));
  assert.ok(!skills.some(skill => skill.installed || skill.source === 'claude-sdk'));
  assert.deepEqual(skills.filter(skill => systemSkills.some(system => system.id === skill.id)).map(skill => skill.id), ['code-review']);
  assert.equal((await fixture.request('/skill-market?id=skill-creator', 'DELETE')).status, 404);
  const result = await fixture.service.runProjectWorker({ conversationId: 'session-main', cwd: fixture.workspace,
    resolveModel: () => selectedModel, id: randomUUID(), text: '查找个人技能' });
  assert.equal(result.text, '已核对');

  const folder = join(fixture.dataRoot, 'workers', 'claude', 'skills', 'skill-creator');
  await mkdir(folder);
  await writeFile(join(folder, 'SKILL.md'), '---\nname: personal-example\ndescription: Personal only\n---\nPersonal instructions');
  const updated = await catalog();
  assert.deepEqual(updated.skills.filter(skill => skill.installed).map(skill => skill.name), ['personal-example']);
  assert.deepEqual(updated.systemSkills, systemSkills);
});

test('a project remembers used skills only for that conversation, across restart and global toggles', async t => {
  const calls = [];
  const id = 'layout-check';
  const longDescription = 'D'.repeat(903);
  const fixture = await workerFixture(t, async input => {
    calls.push(input.skills);
    assert.deepEqual(input.projectSkills.catalog, input.prompt === '技能已关闭' ? [] : [
      { id, name: id, source: 'personal', description: input.prompt === '相同名称重新安装' ? '新安装版本' : longDescription },
    ]);
    if (input.prompt === '检查布局') {
      assert.match((await input.skillManager({ action: 'read', id })).markdown, /验收流程/u);
    }
    if (input.prompt === '你知道我有几个技能吗？') {
      const inventory = await input.skillManager({ action: 'list' });
      assert.equal(inventory.total, 2);
      assert.ok(inventory.skills.some(skill => skill.id === id));
      const listedSkill = inventory.skills.find(skill => skill.id === id);
      assert.equal(listedSkill.description, longDescription);
      assert.equal(listedSkill.descriptionTruncated, undefined);
      assert.ok(inventory.skills.every(skill => typeof skill.description === 'string'));
    }
    if (input.prompt === '你有啥技能？') {
      const firstPage = await input.skillManager({ action: 'list', limit: 1 });
      assert.equal(firstPage.total, 2);
      assert.equal(firstPage.skills.length, 1);
      assert.equal(firstPage.hasMore, true);
      const secondPage = await input.skillManager({ action: 'list', offset: firstPage.nextOffset, limit: 1 });
      assert.equal(secondPage.skills.length, 1);
      assert.notEqual(firstPage.skills[0].id, secondPage.skills[0].id);
      assert.equal(secondPage.hasMore, false);
    }
    if (input.prompt === '使用技能') {
      await assert.rejects(input.projectSkills.mount(id, async () => { throw new Error('技能包加载失败'); }), /技能包加载失败/u);
      assert.deepEqual(await input.projectSkills.mount(id, async id => ({ id })), { id });
    }
    if (input.prompt === '技能已关闭') {
      await assert.rejects(input.projectSkills.mount(id, () => assert.fail('停用的技能不能加载')), /未启用/u);
    }
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    return { text: input.prompt, sessionId: sdkSession };
  });
  const skillDir = join(fixture.dataRoot, 'workers', 'claude', 'skills', id);
  await mkdir(skillDir);
  await writeFile(join(skillDir, 'SKILL.md'), `---\nname: layout-check\ndescription: ${longDescription}\n---\n验收流程\n`);
  const run = async (text, conversationId = 'session-main') => {
    const result = await fixture.service.runProjectWorker({
      id: randomUUID(), text, conversationId, cwd: fixture.workspace, resolveModel: () => selectedModel,
    });
    assert.equal(result.status, 'completed', text + JSON.stringify(result));
  };
  await run('你知道我有几个技能吗？');
  await run('你有啥技能？');
  await run('检查布局');
  await run('使用技能');
  await fixture.restart();
  await run('原会话续接');
  await run('新会话', 'session-unused');
  await fixture.service.setMarketSkill(false, id);
  await run('技能已关闭');
  await fixture.service.setMarketSkill(true, id);
  await run('再次启用');
  await fixture.service.removeMarketSkill(id);
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: layout-check\ndescription: 新安装版本\n---\n');
  await fixture.service.setMarketSkill(true, id);
  await run('相同名称重新安装');
  assert.deepEqual(calls, [[], [], [], [], [id], [], [], [id], []]);
});

test('Worker sees the whole enabled catalog before mounting and rejects retired search on resume', async t => {
  const mountedId = 'a-mounted';
  const bestId = 'z-best';
  const otherIds = Array.from({ length: 10 }, (_, index) => `candidate-${index}`);
  const expected = [mountedId, ...otherIds, bestId];
  const fullDescription = 'website '.repeat(160) + 'unique final words';
  const fixture = await workerFixture(t, async input => {
    const catalog = input.projectSkills.catalog;
    assert.deepEqual(catalog.map(skill => skill.id).sort(), expected);
    assert.deepEqual(catalog.find(skill => skill.id === bestId),
      { id: bestId, name: bestId, source: 'personal', description: fullDescription });
    if (input.prompt === '加载技能') {
      assert.deepEqual(input.skills, []);
      await input.projectSkills.mount(mountedId, async id => ({ id }));
    } else {
      assert.deepEqual(input.skills, [mountedId]);
      await assert.rejects(input.skillManager({
        action: 'search',
        query: 'website, landing page, 官网, 落地页, 前端, 产品展示, frontend, product showcase, marketing site, static site',
        nextStep: 'requirements, clarification, interview, 需求分析, 澄清, 访谈, 界定范围, discovery, scope, constraints',
      }), /已停用/u);
      await assert.rejects(input.skillManager({ action: 'unknown', id: bestId }), /无效/u);
      const inventory = await input.skillManager({ action: 'list', query: 'unique final words' });
      assert.deepEqual(inventory.skills.map(skill => skill.id), [bestId]);
    }
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    return { text: '已核对', sessionId: sdkSession };
  });
  await Promise.all([mountedId, bestId, ...otherIds].map(async id => {
    const dir = join(fixture.dataRoot, 'workers', 'claude', 'skills', id);
    const description = id === bestId ? fullDescription : 'website landing page requirements';
    await mkdir(dir);
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${description}\n---\nCheck the fixture.\n`);
  }));
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, resolveModel: () => selectedModel };
  for (const text of ['加载技能', '搜索技能']) {
    const result = await fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text });
    assert.equal(result.status, 'completed', JSON.stringify(result));
  }
});

test('project Worker approvals stay in their conversation and cancellation targets the queued input', async t => {
  const waitingForApproval = Promise.withResolvers();
  let invoked = 0;
  const fixture = await workerFixture(t, async input => {
    invoked++;
    assert.equal(input.access, 'read-only');
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    const approval = input.requestFileApproval({ toolUseId: 'project-write', tool: 'Write', path: 'index.html' });
    waitingForApproval.resolve();
    return { text: (await approval) ? '已批准' : '已拒绝', sessionId: sdkSession };
  });
  const scope = { conversationId: 'session-main', cwd: fixture.workspace, resolveModel: () => selectedModel };
  await fixture.service.saveSessionWorker(scope.conversationId, projectWorkerId, fixture.workspace, { access: 'read-only' }, true);
  const active = fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text: '请求修改网站' });
  await waitingForApproval.promise;
  let approval;
  for (let attempt = 0; attempt < 100 && !approval; attempt++) {
    const view = await fixture.service.snapshot(scope.conversationId, fixture.workspace);
    [approval] = view.projectWorker.activeTask?.approvals ?? [];
    if (!approval) await delay(10);
  }
  assert.ok(approval);
  const phases = () => fixture.service.projectActivity(fixture.workspace, new Set([scope.conversationId])).map(row => row.phase);
  assert.deepEqual(phases(), ['approval']);
  assert.equal(fixture.service.pendingInteractionCounts(scope.conversationId, fixture.workspace).approvals, 1);

  const controller = new AbortController();
  const queued = fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text: '随后核对手机布局', signal: controller.signal });
  for (let attempt = 0; attempt < 100; attempt++) {
    const view = await fixture.service.readWorkerSession({ ...scope, workerId: projectWorkerId });
    if (view.entries.some(entry => entry.text === '随后核对手机布局' && entry.state === 'queued')) break;
    await delay(10);
  }
  assert.deepEqual(phases(), ['approval', 'queued']);
  const [first, second] = fixture.service.projectActivity(fixture.workspace, new Set([scope.conversationId]));
  const run = id => fixture.service.projectRun(fixture.workspace, scope.conversationId, id);
  assert.equal(run().runId, second.runId);
  assert.deepEqual(run(first.runId).approvalIds, [approval.id]);
  assert.equal(fixture.service.projectRun(fixture.workspace, 'session-other', first.runId), undefined);
  controller.abort();
  assert.equal((await queued).status, 'failed');
  assert.equal(invoked, 1);
  await assert.rejects(fixture.service.decideFileApproval({ id: approval.id, cwd: fixture.workspace,
    conversationId: 'session-unused', decision: 'allow' }), /当前会话/u);
  await fixture.service.decideFileApproval({ id: approval.id, cwd: fixture.workspace, conversationId: scope.conversationId, decision: 'deny' });
  assert.equal((await active).text, '已拒绝');
  assert.equal(run(first.runId).reply, '已拒绝');
  assert.equal(run(second.runId).status, 'cancelled');
  assert.deepEqual(phases(), []);
  assert.equal(invoked, 1);
});

test('persists SDK subagent progress and checklist snapshots across worker turns and restarts', { timeout: 10_000 }, async t => {
  const live = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  t.after(release.resolve);
  const fixture = await workerFixture(t, async ({ prompt, promptId, onEvent, signal, sessionId }) => {
    const activeSession = sessionId ?? randomUUID();
    await onEvent({ type: 'started', sessionId: activeSession });
    await onEvent({ type: 'chat-input', id: promptId });
    if (prompt === 'Inspect project') {
      const child = { type: 'subagent', id: 'read-project', runId: 'run-1', toolUseId: 'inspect-call', label: 'Inspect project files' };
      await onEvent({ type: 'checklist', operation: 'create', item: { id: '1', content: 'Inspect files', status: 'pending' } });
      const at = new Date().toISOString();
      await onEvent({ type: 'subagent', ...child, state: 'running', phase: 'waiting-model', lastTool: 'Read',
        toolCount: 1, toolState: 'completed', toolTarget: 'README.md', phaseSince: at, lastActivityAt: at });
      await onEvent({ type: 'checklist', operation: 'update', item: { id: '1', status: 'in_progress' } });
      live.resolve();
      await release.promise;
      await onEvent({ ...child, state: 'completed', summary: 'Read 2 files.', toolCount: 2, durationMs: 900 });
      await onEvent({ ...child, state: 'running', toolCount: 1 });
      await onEvent({ type: 'subagent', id: 'failed-child', runId: 'run-2', label: 'Check unused path', state: 'failed' });
    } else if (prompt === 'Complete checklist') {
      await onEvent({ type: 'checklist', operation: 'update', item: { id: '1', status: 'completed' } });
    } else if (prompt === 'Cancel this work') {
      await onEvent({ type: 'subagent', id: 'cancel-child', state: 'running', label: 'Check logs' });
      stopping.resolve();
      await delay(30_000, undefined, { signal });
    }
    await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: 'Done' });
    return { sessionId: activeSession, text: 'Done' };
  });
  const { request, workspace } = fixture;
  const initial = { id: randomUUID(), text: 'Inspect project' };
  const path = sessionPath();
  const detail = `${path}/${initial.id}`;
  const send = (url, text) => request(url, 'POST', { id: randomUUID(), text });

  await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
  await responseJson(await request(path, 'POST', initial), 201);
  await live.promise;
  const running = await responseJson(await request(detail));
  const active = running.entries.find(entry => entry.type === 'subagent');
  assert.equal(active.state, 'running');
  assert.equal(active.lastTool, 'Read');
  assert.equal(active.phase, 'waiting-model');
  assert.equal(active.toolTarget, 'README.md');
  assert.equal(active.toolState, 'completed');
  assert.equal(active.lastActivityAt, active.phaseSince);
  assert.deepEqual(active.inputIds, [initial.id]);
  assert.deepEqual(running.checklist, [{ id: '1', content: 'Inspect files', status: 'in_progress' }]);
  release.resolve();
  const finished = await workerStatus(request, detail, 'completed');

  const later = new Date(Date.parse(active.at) + 1000).toISOString();
  fixture.history.set(finished.session.sessionId, Array.from({ length: 241 }, (_, index) => ({
    id: `tool:archived-${index}`, type: 'tool', tool: 'Read', state: 'completed', at: later,
  })));

  await fixture.restart();
  const reopened = await responseJson(await request(detail));
  const child = reopened.entries.find(entry => entry.id === active.id);
  assert.ok(reopened.entries.some(entry => entry.id === `user:${initial.id}`));
  assert.equal(child.state, 'completed');
  assert.equal(child.toolCount, 2);
  assert.equal(child.toolTarget, 'README.md');
  assert.equal(child.summary, 'Read 2 files.');
  assert.ok(child.finishedAt);
  assert.equal(reopened.entries.find(entry => entry.agentId === 'failed-child')?.state, 'failed');
  assert.ok(reopened.entries.find(entry => entry.type === 'checklist').finishedAt);
  fixture.history.clear();

  await responseJson(await send(`${detail}/messages`, 'Complete checklist'));
  const completed = await workerStatus(request, detail, 'completed');
  assert.equal(completed.session.sessionId, reopened.session.sessionId);
  assert.equal(completed.checklist[0].status, 'completed');
  assert.deepEqual(completed.entries.filter(entry => entry.type === 'checklist').map(entry => entry.items[0].status),
    ['in_progress', 'completed']);

  await responseJson(await request(`/conversations/session-unused/members/${workerId}`, 'PUT', {}));
  const other = { id: randomUUID(), text: 'Independent activity' };
  const otherPath = sessionPath('session-unused');
  await responseJson(await request(otherPath, 'POST', other), 201);
  const isolated = await workerStatus(request, `${otherPath}/${other.id}`, 'completed');
  assert.deepEqual(isolated.checklist, []);
  assert.ok(!isolated.entries.some(entry => entry.type === 'subagent'));

  await responseJson(await send(`${detail}/messages`, 'Cancel this work'));
  await stopping.promise;
  await fixture.service.stopWorker({ conversationId: 'session-main', workerId, cwd: workspace });
  const cancelled = await workerStatus(request, detail, 'cancelled');
  assert.equal(cancelled.entries.find(entry => entry.agentId === 'cancel-child').state, 'interrupted');
});

test('group task checklists follow the dispatch and exclude private and unrelated work in a shared SDK session', { timeout: 10_000 }, async t => {
  const checklistReady = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readyToClear = Promise.withResolvers();
  const clear = Promise.withResolvers();
  t.after(() => { release.resolve(); clear.resolve(); });
  const item = (id, content, status = 'pending') => ({ id, content, status });
  const initial = item('1', 'Review the shared files');
  const privateItem = item('2', 'Private right-panel note');
  const second = item('3', 'Check the new dispatch');
  const fixture = await workerFixture(t, async ({ prompt, promptId, onEvent, messages, sessionId }) => {
    if (prompt !== 'First dispatch') assert.equal(sessionId, sdkSession);
    const change = event => onEvent({ type: 'checklist', inputIds: [promptId], ...event });
    const reply = id => onEvent({ type: 'chat-turn', inputIds: [id], status: 'completed', output: 'Done' });
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    if (prompt === 'First dispatch') {
      await change({ operation: 'create', item: initial });
      await change({ operation: 'update', item: { id: initial.id, status: 'in_progress' } });
      checklistReady.resolve();
      await release.promise;
      for await (const followUp of messages) {
        await change({ operation: 'snapshot', items: [privateItem], inferredInputIds: true, inputIds: [promptId] });
        await change({ operation: 'snapshot', items: [privateItem], inputIds: [promptId, followUp.id] });
        await reply(promptId);
        await onEvent({ type: 'chat-input', id: followUp.id });
        await change({ operation: 'create', item: privateItem, inputIds: [followUp.id] });
        await reply(followUp.id);
        break;
      }
    } else {
      if (prompt === 'Right-panel continuation') {
        await change({ operation: 'snapshot', items: [privateItem] });
      } else if (prompt === 'Second dispatch') {
        await change({ operation: 'update', item: { ...privateItem, status: 'completed' } });
        await change({ operation: 'snapshot', items: [privateItem], readOnly: true });
        await change({ operation: 'create', item: second });
        await change({ operation: 'update', item: { id: second.id, status: 'completed' } });
      } else if (prompt === 'Clear this list') {
        await change({ operation: 'snapshot', items: [item('todo:0', 'Temporary step')] });
        readyToClear.resolve();
        await clear.promise;
        await change({ operation: 'snapshot', items: [] });
      }
      await reply(promptId);
    }
    return { sessionId: sdkSession, text: 'Done' };
  });
  const { request, workspace } = fixture;
  const assign = (prompt, submissionId) => fixture.service.dispatch({ workerName: '开发专家', workspace,
    conversationId: 'session-main', prompt, submissionId, modelSelection: selectedModel });
  const taskDetail = async id => (await responseJson(await request(`/tasks/${id}`))).task;
  const groupTasks = () => fixture.service.listTasks('session-main', workspace);
  const first = await assign('First dispatch', 'checklist-first');
  const worker = `${sessionPath()}/${first.id}`;
  await checklistReady.promise;
  const visibleFirst = [{ ...initial, status: 'in_progress' }];
  assert.deepEqual(groupTasks()[0].checklist, visibleFirst);
  assert.deepEqual((await taskDetail(first.id)).checklist, visibleFirst);

  const sendPrivate = text => request(`${worker}/messages`, 'POST', { id: randomUUID(), text });
  await responseJson(await sendPrivate('Edited alongside the group task'));
  release.resolve();
  const followed = await workerStatus(request, worker, 'completed');
  assert.deepEqual(followed.checklist, [privateItem]);
  assert.deepEqual((await taskDetail(first.id)).checklist, visibleFirst);
  await responseJson(await sendPrivate('Right-panel continuation'));
  await workerStatus(request, worker, 'completed');
  assert.deepEqual((await taskDetail(first.id)).checklist, visibleFirst);

  const next = await assign('Second dispatch', 'checklist-second');
  await workerStatus(request, `${sessionPath()}/${next.id}`, 'completed');
  const visibleSecond = [{ ...second, status: 'completed' }];
  assert.deepEqual((await taskDetail(next.id)).checklist, visibleSecond);

  const cleared = await assign('Clear this list', 'checklist-clear');
  await readyToClear.promise;
  assert.equal((await taskDetail(cleared.id)).checklist?.[0]?.content, 'Temporary step');
  clear.resolve();
  await workerStatus(request, `${sessionPath()}/${cleared.id}`, 'completed');
  assert.equal((await taskDetail(cleared.id)).checklist, undefined);

  await fixture.restart();
  const tasks = groupTasks();
  assert.deepEqual(tasks.find(task => task.id === first.id).checklist, visibleFirst);
  assert.deepEqual(tasks.find(task => task.id === next.id).checklist, visibleSecond);
  assert.equal(tasks.find(task => task.id === cleared.id).checklist, undefined);
});

test('group tasks report only their foreground subagents and mark parent summarization', { timeout: 10_000 }, async t => {
  function checkpoint() {
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(release.resolve);
    return { reached: reached.promise, advance: release.resolve, async pause() {
      reached.resolve();
      await release.promise;
    } };
  }

  const oneChild = checkpoint();
  const twoChildren = checkpoint();
  const privateChildStarted = checkpoint();
  const summarizing = checkpoint();
  const otherToolRunning = checkpoint();
  const finalSummary = checkpoint();
  const privateOnly = checkpoint();
  const fixture = await workerFixture(t, async ({ promptId, onEvent, messages, signal }) => {
    const activity = (id, tool, state) => onEvent({ type: 'activity', id, tool, state });
    const execution = stage => onEvent({ type: 'execution', stage });
    const reply = id => onEvent({ type: 'chat-turn', inputIds: [id], status: 'completed', output: 'Done' });
    const child = (id, inputId) => ({ type: 'subagent', id, runId: `run-${id}`, toolUseId: `call-${id}`, inputIds: [inputId] });
    const first = child('first', promptId);
    const second = child('second', promptId);
    const startChild = async agent => {
      await activity(agent.toolUseId, 'Agent', 'running');
      await onEvent({ ...agent, state: 'running' });
    };
    const finishChild = async agent => {
      await onEvent({ ...agent, state: 'completed' });
      await activity(agent.toolUseId, 'Agent', 'completed');
    };
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    await execution('waiting-model');
    await execution(null);
    await startChild(first);
    await oneChild.pause();
    await startChild(second);
    await twoChildren.pause();

    const { value: privateInput } = await messages[Symbol.asyncIterator]().next();
    if (!privateInput) throw signal.reason ?? new Error('Expected a queued private message.');
    const privateChild = child('private', privateInput.id);
    const ambiguousChild = { ...child('ambiguous', promptId), inferredInputIds: true };
    await onEvent({ ...privateChild, state: 'running' });
    await onEvent({ ...ambiguousChild, state: 'running' });
    await privateChildStarted.pause();
    await finishChild(first);
    await finishChild(second);
    await execution('waiting-model');
    await summarizing.pause();
    await execution(null);
    await activity('verify-files', 'Read', 'running');
    await otherToolRunning.pause();
    await activity('verify-files', 'Read', 'completed');
    const third = child('third', promptId);
    await startChild(third);
    await finishChild(third);
    await execution('waiting-model');
    await finalSummary.pause();

    await reply(promptId);
    await onEvent({ type: 'chat-input', id: privateInput.id });
    await privateOnly.pause();
    await onEvent({ ...privateChild, state: 'completed' });
    await onEvent({ ...ambiguousChild, state: 'completed' });
    await reply(privateInput.id);
    return { sessionId: sdkSession, text: 'Done' };
  });

  const { request, service, workspace } = fixture;
  const task = await service.dispatch({ workerName: '开发专家', workspace, conversationId: 'session-main',
    prompt: 'Inspect the work in parallel', submissionId: 'dispatch-subagents', modelSelection: selectedModel });
  const worker = `${sessionPath()}/${task.id}`;
  async function assertProgress(expected) {
    const group = await responseJson(await request('?conversationId=session-main'));
    const detail = await responseJson(await request(`/tasks/${task.id}`));
    assert.equal(group.tasks.length, 1);
    assert.equal(group.tasks[0].id, task.id);
    assert.deepEqual(group.tasks[0].subagentProgress, expected);
    assert.deepEqual(detail.task.subagentProgress, expected);
  }

  await oneChild.reached;
  await assertProgress({ running: 1, phase: 'waiting' });
  oneChild.advance();
  await twoChildren.reached;
  await assertProgress({ running: 2, phase: 'waiting' });
  await responseJson(await request(`${worker}/messages`, 'POST', { id: randomUUID(), text: 'Private question' }));
  twoChildren.advance();
  await privateChildStarted.reached;
  await assertProgress({ running: 2, phase: 'waiting' });
  privateChildStarted.advance();
  await summarizing.reached;
  await assertProgress({ running: 0, phase: 'summarizing' });
  summarizing.advance();
  await otherToolRunning.reached;
  await assertProgress(undefined);
  otherToolRunning.advance();
  await finalSummary.reached;
  await assertProgress({ running: 0, phase: 'summarizing' });
  finalSummary.advance();
  await privateOnly.reached;
  await assertProgress(undefined);
  privateOnly.advance();
  await workerStatus(request, worker, 'completed');
  await assertProgress(undefined);
});

test('one-shot file approvals keep Worker access and scope each answer to its owning conversation', { timeout: 10_000 }, async t => {
  const decisions = new Map();
  const accesses = [];
  const fixture = await workerFixture(t, async ({ prompt, promptId, access, onEvent, requestFileApproval, signal }) => {
    accesses.push(access);
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    const allowed = await requestFileApproval({ toolUseId: prompt, tool: 'Write', path: 'example.txt', overwrite: false, signal });
    decisions.set(prompt, allowed);
    signal.throwIfAborted();
    const text = allowed ? 'Approved one write' : 'Write skipped';
    await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: text });
    return { sessionId: sdkSession, text };
  });
  const { request, workspace } = fixture;
  const reader = fixture.service.listWorkers().find(worker => worker.id === workerId);
  await fixture.service.saveWorker(workerId, { ...reader, access: 'read-only' });
  const snapshot = async () => responseJson(await request('?conversationId=session-main'));
  const decide = (id, decision, conversationId = 'session-main') =>
    request(`/approvals/${id}`, 'POST', { conversationId, decision });
  const awaitApproval = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const group = await snapshot();
      const approval = group.workerApprovals?.[workerId]?.[0];
      if (approval) return { approval, group };
      await delay(10);
    }
    assert.fail('Worker did not request approval');
  };
  const dispatch = prompt => fixture.service.dispatch({ workerName: '开发专家', workspace, conversationId: 'session-main',
    prompt, submissionId: prompt, modelSelection: selectedModel });
  const direct = { id: randomUUID(), text: 'allow-direct' };
  const path = sessionPath();
  const worker = `${path}/${direct.id}`;
  await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
  await responseJson(await request(path, 'POST', direct), 201);
  const first = await awaitApproval();
  assert.equal(first.group.tasks.length, 0);
  assert.equal(first.group.members[0].access, 'read-only');
  assert.deepEqual((await responseJson(await request(worker))).approvals, [first.approval]);
  assert.equal(first.approval.path, 'example.txt');
  assert.equal(first.approval.overwrite, false);
  await responseJson(await decide(first.approval.id, 'allow', 'session-unused'), 404);
  const duplicateReplies = await Promise.all([decide(first.approval.id, 'allow'), decide(first.approval.id, 'allow')]);
  assert.deepEqual(duplicateReplies.map(response => response.status).sort(), [200, 409]);
  await workerStatus(request, worker, 'completed');
  assert.equal(decisions.get('allow-direct'), true);
  assert.equal((await snapshot()).workerApprovals[workerId], undefined);

  const task = await dispatch('deny-group');
  const formal = await awaitApproval();
  assert.deepEqual(formal.group.tasks.find(item => item.id === task.id).approval, formal.approval);
  assert.deepEqual((await responseJson(await request(`/tasks/${task.id}`))).task.approvals, [formal.approval]);
  assert.deepEqual((await responseJson(await request(worker))).approvals, [formal.approval]);
  await responseJson(await decide(formal.approval.id, 'deny'));
  await workerStatus(request, worker, 'completed');
  assert.equal(decisions.get('deny-group'), false);
  assert.equal((await responseJson(await request(`/tasks/${task.id}`))).task.approval, undefined);

  const cancelledTask = await dispatch('cancel-group');
  const cancelled = await awaitApproval();
  await responseJson(await request(`/tasks/${cancelledTask.id}/cancel`, 'POST', {}));
  await workerStatus(request, worker, 'cancelled');
  assert.equal(decisions.get('cancel-group'), false);
  await responseJson(await decide(cancelled.approval.id, 'allow'), 409);

  const interruptedTask = await dispatch('restart-group');
  const interrupted = await awaitApproval();
  assert.equal(interrupted.approval.taskId, interruptedTask.id);
  await fixture.restart(state => {
    const outcomes = Object.fromEntries(state.tasks.flatMap(item => item.fileApprovals ?? [])
      .map(item => [item.toolUseId, item.status]));
    assert.deepEqual(outcomes, {
      'allow-direct': 'allowed', 'deny-group': 'denied', 'cancel-group': 'cancelled', 'restart-group': 'cancelled',
    });
  });
  assert.equal(decisions.get('restart-group'), false);
  const reopened = await snapshot();
  assert.equal(reopened.workerApprovals[workerId], undefined);
  assert.equal(reopened.members[0].access, 'read-only');
  await responseJson(await decide(interrupted.approval.id, 'allow'), 409);
  assert.deepEqual(accesses, ['read-only', 'read-only', 'read-only', 'read-only']);
});

test('sidebar browser uses effective project permissions for each run',
  { timeout: 10_000 }, async t => {
    const received = [];
    const fixture = await workerFixture(t, async ({ onEvent, sidebarBrowser, signal }) => {
      await onEvent({ type: 'started', sessionId: sdkSession });
      await sidebarBrowser('read', {}, signal);
      if (received.at(-1) === 'full-access') {
        const result = await sidebarBrowser('act', { steps: [{ action: 'click', target: { name: '发布' } }] }, signal);
        assert.equal(result.status, 'stopped');
      }
      return { sessionId: sdkSession, text: 'Done' };
    }, { async controlBrowser(control, signal, confirm) {
      if (control.operation === 'act') {
        assert.equal(control.access, 'full-access');
        const allowed = await confirm({ action: 'click', origin: 'https://example.test', label: '发布' }, signal);
        assert.equal(allowed, false);
        return { status: 'stopped' };
      }
      if (control.operation === 'read') {
        signal.throwIfAborted();
        received.push(control.access);
        return { page: {} };
      }
    } });
    const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
    const levels = ['read-only', 'workspace-write', 'full-access'];
    for (const access of levels) {
      await fixture.service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access }, true);
      const id = randomUUID();
      await fixture.service.createWorkerSession({ ...scope, id, text: 'Read page', resolveModel: () => selectedModel });
      if (access === 'full-access') {
        let approval;
        while (!approval) {
          approval = (await fixture.service.snapshot(scope.conversationId, scope.cwd)).workerApprovals?.[projectWorkerId]?.[0];
          if (!approval) await delay(20, undefined, { signal: t.signal });
        }
        assert.equal(approval.tool, 'SidebarBrowser');
        assert.equal(approval.browserLabel, '发布');
        await fixture.service.decideFileApproval({ id: approval.id, conversationId: scope.conversationId, cwd: scope.cwd, decision: 'deny' });
      }
      await workerStatus(fixture.request, sessionPath(scope.conversationId, projectWorkerId) + '/' + id, 'completed');
    }
    assert.deepEqual(received, levels);
  });

test('local HTML checks honor project access and limit full access to one check and one recheck', { timeout: 10_000 }, async t => {
  const outcomes = [];
  const renders = [];
  const input = { path: 'logo-preview.html', widths: [1440] };
  const fixture = await workerFixture(t, async ({ onEvent, checkBrowser, signal }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    const first = await checkBrowser(input, signal);
    outcomes.push(first.status);
    if (first.status === 'checked') {
      assert.equal(first.frames[0].attachment.attachmentId, 'preview');
      for (const recheck of [false, true, true]) {
        outcomes.push((await checkBrowser({ ...input, recheck }, signal)).status);
      }
    }
    return { sessionId: sdkSession, text: 'Done' };
  }, {
    attachments: { async saveImage() { return { attachmentId: 'preview' }; } },
    async checkBrowser(request, signal) {
      signal.throwIfAborted();
      renders.push(request.input);
      return { status: 'checked', frames: [{ width: 1440, base64: Buffer.from('preview').toString('base64') }] };
    },
  });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  await writeFile(join(scope.cwd, input.path), '<h1>Logo</h1>');
  for (const access of ['read-only', 'workspace-write', 'full-access']) {
    await fixture.service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access }, true);
    const id = randomUUID();
    await fixture.service.createWorkerSession({ ...scope, id, text: 'Check logo', resolveModel: () => selectedModel });
    while (true) {
      const snapshot = await fixture.service.snapshot(scope.conversationId, scope.cwd);
      const approval = snapshot.workerApprovals?.[projectWorkerId]?.[0];
      if (approval) {
        assert.notEqual(access, 'full-access', 'Full access unexpectedly requested local HTML approval');
        assert.equal(approval.tool, 'BrowserCheck');
        await fixture.service.decideFileApproval({ ...scope, id: approval.id, decision: 'deny' });
        break;
      }
      if (renders.length) break;
      await delay(10, undefined, { signal: t.signal });
    }
    await workerStatus(fixture.request, sessionPath(scope.conversationId, projectWorkerId) + '/' + id, 'completed');
  }
  assert.deepEqual(outcomes, ['skipped', 'skipped', 'checked', 'skipped', 'checked', 'skipped']);
  assert.deepEqual(renders, [input, { ...input, recheck: true }]);
});

test('browser checks return screenshots and approve one follow-up after a page edit', { timeout: 10_000 }, async t => {
  const checks = [];
  const outcomes = new Map();
  const fixture = await workerFixture(t, async ({ prompt, promptId, onEvent, checkBrowser, signal, cwd }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    const input = { path: 'index.html', widths: [390, 1440] };
    const assetsOnly = prompt === 'Recheck CSS changes';
    const first = await checkBrowser(input, signal);
    const repeated = await checkBrowser(input, signal);
    if (first.status === 'checked') {
      assert.equal(first.frames[0].attachment.attachmentId, 'preview');
      assert.equal(first.frames[0].data.toString(), 'preview bytes');
      await writeFile(join(cwd, assetsOnly ? 'page.css' : 'index.html'), assetsOnly ? 'body { margin: 0 }' : '<h1>Revised page</h1>');
    }
    const followUp = await checkBrowser(assetsOnly ? { ...input, recheck: true } : input, signal);
    const extra = await checkBrowser({ ...input, recheck: true }, signal);
    outcomes.set(prompt, [first.status, repeated.status, followUp.status, extra.status]);
    await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: first.status });
    return { sessionId: sdkSession, text: first.status };
  }, {
    attachments: { async saveImage({ name }) {
      assert.equal(name, '网页检查-390x900.jpg');
      return { attachmentId: 'preview' };
    } },
    async checkBrowser(request, signal) {
      signal.throwIfAborted();
      checks.push(request);
      return { status: 'checked', frames: [{ width: 390, base64: Buffer.from('preview bytes').toString('base64') }] };
    },
  });
  const { request, workspace } = fixture;
  await writeFile(join(workspace, 'index.html'), '<h1>Local page</h1>');
  await responseJson(await request('/conversations/session-main/members/default-development', 'PUT', {}));
  const worker = sessionPath();
  const decide = (id, decision) => request(`/approvals/${id}`, 'POST', { conversationId: 'session-main', decision });
  async function awaitApproval() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await responseJson(await request('?conversationId=session-main'));
      const approval = snapshot.workerApprovals?.[workerId]?.[0];
      if (approval) return { approval, snapshot };
      await delay(10);
    }
    assert.fail('Expected a browser approval');
  }

  const direct = { id: randomUUID(), text: 'Allow browser check' };
  await responseJson(await request(worker, 'POST', direct), 201);
  const privateView = await awaitApproval();
  assert.equal(privateView.snapshot.tasks.length, 0);
  assert.equal(privateView.approval.tool, 'BrowserCheck');
  assert.equal(privateView.approval.path, 'index.html');
  assert.deepEqual(privateView.approval.widths, [390, 1440]);
  assert.equal(checks.length, 0);
  const choices = await Promise.all([decide(privateView.approval.id, 'allow'), decide(privateView.approval.id, 'allow')]);
  assert.deepEqual(choices.map(response => response.status).sort(), [200, 409]);
  const followUp = await awaitApproval();
  assert.notEqual(followUp.approval.id, privateView.approval.id);
  assert.equal(checks.length, 1);
  await responseJson(await decide(followUp.approval.id, 'allow'));
  await workerStatus(request, `${worker}/${direct.id}`, 'completed');
  assert.deepEqual(outcomes.get(direct.text), ['checked', 'skipped', 'checked', 'skipped']);
  assert.equal(checks.length, 2);
  assert.notEqual(checks[0].fingerprint, checks[1].fingerprint);
  assert.equal(checks[0].workspace, workspace);

  const css = { id: randomUUID(), text: 'Recheck CSS changes' };
  await responseJson(await request(worker, 'POST', css), 201);
  await responseJson(await decide((await awaitApproval()).approval.id, 'allow'));
  await responseJson(await decide((await awaitApproval()).approval.id, 'allow'));
  while (!outcomes.has(css.text)) await delay(10, undefined, { signal: t.signal });
  await workerStatus(request, `${worker}/${direct.id}`, 'completed');
  assert.deepEqual(outcomes.get(css.text), ['checked', 'skipped', 'checked', 'skipped']);
  assert.equal(checks[2].fingerprint, checks[3].fingerprint);
  assert.equal(checks[3].input.recheck, true);

  const groupPrompt = 'Decline browser check';
  const task = await fixture.service.dispatch({ workerName: '开发专家', workspace, conversationId: 'session-main',
    prompt: groupPrompt, submissionId: groupPrompt, modelSelection: selectedModel });
  const groupView = await awaitApproval();
  assert.deepEqual(groupView.snapshot.tasks.find(item => item.id === task.id).approvals, [groupView.approval]);
  await responseJson(await decide(groupView.approval.id, 'deny'));
  while (!outcomes.has(groupPrompt)) await delay(10, undefined, { signal: t.signal });
  assert.deepEqual(outcomes.get(groupPrompt), ['skipped', 'skipped', 'skipped', 'skipped']);
  assert.equal(checks.length, 4);
});

test('only full-access project turns can approve one test window and retain the selected screenshot', { timeout: 15_000 }, async t => {
  const target = { title: 'Test application', path: 'example.exe', pid: 123, hwnd: '345', started: 'test' };
  const inspect = { title: target.title, action: 'inspect' };
  const image = { width: 1, height: 1, attachmentId: 'a'.repeat(64), mediaType: 'image/png', name: 'result.png' };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC';
  const log = [];
  const fixture = await workerFixture(t, async input => {
    const { signal, onEvent, checkTestWindow, prompt, promptId } = input;
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    if (input.access !== 'full-access') {
      assert.equal(checkTestWindow, undefined);
      assert.equal(typeof input.captureTestWindow, 'function');
      return { sessionId: sdkSession, text: 'Screenshots only' };
    }
    const page = await checkTestWindow(inspect, signal);
    if (prompt === 'deny') {
      assert.equal(page.status, 'skipped');
      await assert.rejects(checkTestWindow(inspect, signal), /已结束/);
      return { sessionId: sdkSession, text: 'Declined' };
    }
    assert.equal(page.status, 'completed');
    await assert.rejects(checkTestWindow({ ...inspect, title: 'Other' }, signal), /已批准/);
    const write = await checkTestWindow({ ...inspect, action: 'invoke', target: 'save' }, signal);
    assert.equal(write.status, 'completed');
    await assert.rejects(input.captureTestWindow({ title: 'Other' }, signal), /授权/);
    const capture = await input.captureTestWindow({ title: target.title }, signal);
    const replyImages = capture.frames.map(frame => frame.attachment);
    const text = 'Saved';
    fixture.history.set(sdkSession, [{ id: 'assistant:verified', type: 'assistant', text, at: new Date().toISOString() }]);
    await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: text,
      assistantId: 'verified', assistantIds: ['verified'], replyImages });
    return { sessionId: sdkSession, text };
  }, {
    worktrees: { executionDirectory: async (_id, cwd) => cwd, location: (_id, cwd) => cwd },
    windowDriver: async () => ({
      resolveWindow: () => target,
      createWindowSession({ window }) {
        assert.deepEqual(window, target);
        return { run({ action }) { log.push(action); return { controls: [] }; }, close() { log.push('closed'); } };
      },
    }),
    attachments: { async saveImage() { return image; }, async readImage() { return { data: Buffer.from(png, 'base64') }; } },
    async captureTestWindow({ title, expectedHwnd }) {
      assert.equal(expectedHwnd, target.hwnd);
      return { title, png, width: 1, height: 1, status: 'completed' };
    },
  });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const setAccess = access => fixture.service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access }, true);
  const run = text => fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text, resolveModel: () => selectedModel });
  for (const access of ['read-only', 'workspace-write']) {
    await setAccess(access);
    assert.equal((await run(access)).status, 'completed');
  }
  await setAccess('full-access');
  for (const decision of ['deny', 'allow']) {
    const task = run(decision);
    let approval;
    while (!approval) {
      const snapshot = await fixture.service.snapshot(scope.conversationId, scope.cwd);
      approval = snapshot.workerApprovals?.[projectWorkerId]?.[0];
      if (!approval) await delay(20, undefined, { signal: t.signal });
    }
    assert.equal(approval.tool, 'TestWindow');
    assert.equal(approval.path, target.title);
    assert.equal(approval.scope, target.path);
    await fixture.service.decideFileApproval({ ...scope, id: approval.id, decision });
    const result = await task;
    assert.equal(result.status, 'completed', result.error);
  }
  assert.deepEqual(log, ['inspect', 'invoke', 'closed']);
  const images = async () => {
    const { entries } = await fixture.service.readWorkerSession(scope);
    return entries.filter(row => row.type === 'assistant' && row.imageAttachments).map(row => [row.text, row.imageAttachments]);
  };
  assert.deepEqual(await images(), [['Saved', [image]]]);
  await fixture.restart();
  assert.deepEqual(await images(), [['Saved', [image]]]);
  const branch = await fixture.service.snapshotProjectConversation(scope.conversationId, scope.cwd, t.signal);
  assert.deepEqual(branch.find(row => row.text === 'Saved').imageAttachments, [image]);
  fixture.archivedSessionIds.push(scope.conversationId);
  assert.deepEqual(await images(), [['Saved', [image]]]);
});

test('controlled project windows bind approvals to each call, hide values in logs and close before handoff',
  { timeout: 25_000 }, async t => {
    const target = { title: 'Window fixture', path: 'example.exe', pid: 123, hwnd: '345', started: 'test' };
    const inspect = { title: target.title, action: 'inspect' };
    const fill = { ...inspect, action: 'setValue', target: 'Note', value: 'sample input' };
    const field = { role: 'Edit', automationId: 'Note', name: 'Description', value: 'start' };
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC';
    const events = [], diagnostics = [], excluded = [];
    let standalone = false;
    const fixture = await workerFixture(t, async ({ signal, onEvent, promptId, prompt, access, operateWindow, checkTestWindow, captureTestWindow }) => {
      await onEvent({ type: 'started', sessionId: sdkSession });
      await onEvent({ type: 'chat-input', id: promptId });
      if (standalone) {
        assert.equal(operateWindow, undefined);
        assert.equal(typeof checkTestWindow, 'function');
        return { sessionId: sdkSession, text: 'Legacy' };
      }
      assert.equal(checkTestWindow, undefined);
      assert.equal(typeof operateWindow, 'function');
      await assert.rejects(captureTestWindow({ title: target.title }, signal), /inspect/);
      assert.equal((await operateWindow(inspect, signal)).status, 'completed');
      assert.equal((await operateWindow(inspect, signal)).status, 'completed');
      const requested = prompt === 'deny' ? { ...inspect, action: 'invoke', target: 'Delete' } : fill;
      const result = await operateWindow(requested, signal);
      if (access === 'read-only') {
        assert.equal(result.status, 'skipped');
        await assert.rejects(operateWindow(inspect, signal), /已结束/);
        return { sessionId: sdkSession, text: 'Read only' };
      }
      if (prompt === 'deny') assert.equal(result.status, 'skipped');
      else {
        assert.equal(result.status, 'completed');
        assert.equal(result.before.value, 'start');
        const capture = await captureTestWindow({ title: target.title }, signal);
        assert.equal(capture.frames.length, 1);
        assert.equal((await operateWindow({ ...inspect, action: 'handoff' }, signal)).status, 'handoff');
      }
      await assert.rejects(operateWindow(inspect, signal), /已结束/);
      return { sessionId: sdkSession, text: 'Done' };
    }, {
      windowTasks: true,
      isStandalone: workspace => { assert.equal(workspace.id, 'work'); return standalone; },
      diagnostics: { write(_level, key, info) { if (key === 'app.worker.window') diagnostics.push(info); } },
      models: { list: async () => [selectedModel], select: async selection => selection,
        resolve: async selection => ({ ...selection, baseUrl: 'http://127.0.0.1' }) },
      startGateway({ excludedTools }) {
        excluded.push([...excludedTools].filter(name => /__(?:operate_window|check_test_window)$/u.test(name)));
        return { baseUrl: 'http://127.0.0.1', close: async () => {} };
      },
      windowDriver: async () => ({
        resolveWindow: () => target,
        createWindowSession({ controlled }) {
          assert.equal(controlled, true);
          return {
            async run(step, signal, approve) {
              if (step.action === 'inspect') return { controls: [field] };
              if (!await approve(field, signal)) return { status: 'skipped' };
              events.push('write');
              return { dispatched: true, controls: [{ ...field, value: step.value }] };
            },
            withApproval: (callback, signal) => callback(signal, () => events.push('verify')),
            close() { events.push('close'); },
          };
        },
      }),
      attachments: { async saveImage() { events.push('save'); return { name: 'capture.png' }; } },
      async captureTestWindow({ title, expectedHwnd }, signal, approve) {
        assert.equal(expectedHwnd, target.hwnd);
        assert.equal(await approve({ title }, signal), true);
        events.push('capture');
        return { title, png, width: 1, height: 1, status: 'completed' };
      },
    });
    const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
    const run = text => fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text, resolveModel: () => selectedModel });
    async function decide(tool, decision = 'allow') {
      let approval;
      while (!approval) {
        const snapshot = await fixture.service.snapshot(scope.conversationId, scope.cwd);
        approval = snapshot.workerApprovals?.[projectWorkerId]?.[0];
        if (!approval) await delay(10, undefined, { signal: t.signal });
      }
      assert.equal(approval.tool, tool);
      assert.equal(approval.path, target.title);
      if (tool === 'WindowHandoff') assert.equal(events.at(-1), 'close');
      const answer = { ...scope, id: approval.id, decision };
      await fixture.service.decideFileApproval(answer);
      await assert.rejects(fixture.service.decideFileApproval(answer), { status: 409 });
      return approval;
    }
    for (const access of ['read-only', 'workspace-write', 'full-access']) {
      await fixture.service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access }, true);
      const task = run(access);
      if (access === 'full-access') {
        assert.equal((await decide('WindowScreenshot')).controlled, true);
        await decide('WindowHandoff');
      } else if (access === 'workspace-write') {
        const first = await decide('WindowOperation');
        assert.equal(first.scope, target.path);
        assert.equal(first.windowAction, 'inspect');
        assert.equal(first.access, access);
        const next = await decide('WindowOperation');
        assert.equal(next.windowAction, fill.action);
        assert.equal(next.preview.value, fill.value);
        assert.equal(next.preview.automationId, fill.target);
        assert.equal((await decide('WindowScreenshot')).controlled, true);
        await decide('WindowHandoff');
      } else {
        const first = await decide('WindowOperation');
        assert.equal(first.scope, target.path);
        assert.equal(first.windowAction, 'inspect');
        assert.equal(first.access, access);
      }
      const result = await task;
      assert.equal(result.status, 'completed', result.error);
      assert.deepEqual(events.splice(0), access === 'read-only' ? ['close'] : ['write', 'verify', 'capture', 'save', 'close']);
    }
    const denied = run('deny');
    await decide('WindowOperation', 'deny');
    assert.equal((await denied).status, 'completed');
    assert.deepEqual(events, ['close']);
    assert.equal(diagnostics.at(-1).outcome, 'denied');
    assert.equal(diagnostics.at(-1).workspaceId, 'work');
    assert.doesNotMatch(JSON.stringify(diagnostics), /sample input|example\.exe|Window fixture/);
    standalone = true;
    assert.equal((await run('legacy')).status, 'completed');
    assert.deepEqual(excluded, [...Array(4).fill(['mcp__workpai_playwright__check_test_window']), ['mcp__workpai_playwright__operate_window']]);
    await fixture.restart(state => {
      const approvals = state.tasks.flatMap(task => task.fileApprovals ?? []);
      assert.equal(approvals.length, 8);
      assert.doesNotMatch(JSON.stringify(approvals), /sample input|Description/);
    });
    assert.deepEqual(events, ['close']);
  });

test('changing the project permission invalidates an open window even when the task can keep running',
  { timeout: 10_000 }, async t => {
    const ready = Promise.withResolvers();
    const updated = Promise.withResolvers();
    const target = { title: 'Permission fixture', path: 'example.exe', pid: 3, hwnd: '123', started: 'first' };
    const inspect = { title: target.title, action: 'inspect' };
    let runs = 0;
    const fixture = await workerFixture(t, async ({ signal, onEvent, operateWindow, isWindowRevoked, promptId }) => {
      await onEvent({ type: 'started', sessionId: sdkSession });
      await onEvent({ type: 'chat-input', id: promptId });
      assert.equal((await operateWindow(inspect, signal)).status, 'completed');
      assert.equal(isWindowRevoked(), false);
      ready.resolve();
      await updated.promise;
      assert.equal(signal.aborted, false);
      assert.equal(isWindowRevoked(), true);
      assert.equal((await operateWindow(inspect, signal)).status, 'failed');
      return { sessionId: sdkSession, text: 'Stopped window control' };
    }, {
      windowTasks: true,
      windowDriver: async () => ({ resolveWindow: () => target, createWindowSession: () => ({
        run() { runs++; return { controls: [] }; }, close() {},
      }) }),
      attachments: { saveImage: assert.fail }, captureTestWindow: assert.fail,
    });
    const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
    const setAccess = access => fixture.service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access }, true);
    await setAccess('read-only');
    const task = fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text: 'Check', resolveModel: () => selectedModel });
    let approval;
    while (!approval) {
      approval = (await fixture.service.snapshot(scope.conversationId, scope.cwd)).workerApprovals?.[projectWorkerId]?.[0];
      if (!approval) await delay(10, undefined, { signal: t.signal });
    }
    await fixture.service.decideFileApproval({ ...scope, id: approval.id, decision: 'allow' });
    await ready.promise;
    await setAccess('workspace-write');
    updated.resolve();
    const result = await task;
    assert.equal(result.status, 'completed', result.error);
    assert.equal(runs, 1);
  });

test('stopping a Worker or lowering access retires a pending window write approval', { timeout: 15_000 }, async t => {
  const target = { title: 'Consent fixture', path: 'example.exe', pid: 3, hwnd: '123', started: 'first' };
  const inspect = { title: target.title, action: 'inspect' };
  const events = [];
  const fixture = await workerFixture(t, async ({ signal, onEvent, operateWindow, promptId }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    await operateWindow(inspect, signal);
    await operateWindow({ ...inspect, action: 'invoke', target: 'Save' }, signal);
    signal.throwIfAborted();
    return { sessionId: sdkSession, text: 'Done' };
  }, {
    windowTasks: true,
    windowDriver: async () => ({ resolveWindow: () => target, createWindowSession: ({ signal }) => {
      signal.addEventListener('abort', () => events.push('revoked'), { once: true });
      return {
        async run(step, current, approve) {
          const button = { name: 'Save', role: 'Button' };
          if (step.action === 'inspect') return { controls: [button] };
          if (!await approve(button, current)) return { status: 'skipped' };
          events.push('dispatch');
          return { dispatched: true, controls: [button] };
        },
        close() { events.push('close'); },
      };
    } }),
    attachments: { saveImage: assert.fail }, captureTestWindow: assert.fail,
  });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const { service } = fixture;
  const setAccess = access => service.saveSessionWorker(scope.conversationId, scope.workerId, scope.cwd, { access }, true);
  const current = async () => (await service.snapshot(scope.conversationId, scope.cwd)).workerApprovals?.[projectWorkerId]?.[0];
  async function pending(action) {
    let card;
    while (!(card = await current())) await delay(10, undefined, { signal: t.signal });
    assert.equal(card.windowAction, action);
    return { ...scope, id: card.id, decision: 'allow' };
  }
  for (const reason of ['stop', 'downgrade']) {
    await setAccess('full-access');
    const id = randomUUID();
    const task = service.runProjectWorker({ ...scope, id, text: reason, resolveModel: () => selectedModel });
    const stale = await pending('invoke');
    if (reason === 'stop') await service.stopProjectRun({ ...scope, runId: id, signal: t.signal });
    else await setAccess('read-only');
    await assert.rejects(service.decideFileApproval(stale), { status: 409 });
    assert.equal((await task).status, 'failed');
    assert.equal((await service.readWorkerSession({ ...scope, id })).session.status, 'cancelled');
    assert.equal(await current(), undefined);
    assert.deepEqual(events.splice(0), ['revoked', 'close']);
  }
});

test('Worker can request a fresh Playwright approval after a failed check',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 35_000 }, async t => {
    let ready = false;
    const server = createServer((_request, response) => response.writeHead(ready ? 200 : 503, {
      'Content-Type': 'text/html',
    }).end('<h1>Local preview</h1>')).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const input = { url: `http://127.0.0.1:${server.address().port}/`, screenshot: false };
    const outcomes = [];
    const fixture = await workerFixture(t, async ({ promptId, onEvent, checkSite, signal }) => {
      await onEvent({ type: 'started', sessionId: sdkSession });
      await onEvent({ type: 'chat-input', id: promptId });
      outcomes.push((await checkSite(input, signal)).status);
      ready = true;
      outcomes.push((await checkSite(input, signal)).status);
      outcomes.push((await checkSite(input, signal)).status);
      return { text: 'Checked', sessionId: sdkSession };
    }, { attachments: { saveImage: () => assert.fail('Capture was disabled') } });
    const conversationId = 'session-main';
    const scope = { conversationId, cwd: fixture.workspace, resolveModel: () => selectedModel };
    await fixture.service.saveSessionWorker(conversationId, projectWorkerId, fixture.workspace, { access: 'workspace-write' }, true);
    const run = fixture.service.runProjectWorker({ ...scope, id: randomUUID(), text: 'Check the preview' });
    const approved = [];
    while (approved.length < 2) {
      t.signal.throwIfAborted();
      const snapshot = await fixture.service.snapshot(conversationId, fixture.workspace);
      const approval = snapshot.workerApprovals?.[projectWorkerId]?.find(item => !approved.includes(item.id));
      if (!approval) {
        await delay(20, undefined, { signal: t.signal });
        continue;
      }
      assert.equal(approval.tool, 'PlaywrightCheck');
      await responseJson(await fixture.request(`/approvals/${approval.id}`, 'POST', { conversationId, decision: 'allow' }));
      approved.push(approval.id);
    }
    assert.equal((await run).status, 'completed');
    assert.deepEqual(outcomes, ['failed', 'completed', 'skipped']);
  });

test('project command approval shows the exact request and executes only once after consent', { timeout: 10_000 }, async t => {
  const command = 'local-client inspect --target "project preview"';
  const justification = 'The sandbox could not connect to the local client.';
  const executed = [];
  const fixture = await workerFixture(t, async ({ prompt, cwd, onEvent, promptId, signal, requestCommandAccess }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    await onEvent({ type: 'chat-input', id: promptId });
    assert.equal(typeof requestCommandAccess, 'function');
    const ask = () => requestCommandAccess({ command, cwd, justification, signal }, async approvedSignal => {
      approvedSignal.throwIfAborted();
      executed.push(prompt);
      return { content: [] };
    });
    if (prompt === 'allow') await ask();
    else await assert.rejects(ask(), /未获单次授权/u);
    signal.throwIfAborted();
    await assert.rejects(ask(), /已申请过/u);
    return { sessionId: sdkSession, text: 'Done' };
  }, { workerOnly: true, workspaceTools: {} });
  const { service, workspace } = fixture;
  const scope = { conversationId: 'session-main', cwd: workspace };
  const current = async () => (await service.snapshot(scope.conversationId, workspace)).workerApprovals?.[projectWorkerId]?.[0];
  for (const text of ['deny', 'allow', 'downgrade']) {
    const task = service.runProjectWorker({ ...scope, text, id: randomUUID(), fromProjectComposer: true, resolveModel: () => selectedModel });
    let card;
    while (!(card = await current())) {
      await Promise.race([delay(10, undefined, { signal: t.signal }), task.then(result => assert.fail(result.error || 'Expected approval'))]);
    }
    assert.equal(card.tool, 'WorkspaceCommand');
    assert.equal(card.command, command);
    assert.equal(card.path, workspace);
    assert.equal(card.justification, justification);
    assert.deepEqual(executed, text === 'downgrade' ? ['allow'] : []);
    const decision = { ...scope, id: card.id, decision: text === 'deny' ? 'deny' : 'allow' };
    if (text === 'downgrade') await service.saveSessionWorker(scope.conversationId, projectWorkerId, workspace, { access: 'read-only' }, true);
    else await service.decideFileApproval(decision);
    await assert.rejects(service.decideFileApproval(decision), { status: 409 });
    const result = await task;
    assert.equal(result.status, text === 'downgrade' ? 'failed' : 'completed', result.error);
    assert.deepEqual(executed, text === 'deny' ? [] : ['allow']);
    assert.equal(await current(), undefined);
  }
});

test('project command approval is unavailable outside ordinary workspace-write turns', async t => {
  const runs = [];
  const { service, workspace, request } = await workerFixture(t, async input => {
    runs.push(input);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    return { sessionId: sdkSession, text: 'Done' };
  }, { workerOnly: true, workspaceTools: {} });
  const scope = { conversationId: 'session-main', cwd: workspace };
  async function send(text) {
    const result = await service.runProjectWorker({ ...scope, text, id: randomUUID(), fromProjectComposer: true, resolveModel: () => selectedModel });
    assert.equal(result.status, 'completed', result.error);
    const input = runs.pop();
    assert.equal(input.requestCommandAccess, undefined, text);
    return input;
  }
  for (const access of ['read-only', 'full-access']) {
    await service.saveSessionWorker(scope.conversationId, projectWorkerId, workspace, { access }, true);
    assert.equal((await send(access)).access, access);
  }
  const id = randomUUID();
  await service.createWorkerSession({ ...scope, workerId: projectWorkerId, id, accessLimit: 'workspace-write',
    text: 'Automatically delegated worktree task', resolveModel: () => selectedModel });
  await workerStatus(request, sessionPath(scope.conversationId, projectWorkerId) + '/' + id, 'completed');
  const assigned = runs.pop();
  assert.equal(assigned.access, 'workspace-write');
  assert.equal(assigned.requestCommandAccess, undefined, 'parallel work keeps its own ceiling');
  await service.saveSessionWorker(scope.conversationId, projectWorkerId, workspace, { access: 'workspace-write' }, true);
  assert.equal(typeof (await send('/init-project')).proposeProjectInstructions, 'function');
  assert.equal((await send('/compact')).manualCompact, true);
  assert.equal((await send('请独立审查这份交付文档')).independentReview, true);
  await service.changeProjectPlan({ ...scope, action: 'enter' });
  assert.equal((await send('Review the plan')).reviewPlan, true);
});

test('worker command approval is one-shot and revocation cancels an active command', { timeout: 10_000 }, async t => {
  const executing = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const command = 'echo approved';
  const justification = 'The fixture needs a command outside the sandbox.';
  const { request, service, workspace } = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.requestCommandAccess({ command, cwd: input.cwd, justification, signal: input.signal }, async signal => {
      executing.resolve();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      cancelled.resolve();
    });
    input.signal.throwIfAborted();
    return { sessionId: sdkSession, text: 'Done' };
  }, { workspaceTools: {} });
  const worker = await service.saveWorker(undefined, { name: 'Terminal worker', role: '开发', access: 'full-access' });
  await responseJson(await request(`/conversations/session-main/members/${worker.id}`, 'PUT', {}));
  const task = await service.dispatch({ workerName: worker.name, workerId: worker.id, workspace, conversationId: 'session-main',
    prompt: 'Run an approved command', submissionId: 'terminal-approval', modelSelection: selectedModel,
    delegation: { access: 'workspace-write', role: worker.role } });
  let approval;
  for (let attempt = 0; attempt < 100 && !approval; attempt++) {
    const snapshot = await responseJson(await request('?conversationId=session-main'));
    approval = snapshot.workerApprovals?.[worker.id]?.[0];
    if (approval) assert.deepEqual(snapshot.tasks.find(item => item.id === task.id).approvals, [approval]);
    else await delay(10);
  }
  assert.equal(approval?.tool, 'WorkspaceCommand');
  assert.equal(approval.path, workspace);
  assert.equal(approval.command, command);
  assert.equal(approval.justification, justification);
  const decide = () => request(`/approvals/${approval.id}`, 'POST', { conversationId: 'session-main', decision: 'allow' });
  assert.deepEqual((await Promise.all([decide(), decide()])).map(response => response.status).sort(), [200, 409]);
  await executing.promise;
  await responseJson(await request(`/conversations/session-main/${worker.id}`, 'PUT', { access: 'read-only' }));
  await cancelled.promise;
  await workerStatus(request, `${sessionPath('session-main', worker.id)}/${task.id}`, 'cancelled');
});

test('Worker question answers settle only the matching interaction in the originating group', { timeout: 10_000 }, async t => {
  const questions = [
    { question: 'Which filename?', header: 'Filename', multiSelect: false,
      options: [{ label: 'notes.txt', description: '' }, { label: 'summary.txt', description: '' }] },
    { question: 'Which parts?', header: 'Parts', multiSelect: true,
      options: [{ label: 'Outline', description: '' }, { label: 'Examples', description: '' }] },
  ];
  const received = new Map();
  const fixture = await workerFixture(t, async ({ prompt, promptId, onEvent, requestUserQuestions, signal }) => {
    await onEvent({ type: 'started', sessionId: sdkSession });
    const answers = await requestUserQuestions({ toolUseId: promptId, questions, signal });
    received.set(prompt, answers);
    signal.throwIfAborted();
    await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: 'Done' });
    return { sessionId: sdkSession, text: 'Done' };
  });
  const { workspace, request } = fixture;
  const snapshot = async conversationId => responseJson(await request(`?conversationId=${conversationId}`));
  async function pending() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const group = await snapshot('session-main');
      const question = group.workerQuestions?.[workerId]?.[0];
      if (question) return { group, question };
      await delay(10);
    }
    assert.fail('Expected a pending Worker question');
  }
  const assign = prompt => fixture.service.dispatch({ workerName: '开发专家', workspace, prompt, submissionId: prompt,
    conversationId: 'session-main', modelSelection: selectedModel });
  const answer = (id, body, conversationId = 'session-main') => request(`/questions/${id}`, 'POST', { conversationId, ...body });

  const task = await assign('Ask the group');
  const { group, question } = await pending();
  assert.equal(group.tasks.find(item => item.id === task.id).question.id, question.id);
  assert.deepEqual(fixture.service.pendingInteractionCounts('session-main', workspace), { approvals: 0, questions: 1 });
  assert.deepEqual(question.questions, questions);
  const worker = `${sessionPath()}/${task.id}`;
  const detail = await responseJson(await request(worker));
  assert.equal(detail.questions[0].id, question.id);
  assert.equal((await snapshot('session-unused')).workerQuestions[workerId], undefined);
  const responses = [{ selected: [], custom: 'custom.txt' }, { selected: ['Outline', 'Examples'], custom: 'Appendix' }];
  await responseJson(await answer(question.id, { answers: responses }, 'session-unused'), 404);
  await responseJson(await answer(question.id, { answers: [{ selected: ['unknown'] }, { selected: [] }] }), 400);
  const decisions = await Promise.all([answer(question.id, { answers: responses }), answer(question.id, { answers: responses })]);
  assert.deepEqual(decisions.map(result => result.status).sort(), [200, 409]);
  await workerStatus(request, worker, 'completed');
  assert.deepEqual(received.get('Ask the group'), responses);
  assert.equal((await snapshot('session-main')).workerQuestions[workerId], undefined);

  await responseJson(await request(`${worker}/messages`, 'POST', { id: randomUUID(), text: 'Ask from the sidebar' }));
  const direct = await pending();
  assert.equal(direct.group.tasks[0].question, undefined);
  assert.deepEqual(fixture.service.pendingInteractionCounts('session-main', workspace), { approvals: 0, questions: 0 });
  assert.equal(direct.question.taskId, task.id);
  await responseJson(await answer(direct.question.id, { cancel: true }));
  await workerStatus(request, worker, 'completed');
  assert.ok(received.has('Ask from the sidebar'));
  assert.equal(received.get('Ask from the sidebar'), undefined);

  const interrupted = await assign('Pending at restart');
  const stale = await pending();
  await fixture.restart(state => {
    const record = state.tasks.find(row => row.id === interrupted.id);
    assert.equal(record.userQuestions[0].status, 'cancelled');
    assert.equal(state.tasks.find(row => row.id === task.id).userQuestions[0].status, 'answered');
  });
  assert.equal((await snapshot('session-main')).workerQuestions[workerId], undefined);
  await responseJson(await answer(stale.question.id, { answers: responses }), 409);
});

test('following the main model inherits its effort at admission for direct, delegated and project work', { timeout: 10_000 }, async t => {
  const model = { provider: 'siliconflow', model: 'xing-test', protocol: 'openai-completions', routeId: 'reasoning-fixture' };
  const route = { ...model, baseUrl: 'http://localhost:7', reasoningEfforts: { off: null, low: 'light', medium: 'normal', high: 'strong' },
    modelReasoning: { defaultEffort: 'low' } };
  let mainSelection = { ...model, reasoningEffort: 'high' };
  const wire = [];
  const sessions = [];
  const fixture = await workerFixture(t, async input => {
    sessions.push(input.sessionId);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    return { sessionId: sdkSession, text: 'Done' };
  }, {
    resolveModel: () => mainSelection,
    models: { list: async () => [model], select: async () => model, resolve: async () => route },
    async startGateway({ reasoning }) {
      wire.push(reasoning?.effort);
      return { apiKey: 'fixture', baseUrl: 'http://localhost:6', async close() {} };
    },
  });
  const { request, service, workspace } = fixture;
  const settings = `/conversations/session-main/${workerId}`;
  const path = sessionPath();
  const initial = { id: randomUUID(), text: 'Start with the parent High' };
  const detail = `${path}/${initial.id}`;
  const send = async text => responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text }));

  await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
  await responseJson(await request(settings, 'PATCH', { reasoningEffort: 'medium' }), 400);
  await responseJson(await request(path, 'POST', initial), 201);
  await workerStatus(request, detail, 'completed');

  mainSelection = { ...model, reasoningEffort: 'medium' };
  await send('Continue with the parent Medium');
  await workerStatus(request, detail, 'completed');
  assert.equal(sessions.at(-1), sdkSession);

  mainSelection = { ...model, reasoningEffort: 'off' };
  await send('Continue with the parent Off');
  await workerStatus(request, detail, 'completed');

  mainSelection = model;
  await send('Continue with the parent catalog default');
  await workerStatus(request, detail, 'completed');

  mainSelection = { ...model, reasoningEffort: 'low' };
  const dev = await service.saveWorker(workerId, { name: '开发专家', role: '开发', access: 'workspace-write' });
  const routed = await service.dispatch({
    workerName: dev.name, prompt: 'Use the captured Router turn setting', workspace, conversationId: 'session-main',
    submissionId: randomUUID(), modelSelection: { ...model, reasoningEffort: 'high' }, resolveModel: () => mainSelection,
  });
  await workerStatus(request, `${path}/${routed.id}`, 'completed');

  const reviewer = await service.saveWorker(undefined, { name: '复核专家', role: '审核测试', access: 'read-only' });
  await responseJson(await request('/conversations/session-main/project-execution', 'POST', {
    action: 'start', summary: 'Inspect a workspace file', criteria: 'Report its status', developerId: dev.id, reviewerId: reviewer.id,
  }));
  await workerStatus(request, detail, 'completed');

  await responseJson(await request(settings, 'PATCH', { model, reasoningEffort: 'off' }));
  await send('Use the independent worker Off');
  await workerStatus(request, detail, 'completed');
  await responseJson(await request(settings, 'PATCH', { model, reasoningEffort: 'medium' }));
  await send('Use the independent worker Medium');
  await workerStatus(request, detail, 'completed');
  assert.deepEqual(wire, ['strong', 'normal', undefined, 'light', 'strong', 'light', undefined, 'normal']);
});

test('reports an explicitly rejected or removed worker effort without silently changing it', { timeout: 10_000 }, async t => {
  const model = { ...selectedModel, protocol: 'openai-completions', routeId: 'rejection-fixture' };
  const route = { ...model, baseUrl: 'http://localhost:7', reasoningEfforts: { low: 'low', high: 'high' } };
  const attempts = [];
  const fixture = await workerFixture(t, async () => {
    attempts.at(-1).onReasoningRejection();
    throw new Error('generic SDK failure');
  }, {
    models: { list: async () => [model], select: async () => model, resolve: async () => route },
    async startGateway(options) {
      attempts.push(options);
      return { apiKey: 'fixture', baseUrl: 'http://localhost:6', async close() {} };
    },
  });
  const { request } = fixture;
  const path = sessionPath();
  const initial = { id: randomUUID(), text: 'Run with High' };
  const detail = `${path}/${initial.id}`;
  await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
  await responseJson(await request(`/conversations/session-main/${workerId}`, 'PATCH', { model, reasoningEffort: 'high' }));
  await responseJson(await request(path, 'POST', initial), 201);
  const rejected = await workerStatus(request, detail, 'failed');
  assert.match(rejected.session.error, /上游模型拒绝了当前推理档位/u);
  assert.deepEqual(attempts[0].reasoning, { effort: 'high' });

  delete route.reasoningEfforts.high;
  await responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text: 'Try again with the removed level' }));
  const removed = await workerStatus(request, detail, 'failed');
  assert.match(removed.session.error, /所选推理档位已不适用.*low/u);
  assert.equal(attempts.length, 1);
});

test('compaction reasoning stays out of live and reopened chats while ordinary reasoning and replay survive', { timeout: 10_000 }, async t => {
  const model = { ...selectedModel, protocol: 'openai-completions', routeId: 'compact-fixture' };
  const scope = { workerId: projectWorkerId, conversationId: 'session-main' };
  const read = () => fixture.service.readWorkerSession({ ...scope, cwd: fixture.workspace });
  const reasoning = snapshot => snapshot.entries.filter(row => row.reasoning).map(row => row.reasoning);
  const compactions = snapshot => snapshot.entries.filter(row => row.type === 'compaction');
  const boundary = { type: 'auto-compact', id: randomUUID(), usedTokens: 1400 };
  let during;
  let after;
  let gateway;
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (input.manualCompact) {
      assert.equal(gateway.reasoningReplay.get('tool-1'), 'tool replay');
      await gateway.onReasoningEnd({ id: 'msg_manual', text: 'Manual summary' });
      return { sessionId: sdkSession, text: '会话已压缩。' };
    }
    await input.onEvent({ type: 'execution', stage: 'compacting' });
    await input.onEvent({ type: 'chat-reasoning', id: 'msg_native_summary', text: 'Native summary', partial: true });
    gateway.onReasoning({ id: 'msg_summary', text: 'Partial summary' });
    during = await read();
    await gateway.onReasoningEnd({ id: 'msg_summary', text: 'Summary', replay: new Map([['tool-1', 'tool replay']]) });
    await input.onEvent({ type: 'execution', stage: null });
    await input.onEvent(boundary);
    await input.onEvent(boundary);
    after = await read();
    await gateway.onReasoningEnd({ id: 'msg_reply', text: 'Current question' });
    await input.onEvent({ type: 'chat-text', id: 'msg_reply', text: 'Answer' });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: 'Answer' });
    return { sessionId: sdkSession, text: 'Answer' };
  }, {
    workerOnly: true,
    models: { select: async () => model, resolve: async () => ({ ...model, baseUrl: 'http://localhost:7' }) },
    async startGateway(options) {
      gateway = options;
      return { apiKey: 'fixture', baseUrl: 'http://localhost:6', async close() {} };
    },
  });
  const send = text => fixture.service.runProjectWorker({ ...scope, cwd: fixture.workspace, text, id: randomUUID(), resolveModel: () => model });
  assert.equal((await send('Resume')).status, 'completed');
  assert.deepEqual(reasoning(during), []);
  assert.deepEqual(compactions(during).map(row => Boolean(row.finishedAt)), [false]);
  assert.deepEqual(compactions(after).map(row => Boolean(row.finishedAt)), [true]);
  assert.equal(compactions(after)[0].at, compactions(during)[0].at);
  assert.deepEqual(reasoning(await read()), ['Current question']);
  await fixture.restart();
  assert.equal((await send('/compact')).status, 'completed');
  assert.deepEqual(reasoning(await read()), ['Current question']);
});

test('worker effort and gateway reasoning stay with the matching route and SDK session', { timeout: 10_000 }, async t => {
  const ark = { provider: 'ark', model: 'deepseek-v4-1-flash-economy-261017', protocol: 'openai-completions', routeId: 'ark-fixture' };
  const route = { ...ark, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' };
  const reasoning = 'Inspecting both files. ' + '细节 '.repeat(11_000) + '检查结束。';
  const received = Promise.withResolvers();
  const finishToolTurn = Promise.withResolvers();
  const readyToCancel = Promise.withResolvers();
  const gateways = [];
  const runs = [];
  const fixture = await workerFixture(t, async input => {
    runs.push(input);
    const number = runs.length;
    const sessionId = number < 4 ? sdkSession : randomUUID();
    const gateway = gateways.at(-1);
    await input.onEvent({ type: 'started', sessionId });
    try {
      if (number === 1) {
        gateway.onReasoning({ id: 'msg_tools', text: 'Inspecting' });
        received.resolve();
        await finishToolTurn.promise;
        const replay = new Map([['call_read', reasoning], ['call_glob', reasoning]]);
        await gateway.onReasoningEnd({ id: 'msg_tools', text: reasoning, replay });
        await input.onEvent({ type: 'activity', id: 'call_read', tool: 'Read', state: 'running' });
      }
      if (number === 2) {
        assert.equal(input.sessionId, sdkSession);
        assert.deepEqual([...gateway.reasoningReplay], [['call_read', reasoning], ['call_glob', reasoning]]);
        gateway.onReasoning({ id: 'msg_cancel', text: 'Visible before cancel' });
        readyToCancel.resolve();
        if (!input.signal.aborted) await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
        return { sessionId, text: '' };
      }
      if (number === 4) assert.equal(input.sessionId, undefined);
      const id = `msg_answer_${number}`;
      await gateway.onReasoningEnd({ id, text: 'Preparing reply' });
      const text = `Answer ${number}`;
      fixture.history.set(sessionId, [...(fixture.history.get(sessionId) ?? []), {
        id: `assistant:${id}`, type: 'assistant', text, at: new Date().toISOString(),
      }]);
      await input.onEvent({ type: 'chat-text', id, text });
      await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: text });
      return { sessionId, text };
    } finally {
      finishToolTurn.resolve();
    }
  }, {
    models: {
      list: async () => [ark, selectedModel],
      select: async selection => selection.provider === ark.provider ? ark : selectedModel,
      resolve: async selection => selection.provider === ark.provider ? route : { ...selectedModel, baseUrl: 'http://localhost:7' },
    },
    async startGateway(options) {
      gateways.push(options);
      return { apiKey: 'fixture', baseUrl: 'http://localhost:6', async close() {} };
    },
  });
  const { request } = fixture;
  const settings = `/conversations/session-main/${workerId}`;
  const path = sessionPath();
  const initial = { id: randomUUID(), text: 'Inspect both files' };
  const detail = `${path}/${initial.id}`;
  const send = text => request(`${detail}/messages`, 'POST', { id: randomUUID(), text });
  try {
    await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
    await responseJson(await request(settings, 'PATCH', { reasoningEffort: 'low' }), 400);
    await responseJson(await request(settings, 'PATCH', { model: ark, reasoningEffort: 'low' }));
    await responseJson(await request(path, 'POST', initial), 201);
    await received.promise;
    assert.equal(gateways[0].reasoning, 'low');
    const live = await responseJson(await request(detail));
    assert.equal(live.entries.find(row => row.id.startsWith('assistant:msg_tools:'))?.reasoning, 'Inspecting');
    finishToolTurn.resolve();
    const done = await workerStatus(request, detail, 'completed');
    assert.deepEqual(done.entries.filter(row => row.type === 'assistant').map(row => [row.reasoning, row.text]),
      [[reasoning, ''], ['Preparing reply', 'Answer 1']]);
    assert.equal(fixture.service.listTasks('session-main').length, 0);
    await fixture.restart();
    assert.equal((await responseJson(await request(detail))).entries.find(row => row.id.startsWith('assistant:msg_tools:'))?.reasoning,
      reasoning);
    await responseJson(await send('Continue using the same model'));
    await readyToCancel.promise;
    await fixture.service.stopWorker({ conversationId: 'session-main', workerId, cwd: fixture.workspace });
    const cancelled = await workerStatus(request, detail, 'cancelled');
    const partial = cancelled.entries.find(row => row.id.startsWith('assistant:msg_cancel:'));
    assert.equal(partial?.reasoning, 'Visible before cancel');
    assert.equal(partial?.reasoningInterrupted, true);
    await responseJson(await request(settings, 'PATCH', { reasoningEffort: 'default' }));
    await responseJson(await send('Use the route default'));
    await workerStatus(request, detail, 'completed');
    assert.equal(gateways[2].reasoning, 'default');
    const switched = await responseJson(await request(settings, 'PATCH', { model: selectedModel }));
    assert.equal(switched.override.reasoningEffort, undefined);
    await responseJson(await send('Use a different model'));
    await workerStatus(request, detail, 'completed');
    assert.equal(gateways[3].reasoningReplay.size, 0);
  } finally {
    finishToolTurn.resolve();
  }
});

test('Worker chat APIs persist active follow-ups, isolate Router tasks and resume the same SDK session', { timeout: 10_000 }, async t => {
  const runReady = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const acknowledge = Promise.withResolvers();
  const acknowledged = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const runs = [];
  const fixture = await workerFixture(t, async input => {
    runs.push({ prompt: input.prompt, id: input.promptId, sessionId: input.sessionId, access: input.access });
    const first = runs.length === 1;
    const entries = [];
    const add = (id, type, text) => entries.push({ id: `${type}:${id}`, type, text, at: new Date().toISOString() });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    add(input.promptId, 'user', input.prompt);
    const inputIds = [input.promptId];
    if (first) {
      await input.onEvent({ type: 'chat-text', id: 'msg_1', text: 'partial fixture', partial: true });
      runReady.resolve();
      const { value: followUp } = await input.messages[Symbol.asyncIterator]().next();
      if (!followUp) throw input.signal.reason ?? new Error('No follow-up received');
      delivered.resolve(followUp);
      await acknowledge.promise;
      inputIds.push(followUp.id);
      await input.onEvent({ type: 'chat-input', id: followUp.id });
      add(followUp.id, 'user', followUp.text);
      acknowledged.resolve();
      await finish.promise;
    }
    const output = first ? 'First combined response' : 'Continuation response';
    const responseId = first ? 'msg_1' : 'msg_2';
    add(responseId, 'assistant', output);
    await input.onEvent({ type: 'chat-text', id: responseId, text: output, partial: false });
    fixture.history.set(sdkSession, [...(fixture.history.get(sdkSession) ?? []), ...entries]);
    await input.onEvent({ type: 'chat-turn', inputIds, status: 'completed', output });
    assert.equal((await input.messages[Symbol.asyncIterator]().next()).done, true);
    return { sessionId: sdkSession, text: output };
  });
  try {
    const { request } = fixture;
    const initial = { id: randomUUID(), text: 'Explain the workspace project' };
    const followUp = { id: randomUUID(), text: 'Also inspect the fixture' };
    const continuation = { id: randomUUID(), text: 'Continue the previous conversation' };
    const path = sessionPath();
    const detail = `${path}/${initial.id}`;
    await responseJson(await request(path), 404);
    await responseJson(await request(path, 'POST', initial), 404);
    await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
    await responseJson(await request(path, 'POST', { ...initial, workspace: 'ignored' }), 400);
    const responses = await Promise.all([request(path, 'POST', initial), request(path, 'POST', initial)]);
    for (const response of responses) {
      const { session } = await responseJson(response, 201);
      assert.equal(session.id, initial.id);
      assert.equal(session.origin, 'direct');
      assert.equal(session.taskId, undefined);
    }
    await runReady.promise;
    assert.deepEqual(fixture.modelResolutions, ['session-main']);
    await responseJson(await request(path, 'POST', { ...initial, text: 'Different text' }), 409);
    const live = await responseJson(await request(detail));
    assert.equal(live.session.status, 'running');
    assert.equal(live.entries.find(entry => entry.type === 'assistant' && entry.text === 'partial fixture')?.partial, true);
    const followResponses = await Promise.all([request(`${detail}/messages`, 'POST', followUp), request(`${detail}/messages`, 'POST', followUp)]);
    for (const response of followResponses) await responseJson(response);
    const sentToSdk = await delivered.promise;
    assert.deepEqual({ id: sentToSdk.id, text: sentToSdk.text }, followUp);
    const rowState = async () => (await responseJson(await request(detail))).entries.find(row => row.id === `user:${followUp.id}`)?.state;
    assert.equal(await rowState(), 'queued');
    acknowledge.resolve();
    await acknowledged.promise;
    assert.equal(await rowState(), 'accepted');
    assert.equal(runs.length, 1);
    finish.resolve();
    const complete = await workerStatus(request, detail, 'completed');
    assert.deepEqual(complete.entries.filter(row => row.type === 'assistant').map(row => row.text), ['First combined response']);
    assert.equal(complete.session.sessionId, sdkSession);
    assert.equal((await responseJson(await request(path))).sessions.length, 1);

    await responseJson(await request(`${sessionPath('session-unused')}/${initial.id}`), 404);
    await responseJson(await request(`/conversations/session-other/members/${workerId}`, 'PUT', {}));
    await responseJson(await request(`${sessionPath('session-other')}/${initial.id}`), 404);
    assert.deepEqual((await responseJson(await request(sessionPath('session-other')))).sessions, []);
    const otherWorker = await fixture.service.saveWorker(undefined, { name: 'Another worker', role: '开发', access: 'read-only' });
    await responseJson(await request(`/conversations/session-main/members/${otherWorker.id}`, 'PUT', {}));
    await responseJson(await request(`${sessionPath('session-main', otherWorker.id)}/${initial.id}`), 404);
    await responseJson(await request(`/tasks/${initial.id}`), 404);
    assert.deepEqual((await responseJson(await request('?conversationId=session-main'))).tasks, []);
    assert.deepEqual((await responseJson(await request())).tasks, []);
    assert.deepEqual(fixture.service.pendingReports(), []);

    await responseJson(await request(`${detail}/messages`, 'POST', continuation));
    const continued = await workerStatus(request, detail, 'completed');
    assert.deepEqual(runs.map(run => [run.id, run.sessionId]), [[initial.id, undefined], [continuation.id, sdkSession]]);
    assert.deepEqual(continued.entries.filter(row => row.type === 'assistant').map(row => row.text), ['First combined response', 'Continuation response']);
    assert.equal((await responseJson(await request(path))).sessions.length, 1);
    assert.deepEqual(fixture.service.pendingReports(), []);
  } finally {
    acknowledge.resolve();
    finish.resolve();
  }
});

test('new project assignments create separate cards and execute in submission order', { timeout: 10_000 }, async t => {
  const started = Promise.withResolvers();
  const finishOriginal = Promise.withResolvers();
  const originalInputClosed = Promise.withResolvers();
  const observed = [];
  const fixture = await workerFixture(t, async input => {
    observed.push({ text: input.prompt, sessionId: input.sessionId });
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onInputSubmitted(input.promptId);
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (input.prompt === '改页面') {
      started.resolve();
      await Promise.race([finishOriginal.promise, delay(3000, undefined, { signal: input.signal, ref: false })]);
    }
    const output = `完成：${input.prompt}`;
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output });
    const { done } = await input.messages[Symbol.asyncIterator]().next();
    if (input.prompt === '改页面') originalInputClosed.resolve(done);
    return { text: output, sessionId: sdkSession };
  });
  const assignment = { workerName: '开发专家', conversationId: 'session-main',
    workspace: fixture.workspace, modelSelection: selectedModel };
  const original = await fixture.service.dispatch({ ...assignment, prompt: '改页面', submissionId: 'page-task', turn: 1 });
  const path = `/conversations/session-main/tasks/${original.id}/continue`;
  await started.promise;
  await responseJson(await fixture.request(path, 'POST', { requestId: 'old', text: '继续原任务' }), 404);
  const first = await fixture.service.dispatch({ ...assignment, prompt: '顺便验证浅色主题', submissionId: 'first', turn: 2 });
  const secondRequest = { ...assignment, prompt: '再补个窄窗口测试', submissionId: 'second', turn: 3 };
  const second = await fixture.service.dispatch(secondRequest);
  assert.equal((await fixture.service.dispatch(secondRequest)).id, second.id);
  assert.equal(new Set([original.id, first.id, second.id]).size, 3);
  assert.equal(fixture.service.getTask(first.id).status, 'queued');
  assert.equal(fixture.service.getTask(second.id).status, 'queued');
  finishOriginal.resolve();
  assert.equal(await originalInputClosed.promise, true, '补充不应进入原执行轮次');
  const detail = `${sessionPath()}/${original.id}`;
  for (let attempt = 0; observed.length < 3 && attempt < 100; attempt += 1) await delay(10);
  await workerStatus(fixture.request, detail, 'completed');
  assert.deepEqual(observed.map(item => item.text), ['改页面', '顺便验证浅色主题', '再补个窄窗口测试']);
  assert.deepEqual(observed.slice(1).map(item => item.sessionId), [sdkSession, sdkSession]);
  assert.deepEqual(fixture.service.listTasks('session-main').map(item => item.id).sort(), [original.id, first.id, second.id].sort());
  assert.deepEqual(fixture.service.pendingReports().filter(report => report.status === 'completed').map(report => report.result),
    observed.map(({ text }) => `完成：${text}`));
});

test('a project follow-up saved by an older version resumes once after restart', { timeout: 10_000 }, async t => {
  const finishing = Promise.withResolvers();
  const observed = [];
  const fixture = await workerFixture(t, async input => {
    observed.push(input.prompt);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onInputSubmitted(input.promptId);
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
    if (input.prompt === '原任务') {
      finishing.resolve();
      await delay(30_000, undefined, { signal: input.signal });
    }
    assert.equal(input.sessionId, sdkSession);
    return { text: input.prompt, sessionId: sdkSession };
  });
  const { id } = await fixture.service.dispatch({ workerName: '开发专家', conversationId: 'session-main',
    workspace: fixture.workspace, prompt: '原任务', submissionId: 'original', modelSelection: selectedModel, turn: 1 });
  const text = '等待执行的补充';
  await finishing.promise;
  await fixture.restart(state => {
    state.tasks.find(task => task.id === id).chatInputs.push({
      id: randomUUID(), text, followUpRequestId: 'waiting', state: 'queued', at: new Date().toISOString(),
    });
  });
  assert.equal(fixture.service.getTask(id).continuation.state, 'queued');
  fixture.service.recoverFollowUps();
  await workerStatus(fixture.request, `${sessionPath()}/${id}`, 'completed');
  assert.equal(fixture.service.getTask(id).continuation.state, 'accepted');
  assert.deepEqual(observed, ['原任务', text]);
});

test('an older project follow-up with an uncertain SDK receipt is kept for review without replay', { timeout: 10_000 }, async t => {
  const reachedSdk = Promise.withResolvers();
  const observed = [];
  const fixture = await workerFixture(t, async input => {
    observed.push(input.prompt);
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onInputSubmitted(input.promptId);
    if (input.prompt === '可能已执行的补充') {
      reachedSdk.resolve();
      await delay(30_000, undefined, { signal: input.signal });
    }
    return { text: '完成', sessionId: sdkSession };
  });
  const { id } = await fixture.service.dispatch({ workerName: '开发专家', conversationId: 'session-main',
    workspace: fixture.workspace, prompt: '原任务', submissionId: 'original', modelSelection: selectedModel, turn: 1 });
  const text = '可能已执行的补充';
  await workerStatus(fixture.request, `${sessionPath()}/${id}`, 'completed');
  await fixture.restart(state => {
    state.tasks.find(task => task.id === id).chatInputs.push({
      id: randomUUID(), text, followUpRequestId: 'uncertain', state: 'queued', at: new Date().toISOString(),
    });
  });
  fixture.service.recoverFollowUps();
  await reachedSdk.promise;
  await fixture.restart();
  fixture.service.recoverFollowUps();
  assert.equal(fixture.service.getTask(id).continuation.state, 'unconfirmed');
  assert.deepEqual(observed, ['原任务', text]);
});

test('project crash recovery closes abandoned activity and offers Continue without replaying the task', async t => {
  let runs = 0;
  const started = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    runs++;
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.onEvent({ type: 'activity', id: 'pending', tool: 'Read', state: 'running' });
    started.resolve();
    await once(input.signal, 'abort');
    throw input.signal.reason;
  }, { workerOnly: true });
  const scope = { conversationId: 'session-main', workerId: projectWorkerId, cwd: fixture.workspace };
  const id = randomUUID();
  await fixture.service.createWorkerSession({ ...scope, id, text: 'Check status', fromProjectComposer: true, resolveModel: () => selectedModel });
  await started.promise;
  const running = await inspectWorkerState(fixture.dataRoot);
  assert.equal(running.tasks.find(task => task.id === id).status, 'running');
  await fixture.restart(state => {
    state.tasks = running.tasks;
  });
  const { session } = await fixture.service.readWorkerSession(scope);
  assert.equal(session.status, 'interrupted');
  assert.equal(session.resumeTaskId, id);
  assert.equal(fixture.service.hasPendingTasks(), false);
  await fixture.restart();
  const saved = await inspectWorkerState(fixture.dataRoot);
  assert.equal(saved.tasks.find(task => task.id === id).activity[0].state, 'interrupted');
  assert.equal(runs, 1);
});

test('Worker chat restart keeps transcript and marks an unacknowledged message as undelivered', { timeout: 10_000 }, async t => {
  const started = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    fixture.history.set(sdkSession, [{ id: 'assistant:native', type: 'assistant', text: 'SDK history', at: new Date().toISOString() }]);
    started.resolve();
    await delay(30_000, undefined, { signal: input.signal });
  });
  const { request } = fixture;
  const initial = { id: randomUUID(), text: 'Initial question' };
  const followUp = { id: randomUUID(), text: 'Queued message before exit' };
  const detail = `${sessionPath()}/${initial.id}`;
  await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
  await responseJson(await request(sessionPath(), 'POST', initial), 201);
  await started.promise;
  await responseJson(await request(`${detail}/messages`, 'POST', followUp));
  await fixture.restart();
  const { session, entries } = await responseJson(await request(detail));
  assert.equal(session.status, 'interrupted');
  assert.equal(session.sessionId, sdkSession);
  assert.equal(entries.find(row => row.id === `user:${initial.id}`)?.state, 'accepted');
  assert.equal(entries.find(row => row.id === `user:${followUp.id}`)?.state, 'not-delivered');
  assert.ok(entries.some(row => row.type === 'assistant' && row.text === 'SDK history'));
  assert.deepEqual(fixture.service.pendingReports(), []);
});

test('right-panel continuation keeps a delegated report intact and rechecks the submitting conversation access', { timeout: 10_000 }, async t => {
  const began = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const runs = [];
  const handoff = { conclusion: 'Delegated conclusion', verification: [{ check: 'Read', outcome: 'passed' }],
    artifacts: [{ label: 'README', ref: 'README.md' }], question: 'Run an additional check?' };
  const fixture = await workerFixture(t, async input => {
    const index = runs.push({ access: input.access, sessionId: input.sessionId, prompt: input.prompt });
    assert.equal(input.collectHandoff, index === 1);
    async function reply(responseId, inputId, output, reportedHandoff) {
      const entry = { id: `assistant:${responseId}`, type: 'assistant', text: output, at: new Date().toISOString() };
      fixture.history.set(sdkSession, [...(fixture.history.get(sdkSession) ?? []), entry]);
      await input.onEvent({ type: 'chat-text', id: responseId, text: output, partial: false });
      await input.onEvent({ type: 'chat-turn', inputIds: [inputId], status: 'completed', output, handoff: reportedHandoff });
    }
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    let output = 'Worker side reply';
    if (index === 1) {
      await input.onEvent({ type: 'activity', id: 'delegated-read', tool: 'Read', state: 'running' });
      await input.onEvent({ type: 'activity', id: 'delegated-read', state: 'completed' });
      began.resolve();
      await finish.promise;
      await reply('response-first', input.promptId, 'Delegated outcome', handoff);
      const { value: followUp } = await input.messages[Symbol.asyncIterator]().next();
      if (!followUp) throw input.signal.reason ?? new Error('No live follow-up received');
      await input.onEvent({ type: 'chat-input', id: followUp.id });
      await input.onEvent({ type: 'activity', id: 'private-grep', tool: 'Grep', state: 'running' });
      await input.onEvent({ type: 'activity', id: 'private-grep', state: 'completed' });
      output = 'Separate live reply';
      await reply('response-live', followUp.id, output, { conclusion: 'Private live handoff' });
    } else {
      await reply('response-later', input.promptId, output, { conclusion: 'Private later handoff' });
    }
    return { sessionId: sdkSession, text: output };
  });
  try {
    const { request, service, workspace } = fixture;
    const worker = await service.saveWorker(undefined, { name: 'Workspace writer', role: '开发', access: 'workspace-write' });
    for (const id of ['session-unused', 'session-other']) {
      await responseJson(await request(`/conversations/${id}/members/${worker.id}`, 'PUT', {}));
    }
    await responseJson(await request(`/conversations/session-unused/${worker.id}`, 'PUT', { access: 'read-only' }));
    const delegated = await service.dispatch({ workerName: worker.name, workerId: worker.id, workspace,
      prompt: 'Run the delegated task', conversationId: 'session-main', submissionId: 'request-1', turn: 1,
      modelSelection: selectedModel, delegation: { access: 'workspace-write', role: worker.role } });
    await began.promise;
    const liveFollowUp = { id: randomUUID(), text: 'Queue an unrelated side question' };
    const prompt = { id: randomUUID(), text: 'Ask a separate question in Worker chat' };
    const origin = `${sessionPath('session-main', worker.id)}/${delegated.id}`;
    const second = `${sessionPath('session-unused', worker.id)}/${delegated.id}`;
    const other = `${sessionPath('session-other', worker.id)}/${delegated.id}`;
    await responseJson(await request(`${other}/messages`, 'POST', prompt), 404);
    await responseJson(await request(second), 404);
    await responseJson(await request(`${second}/messages`, 'POST', prompt), 404);
    const originSettings = `/conversations/session-main/${worker.id}`;
    await responseJson(await request(originSettings, 'PUT', { access: 'read-only' }));
    assert.equal((await responseJson(await request(origin))).session.canSend, false);
    await responseJson(await request(`${origin}/messages`, 'POST', prompt), 403);
    await responseJson(await request(originSettings, 'PUT', {}));
    await responseJson(await request(`${origin}/messages`, 'POST', liveFollowUp));
    finish.resolve();
    const initialChat = await workerStatus(request, origin, 'completed');
    assert.ok(initialChat.entries.some(row => row.text === 'Separate live reply'));
    assert.equal(initialChat.entries.find(row => row.id === `user:${liveFollowUp.id}`)?.state, 'accepted');
    assert.equal(runs.length, 1);
    const report = service.pendingReports().find(item => item.taskId === delegated.id && item.status === 'completed');
    assert.equal(report.result, 'Delegated outcome');
    assert.deepEqual(report.handoff, handoff);
    await service.acknowledgeReport(report.id, 'Original Router summary');
    const reports = service.pendingReports();

    await responseJson(await request(originSettings, 'PUT', { access: 'read-only' }));
    await responseJson(await request(`${origin}/messages`, 'POST', prompt));
    const continued = await workerStatus(request, origin, 'completed');
    assert.ok(continued.entries.some(row => row.text === 'Worker side reply'));
    assert.deepEqual(runs, [
      { access: 'workspace-write', sessionId: undefined, prompt: delegated.prompt },
      { access: 'read-only', sessionId: sdkSession, prompt: prompt.text },
    ]);
    const router = await responseJson(await request(`/tasks/${delegated.id}`));
    assert.equal(router.task.status, 'completed');
    assert.equal(router.task.result, 'Delegated outcome');
    assert.equal(router.task.summary, 'Original Router summary');
    assert.deepEqual(router.task.handoff, handoff);
    await fixture.restart();
    assert.deepEqual(fixture.service.getTask(delegated.id).handoff, handoff);
    assert.deepEqual(fixture.service.listTasks('session-main', workspace)[0].activity.map(({ id }) => id), ['delegated-read']);
    assert.deepEqual(fixture.service.pendingReports(), reports);
  } finally {
    finish.resolve();
  }
});

test('composer overrides apply to direct text and voice without changing the delegated report', { timeout: 10_000 }, async t => {
  const runs = [];
  const { request, service, workspace } = await workerFixture(t, async input => {
    const sdkId = input.sessionId ?? randomUUID();
    const output = `Reply to ${input.prompt}`;
    runs.push({ model: input.model, access: input.access, sdkId, resumed: Boolean(input.sessionId) });
    await input.onEvent({ type: 'started', sessionId: sdkId });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.onEvent({ type: 'chat-text', id: input.promptId, text: output, partial: false });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output });
    return { sessionId: sdkId, text: output };
  });
  const alternate = { provider: 'fixture', model: 'worker-alternate' };
  const conversationId = 'session-main';
  const writer = await service.saveWorker(undefined, { name: 'Workspace writer', role: '开发', access: 'workspace-write' });
  const settings = `/conversations/${conversationId}/${writer.id}`;
  await responseJson(await request(settings, 'PATCH', { model: alternate }), 404);
  await service.addSessionMember(conversationId, 'default-product', workspace);
  await responseJson(await request(`/conversations/${conversationId}/default-product`, 'PATCH', { access: 'workspace-write' }), 403);
  const delegated = await service.dispatch({ workerName: writer.name, workerId: writer.id, workspace,
    prompt: 'Original assignment', conversationId, submissionId: 'original', turn: 1,
    modelSelection: selectedModel, delegation: { access: 'read-only' } });
  const worker = sessionPath(conversationId, writer.id);
  const detail = `${worker}/${delegated.id}`;
  await workerStatus(request, detail, 'completed');
  const originalReport = (await responseJson(await request(`/tasks/${delegated.id}`))).task;
  assert.equal(originalReport.result, 'Reply to Original assignment');

  await responseJson(await request(settings, 'PATCH', { model: alternate }));
  const limited = await responseJson(await request(settings, 'PATCH', { access: 'read-only' }));
  assert.deepEqual(limited.override, { model: alternate, access: 'read-only' });
  const message = { id: randomUUID(), text: 'Direct text' };
  await responseJson(await request(`${detail}/messages`, 'POST', message));
  await workerStatus(request, detail, 'completed');

  const inherited = await responseJson(await request(settings, 'PATCH', { access: 'inherit' }));
  assert.deepEqual(inherited.override, { model: alternate });
  const voice = { id: randomUUID(), text: 'Direct voice' };
  const reply = await service.sendWorkerVoice({ conversationId, workerId: writer.id, cwd: workspace,
    ...voice, resolveModel: () => selectedModel });
  assert.equal(reply.text, 'Reply to Direct voice');
  const continued = await workerStatus(request, detail, 'completed');
  assert.equal(continued.session.id, delegated.id);
  assert.deepEqual(continued.entries.filter(row => row.type === 'user').map(row => row.text),
    ['Original assignment', message.text, voice.text]);
  assert.deepEqual(runs.map(({ model, access, resumed }) => ({ model, access, resumed })), [
    { model: selectedModel.model, access: 'read-only', resumed: false },
    { model: alternate.model, access: 'read-only', resumed: false },
    { model: alternate.model, access: 'workspace-write', resumed: true },
  ]);
  assert.notEqual(runs[0].sdkId, runs[1].sdkId);
  assert.deepEqual((await responseJson(await request(`/tasks/${delegated.id}`))).task, originalReport);
  const restored = await responseJson(await request(settings, 'PATCH', { model: 'inherit' }));
  assert.deepEqual(restored.override, {});
});

test('one Worker conversation resumes queued assignments and right-panel messages in their Router scope', { timeout: 10_000 }, async t => {
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    const sessionId = input.sessionId ?? randomUUID();
    calls.push({ text: input.prompt, resume: input.sessionId, sessionId });
    await input.onEvent({ type: 'started', sessionId });
    if (input.prompt === 'First assignment') {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    const output = `Finished ${input.prompt}`;
    const rows = fixture.history.get(sessionId) ?? [];
    rows.push({ id: `assistant:${input.promptId}`, type: 'assistant', text: output, at: new Date().toISOString() });
    fixture.history.set(sessionId, rows);
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output });
    return { sessionId, text: output };
  });
  try {
    const { request, service, workspace } = fixture;
    const assigned = (conversationId, prompt, submissionId, turn) => service.dispatch({
      workerName: '开发专家', conversationId, workspace, prompt, submissionId, turn, modelSelection: selectedModel,
    });
    const initial = await assigned('session-main', 'First assignment', 'first', 1);
    await firstStarted.promise;
    const follow = await assigned('session-main', 'Second assignment', 'second', 2);
    const other = await assigned('session-unused', 'Independent assignment', 'third', 1);
    const origin = `${sessionPath()}/${initial.id}`;
    const secondAlias = `${sessionPath()}/${follow.id}`;
    const otherPath = sessionPath('session-unused');
    const { session: queued } = await responseJson(await request(secondAlias));
    assert.equal(queued.id, initial.id);
    assert.equal(queued.taskId, initial.id);
    await responseJson(await request(`${otherPath}/${initial.id}`), 404);
    await responseJson(await request(`${sessionPath()}/${other.id}`), 404);
    releaseFirst.resolve();
    await workerStatus(request, `${otherPath}/${other.id}`, 'completed');
    const detail = await workerStatus(request, secondAlias, 'completed');
    assert.deepEqual(calls.map(call => call.resume), [undefined, calls[0].sessionId, undefined]);
    assert.notEqual(calls[0].sessionId, calls[2].sessionId);
    assert.equal(detail.session.id, initial.id);
    assert.equal(detail.session.sessionId, calls[0].sessionId);
    assert.deepEqual(detail.entries.filter(row => row.taskId).map(row => row.taskId), [initial.id, follow.id]);
    assert.deepEqual(detail.entries.filter(row => row.type === 'assistant').map(row => row.text),
      ['Finished First assignment', 'Finished Second assignment']);
    assert.deepEqual((await responseJson(await request(sessionPath()))).sessions.map(session => session.id), [initial.id]);
    const reports = () => fixture.service.pendingReports().filter(report => report.status === 'completed');
    assert.deepEqual(reports().map(report => [report.taskId, report.conversationId]),
      [[initial.id, 'session-main'], [follow.id, 'session-main'], [other.id, 'session-unused']]);

    await fixture.restart();
    const privateText = { id: randomUUID(), text: 'Quiet follow-up' };
    const { session } = await responseJson(await request(sessionPath(), 'POST', privateText), 201);
    assert.equal(session.id, initial.id);
    await workerStatus(request, origin, 'completed');
    assert.equal(calls.at(-1).resume, calls[0].sessionId);
    assert.deepEqual(reports().map(report => report.taskId), [initial.id, follow.id, other.id]);
    const sibling = await responseJson(await request(`${otherPath}/${other.id}`));
    assert.ok(sibling.entries.every(row => !row.text?.includes('Quiet follow-up')));
  } finally {
    releaseFirst.resolve();
  }
});

test('a rejected full native context rolls over once within the same visible Worker conversation', { timeout: 10_000 }, async t => {
  const oldNative = randomUUID();
  const freshNative = randomUUID();
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    calls.push({ resume: input.sessionId, prompt: input.prompt });
    if (calls.length === 2) throw new ClaudeContextWindowError(true);
    const sessionId = calls.length === 1 ? oldNative : freshNative;
    const output = calls.length === 1 ? 'Prior implementation result' : 'Continued after the context limit';
    await input.onEvent({ type: 'started', sessionId });
    if (calls.length === 4) {
      await input.onEvent({ type: 'activity', id: 'tool-after-resume', tool: 'Read', state: 'running' });
      throw new ClaudeContextWindowError(true);
    }
    fixture.history.set(sessionId, [{ id: 'assistant:text', type: 'assistant', text: output, at: new Date().toISOString() }]);
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output });
    return { sessionId, text: output };
  });
  const { request, service, workspace } = fixture;
  const scope = { workerName: '开发专家', conversationId: 'session-main', workspace, modelSelection: selectedModel };
  const initial = await service.dispatch({ ...scope, prompt: 'Implement the plan', submissionId: 'first' });
  await workerStatus(request, `${sessionPath()}/${initial.id}`, 'completed');
  const follow = await service.dispatch({ ...scope, prompt: 'Verify the plan', submissionId: 'second' });
  const extended = await workerStatus(request, `${sessionPath()}/${follow.id}`, 'completed');
  assert.deepEqual(calls.map(call => call.resume), [undefined, oldNative, undefined]);
  assert.match(calls[2].prompt, /Prior implementation result.*Verify the plan/su);
  assert.equal(extended.session.id, initial.id);
  assert.equal(extended.session.sessionId, freshNative);
  assert.deepEqual(extended.entries.filter(row => row.type === 'assistant').map(row => row.text),
    ['Prior implementation result', 'Continued after the context limit']);
  assert.deepEqual(service.pendingReports().map(report => report.taskId), [initial.id, follow.id]);

  const withEffects = await service.dispatch({ ...scope, prompt: 'Read before the second context limit', submissionId: 'third' });
  await workerStatus(request, `${sessionPath()}/${withEffects.id}`, 'failed');
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).resume, freshNative);
});

test('legacy native sessions in one Router conversation stay readable and resume the newest segment', { timeout: 10_000 }, async t => {
  const calls = [];
  const fixture = await workerFixture(t, async input => {
    const sessionId = input.sessionId ?? randomUUID();
    calls.push({ sessionId, resume: input.sessionId });
    const output = `Finished ${input.prompt}`;
    await input.onEvent({ type: 'started', sessionId });
    const rows = fixture.history.get(sessionId) ?? [];
    rows.push({ id: `assistant:${input.promptId}`, type: 'assistant', text: output, at: new Date().toISOString() });
    fixture.history.set(sessionId, rows);
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output });
    return { sessionId, text: output };
  });
  const { request, workspace } = fixture;
  const assign = (conversationId, prompt, submissionId) => fixture.service.dispatch({
    workerName: '开发专家', conversationId, workspace, prompt, submissionId, modelSelection: selectedModel,
  });
  const older = await assign('session-main', 'First old work', 'old-1');
  await workerStatus(request, `${sessionPath()}/${older.id}`, 'completed');
  const newer = await assign('session-unused', 'Second old work', 'old-2');
  await workerStatus(request, `${sessionPath('session-unused')}/${newer.id}`, 'completed');
  assert.notEqual(calls[0].sessionId, calls[1].sessionId);
  await fixture.restart(state => {
    for (const task of state.tasks) {
      task.conversationId = 'session-main';
      delete task.workerSessionId;
      delete task.sessionStartedAt;
    }
    for (const report of state.reports) report.conversationId = 'session-main';
  });
  const oldLink = `${sessionPath()}/${newer.id}`;
  const reopened = await responseJson(await request(oldLink));
  assert.equal(reopened.session.id, older.id);
  assert.deepEqual(reopened.entries.filter(row => row.taskId).map(row => row.taskId), [older.id, newer.id]);
  assert.deepEqual(reopened.entries.filter(row => row.type === 'assistant').map(row => row.text),
    ['Finished First old work', 'Finished Second old work']);
  const next = await assign('session-main', 'Continue current work', 'new');
  await workerStatus(request, `${sessionPath()}/${next.id}`, 'completed');
  assert.equal(calls.at(-1).resume, calls[1].sessionId);
  assert.equal((await responseJson(await request(oldLink))).session.id, older.id);
  assert.equal((await responseJson(await request(`/tasks/${newer.id}`))).task.result, 'Finished Second old work');
});

test('worker voice settles only the correlated Claude reply and does not create Router work', { timeout: 10_000 }, async t => {
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const seen = [];
  const fixture = await workerFixture(t, async input => {
    const sdkId = input.sessionId ?? randomUUID();
    seen.push({ id: input.promptId, text: input.prompt, replyGuidance: input.replyGuidance });
    await input.onEvent({ type: 'started', sessionId: sdkId });
    const messages = input.messages[Symbol.asyncIterator]();
    waiting.resolve();
    const second = (await messages.next()).value;
    if (!second) throw new Error('Expected the second utterance');
    assert.equal(second.replyGuidance, 'Voice style for second input');
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: 'First reply' });
    await release.promise;
    await input.onEvent({ type: 'chat-turn', inputIds: [second.id], status: 'completed', output: 'Second reply' });
    return { sessionId: sdkId, text: 'Second reply' };
  });
  try {
    const { service, workspace } = fixture;
    const scope = { conversationId: 'session-main', workerId, cwd: workspace, resolveModel: () => selectedModel };
    await service.addSessionMember(scope.conversationId, workerId, workspace);
    const first = { id: randomUUID(), text: 'First spoken question', replyGuidance: 'Voice style for first input' };
    const second = { id: randomUUID(), text: 'Second spoken question', replyGuidance: 'Voice style for second input' };
    const firstReply = service.sendWorkerVoice({ ...scope, ...first });
    await waiting.promise;
    const secondReply = service.sendWorkerVoice({ ...scope, ...second });
    let secondSettled = false;
    void secondReply.then(() => { secondSettled = true; });
    assert.equal((await firstReply).text, 'First reply');
    assert.equal(secondSettled, false);
    release.resolve();
    assert.equal((await secondReply).text, 'Second reply');
    assert.deepEqual(seen, [first]);
    const completed = await workerStatus(fixture.request, `${sessionPath()}/${first.id}`, 'completed');
    assert.deepEqual(completed.entries.filter(entry => entry.type === 'user').map(entry => entry.text), [first.text, second.text]);
    assert.deepEqual(service.listTasks('session-main'), []);
    assert.deepEqual(service.pendingReports(), []);
    assert.equal((await service.sendWorkerVoice({ ...scope, ...second })).status, 'failed');
  } finally {
    release.resolve();
  }
});

test('full access requires a worker grant and an explicit conversation setting, and revocation stops the active run', { timeout: 10_000 }, async t => {
  const activeFull = Promise.withResolvers();
  const accesses = [];
  const fixture = await workerFixture(t, async input => {
    const sessionId = input.sessionId ?? randomUUID();
    accesses.push(input.access);
    await input.onEvent({ type: 'started', sessionId });
    if (input.prompt === 'Wait for revocation') {
      const stop = Promise.withResolvers();
      input.signal.addEventListener('abort', () => stop.resolve(), { once: true });
      activeFull.resolve();
      await stop.promise;
      input.signal.throwIfAborted();
    }
    return { sessionId, text: 'Done' };
  });
  const { request, workspace } = fixture;
  const configuration = { name: 'Terminal worker', role: '开发', access: 'workspace-write' };
  const worker = await fixture.service.saveWorker(undefined, configuration);
  const conversationId = 'session-main';
  const target = `/conversations/${conversationId}/${worker.id}`;
  const workerPath = sessionPath(conversationId, worker.id);
  const dispatch = (access, submissionId) => fixture.service.dispatch({
    workerName: worker.name, workerId: worker.id, workspace, conversationId, submissionId,
    prompt: 'Run the assignment', modelSelection: selectedModel, delegation: { access, role: worker.role },
  });
  await fixture.service.addSessionMember(conversationId, worker.id, workspace);
  await responseJson(await request(target, 'PATCH', { access: 'full-access' }), 403);
  await fixture.service.saveWorker(worker.id, { ...configuration, access: 'full-access' });
  await assert.rejects(dispatch('full-access', 'ungranted'), { status: 403 });
  assert.equal(fixture.service.sessionMembers(conversationId, workspace)[0].access, 'workspace-write');

  await responseJson(await request(target, 'PATCH', { access: 'full-access' }));
  const delegated = await dispatch('full-access', 'granted');
  const detail = `${workerPath}/${delegated.id}`;
  await workerStatus(request, detail, 'completed');
  await responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text: 'Wait for revocation' }));
  await activeFull.promise;
  await fixture.service.saveWorker(worker.id, configuration);
  await workerStatus(request, detail, 'cancelled');
  await fixture.service.saveWorker(worker.id, { ...configuration, access: 'full-access' });
  assert.equal(fixture.service.sessionMembers(conversationId, workspace)[0].access, 'workspace-write');
  await responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text: 'Continue in the workspace' }));
  await workerStatus(request, detail, 'completed');
  assert.deepEqual(accesses, ['full-access', 'full-access', 'workspace-write']);
});

test('Worker context keeps the latest sample for the active SDK session and survives restart', { timeout: 10_000 }, async t => {
  const samples = [
    { usedTokens: 80_000, contextWindow: 100_000 },
    { usedTokens: 12_000, contextWindow: 100_000 },
    null,
    { usedTokens: 3_000, contextWindow: 100_000 },
    undefined,
  ];
  const sdkIds = [];
  const fixture = await workerFixture(t, async input => {
    const sdkId = input.sessionId ?? randomUUID();
    sdkIds.push(sdkId);
    await input.onEvent({ type: 'started', sessionId: sdkId });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    await input.onEvent({ type: 'usage', usage: { input_tokens: 7, output_tokens: 3 }, complete: true, contextUsage: samples[sdkIds.length - 1] });
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: 'Reply' });
    return { sessionId: sdkId, text: 'Reply' };
  });
  const { request, workspace } = fixture;
  await fixture.service.addSessionMember('session-main', workerId, workspace);
  const worker = sessionPath();
  const first = await responseJson(await request(worker, 'POST', { id: randomUUID(), text: 'First turn' }), 201);
  const detail = `${worker}/${first.session.id}`;
  assert.deepEqual((await workerStatus(request, detail, 'completed')).contextUsage, samples[0]);
  await responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text: 'Second turn' }));
  const resumed = await workerStatus(request, detail, 'completed');
  assert.deepEqual(resumed.contextUsage, samples[1]);
  assert.equal(resumed.usage.inputTokens, 14);
  assert.equal(sdkIds[1], sdkIds[0]);

  await fixture.restart();
  assert.deepEqual((await workerStatus(request, detail, 'completed')).contextUsage, samples[1]);
  await responseJson(await request(worker, 'POST', { id: randomUUID(), text: '/compact' }), 201);
  assert.equal((await workerStatus(request, detail, 'completed')).contextUsage, undefined);
  assert.equal(sdkIds[2], sdkIds[1]);

  await fixture.restart();
  assert.equal((await workerStatus(request, detail, 'completed')).contextUsage, undefined);
  await responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text: 'Reply after compaction' }));
  assert.deepEqual((await workerStatus(request, detail, 'completed')).contextUsage, samples[3]);
  await responseJson(await request(`/conversations/session-main/${workerId}`, 'PATCH', {
    model: { provider: 'fixture', model: 'alternate-model' },
  }));
  await responseJson(await request(`${detail}/messages`, 'POST', { id: randomUUID(), text: 'Third turn' }));
  assert.equal((await workerStatus(request, detail, 'completed')).contextUsage, undefined);
  assert.notEqual(sdkIds[4], sdkIds[3]);
});

test('auto compaction updates context before the reply and never overrides a later model sample', { timeout: 10_000 }, async t => {
  const scope = { workerId: projectWorkerId, conversationId: 'session-main' };
  const initial = { usedTokens: 311_888, contextWindow: 1_000_000,
    breakdown: { systemTokens: 1000, toolsTokens: 2000, messageTokens: 308_888 } };
  const measured = { usedTokens: 2130, contextWindow: 272_000 };
  const boundary = { type: 'auto-compact', id: randomUUID(), usedTokens: 1687 };
  const read = async () => (await fixture.service.readWorkerSession({ ...scope, cwd: fixture.workspace })).contextUsage;
  const seen = [];
  let capacity = initial.contextWindow;
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (input.sessionId) {
      await input.onEvent({ type: 'execution', stage: 'compacting' });
      seen.push(await read());
      await input.onEvent({ type: 'execution', stage: null });
      await input.onEvent(boundary);
      seen.push(await read());
    }
    await input.onEvent({ type: 'usage', complete: true, contextUsage: input.sessionId ? measured : initial });
    if (input.sessionId) {
      await input.onEvent(boundary);
      seen.push(await read());
    }
    await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: 'Reply' });
    return { sessionId: sdkSession, text: 'Reply' };
  }, {
    workerOnly: true,
    models: { select: async () => selectedModel, contextWindow: async () => capacity,
      resolve: async () => ({ ...selectedModel, contextWindow: capacity }) },
  });
  const send = text => fixture.service.runProjectWorker({ ...scope, cwd: fixture.workspace, text, id: randomUUID(), resolveModel: () => selectedModel });
  assert.equal((await send('First')).status, 'completed');
  capacity = measured.contextWindow;
  assert.equal((await send('Resume')).status, 'completed');
  assert.deepEqual(seen, [{ ...initial, contextWindow: capacity }, { usedTokens: boundary.usedTokens, contextWindow: capacity }, measured]);
  await fixture.restart();
  assert.deepEqual(await read(), measured);
});

test('Worker recovers context from an older completed compact boundary', { timeout: 10_000 }, async t => {
  let boundary;
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    await input.onEvent({ type: 'chat-input', id: input.promptId });
    if (input.manualCompact) boundary = { at: new Date().toISOString(), usedTokens: 2_294 };
    else await input.onEvent({ type: 'usage', complete: true, contextUsage: { usedTokens: 4_308, contextWindow: 1_048_576 } });
    return { sessionId: sdkSession, text: 'Reply' };
  }, {
    async readTranscript({ onManualCompact }) {
      if (onManualCompact && boundary) {
        onManualCompact(boundary);
        onManualCompact({ at: '2020-01-01T00:00:00.000Z', usedTokens: 1 });
      }
      return [];
    },
  });
  const { request, workspace } = fixture;
  await fixture.service.addSessionMember('session-main', workerId, workspace);
  const worker = sessionPath();
  const first = await responseJson(await request(worker, 'POST', { id: randomUUID(), text: 'First turn' }), 201);
  const detail = `${worker}/${first.session.id}`;
  const before = await workerStatus(request, detail, 'completed');
  assert.equal(before.contextUsage.usedTokens, 4_308);
  await responseJson(await request(worker, 'POST', { id: randomUUID(), text: '/compact' }), 201);
  await workerStatus(request, detail, 'completed');
  await fixture.restart();
  const after = await workerStatus(request, detail, 'completed');
  assert.deepEqual(after.contextUsage, { usedTokens: 2_294, contextWindow: 1_048_576 });
  assert.deepEqual(after.entries.filter(entry => entry.name === 'compact').map(entry => entry.status), ['completed']);
  assert.equal(after.entries.some(entry => entry.text === '/compact'), false);
});

test('Worker usage ties only matching upstream requests to each Claude result and survives restart', { timeout: 10_000 }, async t => {
  const [first, second] = [randomUUID(), randomUUID()];
  const at = new Date().toISOString();
  const counts = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, complete: true });
  let gateway;
  const received = Promise.withResolvers();
  const fixture = await workerFixture(t, async input => {
    await input.onEvent({ type: 'started', sessionId: sdkSession });
    const request = (assistantId, usage, outputDurationMs) => {
      gateway.onRequest({ requestId: randomUUID(), assistantId, startedAt: at,
        firstOutputAt: new Date(Date.parse(at) + 100).toISOString(),
        finishedAt: new Date(Date.parse(at) + 100 + outputDurationMs).toISOString(), usage, outputDurationMs });
      gateway.onUsage(usage);
    };
    request('first-tool', counts(8, 4), 100);
    request('hidden', counts(9, 3), 500);
    request('first-answer', counts(20, 6), 200);
    await input.onEvent({ type: 'chat-text', id: 'first-answer', text: 'First answer', partial: false });
    received.resolve();
    const next = (await input.messages[Symbol.asyncIterator]().next()).value;
    request('second-answer', counts(15, 5), 100);
    await input.onEvent({ type: 'chat-turn', inputIds: [first], status: 'completed',
      assistantId: 'first-answer', assistantIds: ['first-tool', 'first-answer'], output: 'First answer' });
    await input.onEvent({ type: 'chat-text', id: 'second-answer', text: 'Second answer', partial: false });
    await input.onEvent({ type: 'chat-turn', inputIds: [next.id], status: 'completed',
      assistantId: 'second-answer', assistantIds: ['second-answer'], output: 'Second answer' });
    return { sessionId: sdkSession, text: 'Second answer' };
  }, {
    models: { resolve: async () => ({ ...selectedModel, protocol: 'openai-completions', baseUrl: 'http://localhost' }),
      select: async selection => selection, list: async () => [selectedModel] },
    startGateway: async options => {
      gateway = options;
      return { close: async () => {} };
    },
  });
  const { request } = fixture;
  await responseJson(await request(`/conversations/session-main/members/${workerId}`, 'PUT', {}));
  const path = sessionPath();
  const detail = `${path}/${first}`;
  await responseJson(await request(path, 'POST', { id: first, text: 'Check the file' }), 201);
  await received.promise;
  await responseJson(await request(`${detail}/messages`, 'POST', { id: second, text: 'Continue the check' }));
  const snapshot = await workerStatus(request, detail, 'completed');
  assert.deepEqual(snapshot.turnMetrics.map(turn => [turn.inputIds, turn.assistantId, turn.usage, turn.requests.length]), [
    [[first], `assistant:first-answer:${sdkSession}`, counts(28, 10), 2],
    [[second], `assistant:second-answer:${sdkSession}`, counts(15, 5), 1],
  ]);
  assert.deepEqual(snapshot.usage, { ...counts(52, 18), requests: 4 });
  assert.deepEqual(snapshot.performance, { llmMs: 700, toolMs: 0, ttftMs: 300, ttftSteps: 3, decodeMs: 400, decodeTokens: 15 });
  await fixture.restart();
  const restored = await responseJson(await request(detail));
  assert.deepEqual(restored.turnMetrics, snapshot.turnMetrics);
  assert.deepEqual(restored.performance, snapshot.performance);
});

test('Marina voice cancellation before Worker commit rejects the message, after commit the same run completes', async t => {
  const prompts = [];
  const first = new AbortController();
  const second = new AbortController();
  let cancelBeforeWrite = true;
  const fixture = await workerFixture(t, async input => {
    prompts.push(input.prompt);
    return { text: '已处理', sessionId: randomUUID() };
  }, { workerOnly: true, beforeSave: async () => {
    if (cancelBeforeWrite) first.abort();
  } });
  const { service, workspace: cwd } = fixture;
  const conversationId = 'session-main';
  const submit = (id, signal) => service.delegateProjectMessage({
    id, conversationId, cwd, workspaceId: 'work', text: '只改首页，别动下载页', model: selectedModel, signal,
    checkAdmission: () => signal.throwIfAborted(),
  });
  const id = randomUUID();
  await assert.rejects(submit(id, first.signal), { name: 'AbortError' });
  assert.equal(service.projectRun(cwd, conversationId, id), undefined);
  cancelBeforeWrite = false;
  const receipt = await submit(id, second.signal);
  second.abort();
  assert.equal(receipt.duplicate, false);
  assert.equal(receipt.runId, id);
  for (let i = 0; i < 100 && service.projectRun(cwd, conversationId, id)?.status !== 'completed'; i++) await delay(10);
  assert.equal(service.projectRun(cwd, conversationId, id)?.status, 'completed');
  assert.deepEqual(prompts, ['只改首页，别动下载页']);
});

test('Marina delegates once and commits project access only with an admitted message', async t => {
  const prompts = [];
  const fixture = await workerFixture(t, async input => {
    prompts.push(input.prompt);
    return { text: '已处理', sessionId: randomUUID() };
  }, { workerOnly: true });
  const { service, workspace: cwd } = fixture;
  const access = async () => (await service.snapshot('session-main', cwd)).projectWorker.access;
  const input = { id: randomUUID(), workspaceId: 'work', conversationId: 'session-main', cwd, access: 'full-access', text: '  核对首页  ' };
  await assert.rejects(service.delegateProjectMessage(input), /模型/u);
  assert.equal(await access(), 'workspace-write');
  const submit = () => service.delegateProjectMessage({ ...input, model: selectedModel });
  const replies = await Promise.all([submit(), submit()]);
  assert.deepEqual(replies.map(item => item.duplicate), [false, true]);
  assert.equal(await access(), 'full-access');
  assert.equal((await service.snapshot('session-unused', cwd)).projectWorker.access, 'workspace-write');
  assert.equal(await newProjectChat(fixture, 'work'), 'workspace-write');
  for (let i = 0; i < 100 && !prompts.length; i++) await delay(10);
  assert.deepEqual(prompts, [input.text]);
  await assert.rejects(service.delegateProjectMessage({ ...input, id: randomUUID(), model: selectedModel, workspaceId: 'other' }), /项目范围/u);
});

test('remote answers match the pending question and turn and expire after the first answer', async t => {
  const fixture = await workerFixture(t, async input => {
    const reply = await input.requestUserQuestions({ toolUseId: 'layout', questions: [{ header: '布局', question: '选择布局',
      options: [{ label: '单栏', description: 'A' }, { label: '双栏', description: 'B' }] }] });
    return { text: reply?.[0]?.selected[0], sessionId: randomUUID() };
  }, { workerOnly: true });
  const { service, workspace: cwd } = fixture;
  const conversationId = 'session-main';
  const id = randomUUID();
  const result = service.runProjectWorker({ cwd, conversationId, id, text: '设计布局', resolveModel: () => selectedModel });
  let question;
  for (let index = 0; index < 100 && !question; index++) {
    question = service.projectRun(cwd, conversationId, id)?.questions[0];
    if (!question) await delay(10);
  }
  assert.ok(question);
  const answer = expectedRunId => service.answerUserQuestions({ cwd, conversationId, id: question.id, expectedRunId,
    answers: [{ selected: ['双栏'] }] });
  await assert.rejects(answer(randomUUID()));
  await answer(id);
  await assert.rejects(answer(id));
  assert.equal((await result).text, '双栏');
});
