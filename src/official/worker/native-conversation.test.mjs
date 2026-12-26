import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Script, runInNewContext } from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { SessionDataService } from '@deepseek-ai/dsh-session-data';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { Session } from '@deepseek-ai/dsh-session-store';
import { createTestSession, testDataService } from '../test/session-fixture.mjs';
import { SESSION_LOG_FILENAME } from '@deepseek-ai/dsh-session-log-export';
import { strFromU8, unzipSync } from 'fflate';
import { workerContextEvent, workerContextProjection } from './context-usage.mjs';
import { handleWorkerRequest } from './api.mjs';
import { WorkerError } from './errors.mjs';
import { createNativeWorkerConversations, projectResumeProjection } from './native-conversation.mjs';
import { workerComposerAdapter } from './native-composer.mjs';
import { workerTrajectoryTimingProjection } from './native-trajectory.mjs';
import { workerPerformanceProjection } from './performance.mjs';
import { projectChatEvent } from '../project-chat.mjs';
import { projectRouterReply } from '../project-router.mjs';

const scope = { conversationId: 'session-router', workerId: 'worker-test', cwd: resolve('test-workspace') };
const model = { provider: 'fixture', model: 'worker-test' };

test('worker composer adapts both modules in the pinned DSH combined bundle', async () => {
  const require = createRequire(import.meta.url);
  const modules = ['@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-api-session-controller'];
  const source = (await Promise.all(modules.map(name => readFile(require.resolve(`${name}/client`), 'utf8')))).join('\n');
  const adapt = workerComposerAdapter(`/plugins/??${modules.map(name => `${name}/client.js`).join(',')}`);
  const adjacent = 'window.__ModuleLoader__.load({id:`unrelated`,factory(){const composerSeat=1;return module.exports}})';
  const patched = adapt(source + adjacent);
  assert.ok(patched.endsWith(source.slice(source.lastIndexOf('return module.exports}')) + adjacent));
  assert.ok(patched.includes('const workerComposer = typeof sessionId===`string`&&(sessionId.startsWith("workpai-worker-")||sessionId.startsWith("workpai-claude-"))'));
  assert.ok(patched.includes('const imagesOnly = continuable && !workerComposer;'));
  assert.ok(patched.includes('accept:imagesOnly?IMAGE_MEDIA_TYPES.join'));
  assert.ok(patched.includes('inert:archivedChat,"aria-disabled":archivedChat||undefined'));
  assert.ok(patched.includes("resumeFrom: this.projections.faceOf('workPaiProjectResume').getSnapshot()"));
  assert.ok(patched.includes('const steeringAvailable=subagent===null||subagent.address.mode===`continuable`;'));
  assert.ok(!patched.includes('disableSteer'));
  assert.match(patched, /onWorkspaceKeyDown,hint,showPlaceholder:!workerComposer/u);
  assert.match(patched, /"data-composer-empty":empty&&!claimActive/u);
  assert.match(patched, /worker \? 'workPaiWorkerContext' : 'contextPressure'/u);
  assert.ok(patched.includes('const marinaComposer = typeof sessionId===`string`&&sessionId.startsWith("session-workpai-global-router")'));
  assert.ok(patched.includes('sessionId!==void 0&&!marinaComposer?renderSlot'));
  assert.ok(patched.includes('activity||marinaComposer?null:(0,react_jsx_runtime.jsx)(ContextMeter,{useProjection,t,Portal,worker:workerComposer})'));
  assert.doesNotThrow(() => new Script(patched));
  assert.throws(() => adapt('unrecognized DSH bundle'), /Expected one DSH client module/u);
  assert.throws(() => adapt(source + source), /Expected one DSH client module/u);
  assert.throws(() => adapt(source.replace('const composerSeat=', 'const moved=') + adjacent), /matched 0/u);
  assert.throws(() => adapt(source.replace('const composerSeat=', 'const composerSeat=1;const composerSeat=')), /matched 2/u);
});

test('the project add menu reuses native sources and hides add-only resources from slash search', async () => {
  const require = createRequire(import.meta.url);
  const bundles = ['dsh-client-ui-conversation', 'dsh-client-ui-input-trigger', 'dsh-client-ui-skill']
    .map(name => `@deepseek-ai/${name}/client`);
  const source = (await Promise.all(bundles.map(name => readFile(require.resolve(name), 'utf8')))).join('\n');
  const patched = workerComposerAdapter(`/plugins/??${bundles.map(name => name + '.js').join(',')}`)(source);
  assert.doesNotThrow(() => new Script(patched));
  const expression = patched.match(/(toggleSource\(source,hit,additionalSources=\[\]\)\{[^]*?)(?=pick\(source,index,action=)/u)?.[1];
  assert.ok(expression);
  const filtered = patched.match(/const roster=this\.deps\.roster\.sources\(hit\.trigger\)\.filter\(source=>!source\.composerOnly\);/u)?.[0];
  assert.ok(filtered);
  const sources = [{ name: 'command' }, { name: 'skill' }, { name: 'workpai-connector', composerOnly: true },
    { name: 'workpai-knowledge', composerOnly: true }, { name: 'unrelated' }];
  const controller = runInNewContext(`({${expression}, typed(hit) { ${filtered} return roster; }})`, {
    seedGroups: (_state, entries) => entries,
  });
  const hit = { trigger: '/' };
  const opened = [];
  Object.assign(controller, {
    menu: { getSnapshot: () => ({ open: false }), set() {} },
    launcher: { getSnapshot: () => null, set() {} },
    deps: { roster: { sources: () => sources } },
    stopFetch() {}, reduce() {}, refreshHeaders() {}, fetchCandidates: (_hit, rows) => opened.push(...rows),
  });
  controller.toggleSource('command', hit, ['skill', 'workpai-connector', 'workpai-knowledge']);
  assert.deepEqual(opened, sources.slice(0, 4));
  assert.deepEqual(controller.typed(hit), [sources[0], sources[1], sources[4]]);
  const first = patched.match(/function firstHighlight\(groups\).*?(?=function validHighlight)/u)?.[0];
  assert.ok(first);
  const firstHighlight = runInNewContext(`(${first})`);
  const skill = { source: 'skill', status: 'ready', items: [{ disabled: true }, { name: 'active' }] };
  assert.equal(firstHighlight([{ source: 'command', status: 'pending', items: [] }, skill]), null);
  assert.equal(firstHighlight([skill]).index, 1);
});

test('project skills keep native commands and add searchable installed skills and supported Office formats', async () => {
  const require = createRequire(import.meta.url);
  const bundle = '@deepseek-ai/dsh-client-ui-skill/client';
  const patched = workerComposerAdapter(`${bundle}.js`)(await readFile(require.resolve(bundle), 'utf8'));
  let plugin;
  const loader = { load({ factory }) { plugin = factory(name => name.startsWith('react') ? require(name) : {}); } };
  const market = [
    { installed: true, enabled: true, id: 'my-skill', name: '翻译助手' },
    { installed: true, enabled: false, id: 'disabled', name: '禁用技能' },
    { installed: false, id: 'available', name: '未安装' },
  ];
  runInNewContext(patched, {
    window: { __ModuleLoader__: loader }, document: { documentElement: { lang: 'zh' } }, AbortController,
    fetch: async () => Response.json({ skills: market }),
  });
  let source;
  const office = [{ name: 'office', modelInvocable: true }, { name: 'office-pptx', description: 'Custom', modelInvocable: true }];
  const binding = { session: { getSnapshot: () => ({ openState: 'open' }) } };
  plugin.apply({
    locale: { register() {}, bind: () => key => key },
    on() {}, effect: callback => callback(), uiConversation: { userText: { register() {} } }, slots: { inject() {} },
    sessions: { subagentAddress() {}, binding: () => binding, using: (_id, _opts, call) => call({ binding }) },
    remote: {
      $on() {},
      skills: { list: async ({ sessionId }) => ({ ok: true, value: { skills: sessionId.endsWith('-empty') ? [] : office } }) },
    },
    get: () => ({ registerSource(entry) { source = entry; return () => {}; } }),
  });
  const candidates = (sessionId, query = '') => source.candidates({ sessionId }, { query, signal: new AbortController().signal });
  const rows = await candidates('workpai-claude-test');
  assert.deepEqual(Array.from(rows, row => row.name).sort(),
    ['disabled', 'my-skill', 'office', 'office-docx', 'office-pptx', 'office-xlsx']);
  assert.equal(rows.find(row => row.name === 'office-pptx').description, 'Custom');
  assert.equal(source.onPick({ candidate: rows.find(row => row.name === 'office-docx') }).text, '/office-docx ');
  assert.equal(rows.find(row => row.name === 'disabled').disabled, true);
  const [candidate] = await candidates('workpai-claude-test', '翻译');
  assert.equal(source.onPick({ candidate }).insert.ref, 'my-skill');
  assert.deepEqual(Array.from(await candidates('workpai-claude-empty'), row => row.name).sort(), ['disabled', 'my-skill']);
  assert.deepEqual(Array.from(await candidates('session-other'), row => row.name).sort(), ['office', 'office-pptx']);
  // A previously fetched tool status must not hide an enabled skill from the composer.
  market.push(...['ready', 'missing', 'unavailable', 'disabled'].map(status => ({
    installed: true, enabled: status !== 'disabled', id: 'ext_1234567890abcdef-' + status, name: 'browser-helper',
    external: { status: status === 'disabled' ? 'ready' : status },
  })));
  const external = await candidates('workpai-claude-test', 'browser-helper');
  assert.deepEqual(Array.from(external, item => item.name), ['browser-helper', 'browser-helper']);
  assert.deepEqual(Array.from(external, item => source.onPick({ candidate: item }).insert.ref).sort(),
    ['ext_1234567890abcdef-missing', 'ext_1234567890abcdef-ready']);
});

test('DSH keeps Worker clarification results in the process without suppressing native answer bubbles', async () => {
  const bundle = '@deepseek-ai/dsh-client-ui-user-questions/client';
  const require = createRequire(import.meta.url);
  const source = await readFile(require.resolve(bundle), 'utf8');
  const adapted = workerComposerAdapter(`${bundle}.js`)(source);
  const expression = adapted.match(/const answeredQuestionDefinition=(\{.*?\}),questionReplyDefinition=/u)?.[1]
    ?? adapted.match(/const answeredQuestionDefinition=(\{.*?\});const questionReplyDefinition=/u)?.[1];
  assert.ok(expression);
  const definition = runInNewContext(`(${expression})`, { isAppendSurfaceEvent: () => true });
  const result = { type: 'tool/result', data: { message: { source: { callId: 'question-1' } } } };
  assert.equal(definition.match(result).id, 'question-1');
  assert.equal(definition.match({ ...result, data: { ...result.data, meta: { workPaiQuestionInProcess: true } } }), null);
});

test('DSH settles a Router submission on its saved prompt without waiting for a Worker turn', async () => {
  const require = createRequire(import.meta.url);
  const bundle = '@deepseek-ai/dsh-api-session-controller/client';
  const source = await readFile(require.resolve(bundle), 'utf8');
  const patched = workerComposerAdapter(`${bundle}.js`)(source);
  const observer = patched.match(/observeSubmissionEvent\(event\)\{[^]*?(?=observeSubmissionInsertions\(target,messages,start,seq\)\{)/u)?.[0];
  assert.ok(observer);
  const { observeSubmissionEvent } = runInNewContext(`({${observer}})`);
  const calls = [];
  const session = {
    firstPromptPendingTurn: true,
    submissionSettlements: new Map([['router-id', {}], ['worker-id', {}]]),
    acceptPrompt: id => calls.push(['accept', id]),
    scheduleObservedRetirement: (id, attachments) => calls.push(['retire', id, attachments.length]),
    observeSubmissionMessage: message => calls.push(['native', message.source.rpcId]),
  };

  observeSubmissionEvent.call(session, { type: projectRouterReply, data: { id: 'other-id', status: 'pending' } });
  assert.equal(session.firstPromptPendingTurn, true);
  observeSubmissionEvent.call(session, { type: projectRouterReply, data: { id: 'router-id', status: 'pending' } });
  observeSubmissionEvent.call(session, { type: projectRouterReply, data: { id: 'router-id', status: 'completed' } });
  observeSubmissionEvent.call(session, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'worker-id' } } });
  assert.equal(session.firstPromptPendingTurn, false);
  assert.deepEqual(calls, [['accept', 'router-id'], ['retire', 'router-id', 0], ['native', 'worker-id']]);
});

function rpc(method, args, headers) {
  return new Request(`https://test.local/api/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method, payload: { args } }),
  });
}

test('project chat opening failures use session wording and preserve specific errors', async () => {
  const failure = new Error('Fixture projection stopped before session creation');
  const logged = [];
  const service = { async snapshot() { throw failure; } };
  const sessionQuery = {
    async observeSession() {
      return { header: { cwd: scope.cwd }, events: [{ type: projectChatEvent, data: { version: 2 } }], [Symbol.dispose]() {} };
    },
  };
  const base = 'https://test.local/api/worker';
  const metadata = new Request(`${base}?conversationId=${scope.conversationId}`);
  const open = () => new Request(`${base}/conversations/${scope.conversationId}/workers/workpai-project-worker/native`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-workpai-worker': '1' }, body: '{}',
  });
  const request = (input, error) => handleWorkerRequest(service, input, sessionQuery,
    async () => { throw error; }, undefined, item => logged.push(item));
  for (const input of [metadata, open()]) {
    const result = await request(input, failure);
    assert.equal(result.status, 500);
    assert.deepEqual(await result.json(), { error: '暂时无法加载会话，请重试。' });
  }
  const expected = new WorkerError('此会话的 Git 工作树已移动或移除。请先恢复工作树。', 409);
  const result = await request(open(), expected);
  assert.equal(result.status, 409);
  assert.deepEqual(await result.json(), { error: expected.message });
  assert.deepEqual(logged, [failure, failure]);
});

function sidebarFixture(organizerModel) {
  const parent = createTestSession(scope.conversationId, [], {
    version: SESSION_FORMAT_VERSION, id: scope.conversationId, createdAt: 0, isSeeded: false, cwd: scope.cwd,
  });
  const entries = [];
  const notifications = [];
  const calls = [];
  const answer = Promise.withResolvers();
  const ctx = {
    llm: {
      async prepareCall(config, signal, configure) {
        const info = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
        return {
          config: configure(config, info),
          async *stream(request) {
            calls.push(request);
            const text = await answer.promise;
            signal.throwIfAborted();
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      },
    },
    sessionData: testDataService,
    sessions: {
      get: id => id === parent.id ? parent : undefined,
      prepare: (data, options) => Session.fromData(data, options),
      enter: () => () => {}, announce() {}, flush: async () => true,
    },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionController: { resolveAgent: async () => ({ agent: { session: parent, status: 'idle' } }) },
    sessionProjections: {
      snapshot(session) {
        const title = session.snapshotEvents().findLast(event => event.type === 'session/title');
        return { asOfSeq: title.seq, values: { title: title.data.title } };
      },
    },
    agents: { enter: () => () => {} },
    logger: { warn(message, error) { assert.fail(`${message} ${error}`); } },
    emit(event, ...args) {
      if (event.startsWith('api-session/')) notifications.push([event, ...args]);
    },
  };
  const worker = createNativeWorkerConversations(ctx, {
    onWorkerChanged: () => () => {},
    readWorkerSession: async () => ({ entries, model, session: null }),
    listTasks: () => [],
    async createWorkerSession({ id, text, fromProjectComposer, mode }) {
      assert.equal(fromProjectComposer, true);
      assert.equal(mode, entries.length ? 'steer' : 'queue');
      entries.push({ id: `user:${id}`, type: 'user', text, state: 'queued',
        at: entries.length ? '2026-12-07T01:02:04.000Z' : '2026-12-07T01:02:03.000Z' });
    },
  }, async () => model, undefined, () => organizerModel);
  return { worker, parent, entries, notifications, calls, answer, ctx };
}

test('a saved Claude prompt activates the registered project conversation in the native sidebar', async () => {
  const { worker, parent, entries, notifications, calls, answer } = sidebarFixture();
  const direct = { ...scope, direct: true };
  try {
    const { sessionId } = await worker.prepare(direct);
    assert.equal(worker.readAloudConversation(sessionId), scope.conversationId);
    assert.throws(() => worker.readAloudConversation('unknown'), { status: 404 });
    assert.equal(notifications.length, 0);
    const result = await worker.handleRequest(rpc('session/prompt', { request: {
      sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'First project message' }],
    } }));
    assert.equal((await result.json()).result.ok, true);
    await worker.prepare(direct);
    await worker.prepare(direct);

    const updatedAt = Date.parse(entries[0].at);
    const [, summary] = notifications.find(([event]) => event === 'api-session/added') ?? [];
    assert.equal(summary?.sessionId, scope.conversationId);
    assert.equal(summary.blank, false);
    assert.equal(summary.cwd, scope.cwd);
    assert.equal(summary.projections.values.title, 'First project message');
    assert.deepEqual(notifications[1], ['api-session/activity', scope.conversationId, updatedAt]);
    assert.equal(notifications.length, 2);
    const followUp = await worker.handleRequest(rpc('session/prompt', { request: {
      sessionId, requestId: randomUUID(), mode: 'steer', content: [{ type: 'text', text: 'Follow up' }],
    } }));
    assert.equal((await followUp.json()).result.ok, true);
    await worker.prepare(direct);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, model.model);
    assert.equal(calls[0].reasoningEffort, 'low');
    assert.equal(calls[0].purpose, 'session-title');
    assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), { firstMessage: 'First project message' });
    answer.resolve('“Project setup”');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(notifications.at(-1)[1].projections.values.title, 'Project setup');
    assert.equal(notifications.at(-1)[1].updatedAt, Date.parse(entries[1].at));
    const titles = parent.snapshotEvents().filter(event => event.type === 'session/title');
    assert.equal(titles.length, 2);
    for (const { data } of titles) {
      assert.deepEqual(data.messageSeqs, []);
      assert.equal(data.source.kind, 'user', 'DSH requires explicit titles for logs without local user messages');
    }
    await worker.disposeConversation(scope.conversationId);
    await worker.prepare(direct);
    assert.equal(calls.length, 1);
    assert.equal(notifications.findLast(([name]) => name === 'api-session/added')[1].projections.values.title, 'Project setup');
    assert.ok(parent.snapshotEvents().every(event => !['user/message', 'turn/start'].includes(event.type)));
  } finally {
    answer.resolve('');
    await worker.close();
  }
});

test('external skill titles use the original name before truncation and repair only the old first-message excerpt', async t => {
  const text = '@技能:ext_0123456789abcdef-ego-browser  给我查一下上海今天什么天气';
  const displayText = '@技能:ego-browser  给我查一下上海今天什么天气';
  const old = text.slice(0, 48);
  for (const scenario of ['new', 'restored', 'renamed', 'same-text-rename']) {
    await t.test(scenario, async () => {
      const { worker, parent, entries, notifications, calls, answer } = sidebarFixture();
      const direct = { ...scope, direct: true };
      const title = value => parent.append('session/title', { title: value, messageSeqs: [], source: { kind: 'user' } });
      try {
        if (scenario === 'new') await worker.prepare(direct);
        else title(old);
        if (scenario === 'renamed') title('我的天气记录');
        if (scenario === 'same-text-rename') title(old);
        entries.push({ id: 'user:one', type: 'user', text, displayText, state: 'accepted', at: '2026-12-26T01:00:00Z' });
        await worker.prepare(direct);
        const expected = scenario === 'renamed' ? '我的天气记录' : scenario === 'same-text-rename' ? old : displayText;
        assert.equal(notifications.find(([name]) => name === 'api-session/added')[1].projections.values.title, expected);
        assert.equal(calls.length, scenario === 'new' ? 1 : 0);
        if (calls.length) assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text), { firstMessage: displayText });
      } finally {
        answer.resolve('');
        await worker.close();
      }
    });
  }
});

test('a title timeout preserves the initial title and subsequent messages do not retry', async t => {
  const { worker, entries, answer, calls, ctx, parent } = sidebarFixture();
  const direct = { ...scope, direct: true };
  const timeout = new AbortController();
  const original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => ms === 60_000 ? timeout.signal : original(ms));
  const warning = t.mock.method(ctx.logger, 'warn', () => {});
  try {
    await worker.prepare(direct);
    entries.push({ id: 'user:one', type: 'user', text: 'First message', at: '2026-12-16T12:00:00Z' });
    await worker.prepare(direct);
    timeout.abort(new DOMException('Timed out', 'TimeoutError'));
    assert.equal(calls[0].signal.aborted, true);
    answer.resolve('Delayed response');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(warning.mock.callCount(), 1);
    entries.push({ id: 'user:two', type: 'user', text: 'Second message', at: '2026-12-16T12:01:00Z' });
    await worker.prepare(direct);
    assert.equal(calls.length, 1);
    assert.equal(parent.snapshotEvents().findLast(event => event.type === 'session/title').data.title, 'First message');
  } finally {
    answer.resolve('');
    await worker.close();
  }
});

test('a delayed title respects manual renames, archive, and cancellation', async t => {
  const organizer = { provider: 'second', model: 'organizer' };
  for (const action of ['rename', 'archive', 'dispose', 'invalid', 'named', 'restored']) {
    await t.test(action, async () => {
      const { worker, parent, ctx, entries, answer, calls } = sidebarFixture(organizer);
      const direct = { ...scope, direct: true };
      const text = '创建一个 HTML，绘制鹈鹕骑自行车';
      const rename = () => parent.append('session/title', { title: text, messageSeqs: [], source: { kind: 'user' } });
      try {
        if (action === 'named') rename();
        if (action !== 'restored') await worker.prepare(direct);
        entries.push({ id: 'user:one', type: 'user', text, at: '2026-12-16T12:00:00Z' });
        await worker.prepare(direct);
        if (action === 'named' || action === 'restored') {
          assert.equal(calls.length, 0);
          return;
        }
        assert.equal(calls[0].provider, organizer.provider);
        assert.equal(calls[0].model, organizer.model);
        if (action === 'rename') rename();
        if (action === 'archive') ctx.workspaceRegistry.archivedSessionIds.push(parent.id);
        const disposing = action === 'dispose' && worker.disposeConversation(scope.conversationId);
        answer.resolve(action === 'invalid' ? '好的\n这是标题' : '鹈鹕骑自行车动画');
        await disposing;
        await new Promise(resolve => setImmediate(resolve));
        const titles = parent.snapshotEvents().filter(event => event.type === 'session/title');
        assert.equal(titles.at(-1).data.title, text);
        assert.equal(titles.length, action === 'rename' ? 2 : 1);
      } finally {
        answer.resolve('');
        await worker.close();
      }
    });
  }
});

test('reopening a project rebuilds DSH timings, task anchors, resumable work and usage exactly once', async () => {
  const startedAt = '2026-12-09T01:00:00.000Z';
  const firstOutputAt = '2026-12-09T01:00:00.500Z';
  const finishedAt = '2026-12-09T01:00:02.000Z';
  const contextUsage = { usedTokens: 25, contextWindow: 100_000 };
  const performance = { llmMs: 2000, toolMs: 0, ttftMs: 500, ttftSteps: 1, decodeMs: 1500, decodeTokens: 12 };
  const snapshot = JSON.stringify({
    entries: [
      { id: 'user:input-a', type: 'user', taskId: 'task-a', text: 'Find report', state: 'accepted', at: startedAt },
      { id: 'assistant:msg-a:session-a', type: 'assistant', text: 'Found.', at: finishedAt },
    ],
    session: { status: 'interrupted', resumeTaskId: 'task-a' }, model, contextUsage, performance,
    turnMetrics: [{ inputIds: ['input-a'], assistantId: 'assistant:msg-a:session-a',
      requests: [{ assistantId: 'msg-a', startedAt, firstOutputAt, finishedAt }] }],
  });
  // The host rebuilds this transient DSH view from the Worker snapshot each time it starts.
  async function reopen() {
    const runtime = new Context();
    let workers;
    let session;
    try {
      await runtime.plugin(SessionDataService).await();
      await runtime.plugin(SessionProjectionRegistry).await();
      for (const projection of [workerTrajectoryTimingProjection, projectResumeProjection, workerContextProjection, workerPerformanceProjection]) {
        await runtime.sessionProjections.register(projection);
      }
      workers = createNativeWorkerConversations({
        sessionData: runtime.sessionData,
        sessions: {
          prepare: (data, options) => Session.fromData(data, options),
          enter(value) { session = value; return () => {}; }, announce() {},
        },
        workspaceRegistry: { archivedSessionIds: [scope.conversationId] },
        agents: { enter: () => () => {} }, emit() {}, logger: { warn: assert.fail },
      }, {
        onWorkerChanged: () => () => {},
        readWorkerSession: async () => JSON.parse(snapshot),
        listTasks: () => [{ id: 'task-a', projectWorker: true, title: 'Find report', prompt: 'Find report' }],
      }, async () => model);
      const request = { ...scope, direct: true, preview: true };
      await workers.prepare(request);
      await workers.prepare(request);
      const events = await session.readEvents();
      const records = events.filter(event => event.ignorable && event.type.startsWith('plugin:'));
      assert.deepEqual(records.map(event => event.type), [
        'plugin:workpai-worker/trajectory-timing', 'plugin:workpai/project-resume', 'plugin:workpai-worker/task',
        'plugin:workpai-worker/context-usage', 'plugin:workpai-worker/session-performance',
      ]);
      const end = events.find(event => event.type === 'turn/end');
      assert.deepEqual(records[2].data, {
        id: 'task-a', taskId: 'task-a', workerName: 'WorkPai Worker', title: 'Find report', prompt: 'Find report',
        turn: end.data.turn, anchorSeq: end.seq + 0.2, projectWorker: true, direct: true,
      });
      const reply = events.find(event => event.type === 'assistant/message');
      const { values, error } = runtime.sessionProjections.snapshot(session);
      assert.ifError(error);
      assert.deepEqual(values, {
        workPaiWorkerTrajectoryTiming: { [reply.seq]: {
          startedAt: Date.parse(startedAt), firstOutputAt: Date.parse(firstOutputAt), finishedAt: Date.parse(finishedAt),
        } },
        workPaiProjectResume: 'task-a', workPaiWorkerContext: contextUsage, workPaiWorkerPerformance: performance,
      });
      return values;
    } finally {
      await workers?.close();
      await runtime.fiber.dispose();
    }
  }
  assert.deepEqual(await reopen(), await reopen());
});

test('restored project task cards include the sequence of their original turn end', async () => {
  const parent = createTestSession(scope.conversationId, [], {
    version: SESSION_FORMAT_VERSION, id: scope.conversationId, createdAt: 0, isSeeded: false, cwd: scope.cwd,
  });
  const entries = [
    { id: 'user:input-a', type: 'user', taskId: 'task-a', text: 'Find the report', state: 'accepted', at: '2026-12-09T01:00:00.000Z' },
    { id: 'assistant:reply-a', type: 'assistant', text: 'I found the report.', at: '2026-12-09T01:00:02.000Z' },
  ];
  const sessions = new Map();
  const ctx = {
    sessionData: testDataService,
    sessions: {
      prepare(data, options) {
        const session = Session.fromData(data, options);
        sessions.set(data.header.id, session);
        return session;
      },
      enter: () => () => {}, announce() {}, flush: async () => true,
    },
    sessionController: { resolveAgent: async () => ({ agent: { session: parent, status: 'idle' } }) },
    sessionProjections: {
      snapshot(session) {
        const title = session.snapshotEvents().findLast(event => event.type === 'session/title');
        return { asOfSeq: title.seq, values: { title: title.data.title } };
      },
    },
    workspaceRegistry: { archivedSessionIds: [] },
    agents: { enter: () => () => {} },
    logger: { warn(message, error) { assert.fail(`${message} ${error}`); } },
    emit() {},
  };
  const worker = createNativeWorkerConversations(ctx, {
    onWorkerChanged: () => () => {},
    readWorkerSession: async () => ({ entries, model, session: null }),
    listTasks: () => [{ id: 'task-a', projectWorker: true, title: 'Find report', prompt: 'Find the report' }],
  }, async () => model);

  try {
    const { sessionId } = await worker.prepare({ ...scope, workerId: 'workpai-project-worker', direct: true });
    const session = sessions.get(sessionId);
    const task = session.snapshotEvents().find(event => event.type === 'plugin:workpai-worker/task');
    const turnEnd = session.snapshotEvents().find(event => event.type === 'turn/end' && event.data.turn === task.data.turn);

    assert.ok(turnEnd);
    assert.equal(task.data.workerName, 'WorkPai Worker');
    assert.equal(task.data.anchorSeq, turnEnd.seq + 0.2);
    const { anchor } = await worker.prepare({ ...scope, workerId: 'workpai-project-worker', direct: true, messageId: 'assistant:reply-a' });
    assert.equal(anchor.turn, turnEnd.data.turn);
    assert.equal(worker.readAloudMessage(sessionId, 'assistant:reply-a'), 'I found the report.');
    assert.equal(worker.readAloudMessage(sessionId, 'user:input-a'), '');
  } finally {
    await worker.close();
  }
});

test('project log download exports only the requested Claude conversation projection', async () => {
  const ctx = {
    sessionData: testDataService,
    sessions: {
      prepare: (data, options) => Session.fromData(data, options),
      enter: () => () => {}, announce() {},
    },
    sessionController: { resolveAgent: async () => ({}) },
    agents: { enter: () => () => {} },
    get: () => undefined,
    logger: { warn(message, error) { assert.fail(`${message} ${error}`); } },
    emit() {},
  };
  const at = '2026-12-07T01:02:03.000Z';
  const worker = createNativeWorkerConversations(ctx, {
    onWorkerChanged: () => () => {},
    readWorkerSession: async ({ conversationId }) => ({
      entries: [
        { id: 'user:prompt', type: 'user', text: `Prompt for ${conversationId}`, at },
        { id: 'assistant:reply', type: 'assistant', text: `Reply to ${conversationId}`, at },
      ],
      model,
    }),
    listTasks: () => [],
  }, async () => model);
  const download = (id, method = 'GET') => worker.handleRequest(new Request(
    `https://test.local/api/session.export?sessionId=${id}&includeDescendants=true`, { method },
  ));
  try {
    const first = await worker.prepare({ ...scope, direct: true });
    const second = await worker.prepare({ ...scope, conversationId: 'session-other', direct: true });
    for (const { sessionId } of [first, second]) {
      const head = await download(sessionId, 'HEAD');
      assert.equal(head.status, 200);
      assert.equal(head.body, null);
      const result = await download(sessionId);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('content-disposition'), `attachment; filename="dsh-session-${sessionId}.zip"`);
      const files = unzipSync(new Uint8Array(await result.arrayBuffer()));
      const log = strFromU8(files[SESSION_LOG_FILENAME]);
      const expected = sessionId === first.sessionId ? 'session-router' : 'session-other';
      const other = sessionId === first.sessionId ? 'session-other' : 'session-router';
      assert.ok(log.includes(`Prompt for ${expected}`));
      assert.ok(log.includes(`Reply to ${expected}`));
      assert.ok(!log.includes(other));
    }
    assert.equal(await download(scope.conversationId), undefined);
    await worker.disposeConversation(scope.conversationId);
    assert.equal((await download(first.sessionId)).status, 404);
  } finally {
    await worker.close();
  }
});

test('project composer admits session-scoped image receipts and keeps them available after a rejected send', async () => {
  const receiptId = randomUUID();
  const requestId = randomUUID();
  const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', width: 32, height: 32, bytes: 72 };
  const staged = { type: 'image', attachment, encodedBytes: 90 };
  const inline = { type: 'image', mediaType: 'image/png', data: 'fixture' };
  const agents = new Map();
  const archivedSessionIds = [];
  let rejectSend = true;
  let bound;
  let submitted;
  const ctx = {
    workspaceRegistry: { archivedSessionIds },
    commands: { list: () => [{ name: 'compact', description: 'Compact conversation history' }] },
    sessionData: testDataService,
    sessions: {
      prepare: (data, options) => Session.fromData(data, options),
      enter: () => () => {}, announce() {},
    },
    agents: { enter(agent) { agents.set(agent.id, agent); return () => agents.delete(agent.id); } },
    attachments: {
      async admitPromptContent(parts) {
        assert.deepEqual(parts, [staged, inline]);
        return [{ type: 'image', attachment }, { type: 'image', attachment }];
      },
    },
    fileUploads: {
      resolve(agent, id) {
        if (agent === agents.values().next().value && id === receiptId) return staged;
      },
      bindPrompt(agent, receipts, id) {
        assert.equal(agent, agents.values().next().value);
        assert.deepEqual(receipts, [receiptId]);
        assert.match(id, /^[\da-f-]{36}$/u);
        bound = id;
        let committed = false;
        return { commit() { committed = true; }, [Symbol.dispose]() { if (!committed) bound = undefined; } };
      },
      retirePrompt(agent, id) {
        assert.equal(agent, agents.values().next().value);
        assert.equal(id, bound);
        bound = undefined;
      },
    },
    logger: { warn(message, error) { assert.fail(`${message} ${error}`); } },
    emit() {},
  };
  const worker = createNativeWorkerConversations(ctx, {
    onWorkerChanged: () => () => {},
    readWorkerSession: async () => ({ entries: [], model, session: null }),
    listTasks: () => [],
    async createWorkerSession(input) {
      if (rejectSend) throw new WorkerError('选择支持图片的模型。');
      submitted = input;
    },
    async updateProjectQueue() {},
  }, async () => model);
  try {
    const { sessionId } = await worker.prepare({ ...scope, direct: true });
    const other = await worker.prepare({ ...scope, conversationId: 'session-other', direct: true });
    const upload = (id, headers) => worker.handleRequest(new Request(
      `https://test.local/api/session/uploadFileBinary?sessionId=${id}&mediaType=image/png`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream', ...headers }, body: 'fixture',
      }));
    assert.equal(await upload(sessionId), undefined, 'pass image upload to the native DSH handler');
    assert.equal((await upload(sessionId, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await (await upload('workpai-claude-unknown')).json()).ok, false);
    archivedSessionIds.push(scope.conversationId);
    await assert.rejects(worker.prepare({ ...scope, direct: true }), /恢复归档会话/u);
    const preview = await worker.prepare({ ...scope, direct: true, preview: true });
    assert.equal(preview.sessionId, sessionId);
    const located = await worker.prepare({ ...scope, direct: true, preview: true, messageId: 'user:archived' });
    assert.equal(located.sessionId, sessionId);
    assert.throws(() => worker.verifyVoice(sessionId), /恢复归档会话/u);
    const blocked = await worker.handleRequest(rpc('session/prompt', {
      request: { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: 'blocked' }] },
    }));
    assert.match((await blocked.json()).result.error.message, /恢复归档会话/u);
    assert.equal(submitted, undefined);
    assert.equal((await (await upload(sessionId)).json()).ok, false);
    archivedSessionIds.pop();

    const submit = async id => (await (await worker.handleRequest(rpc('session/prompt', {
      request: { sessionId: id, requestId, mode: 'queue', content: [{ type: 'file', receiptId }, inline] },
    }))).json()).result;
    assert.match((await submit(other.sessionId)).error.message, /找不到当前会话/u);
    assert.match((await submit(sessionId)).error.message, /选择支持图片/u);
    assert.equal(bound, undefined);
    rejectSend = false;
    assert.equal((await submit(sessionId)).ok, true);
    assert.equal(bound, requestId);
    assert.equal(submitted.text, '');
    assert.deepEqual(submitted.imageAttachments, [attachment, attachment]);
    assert.equal(submitted.fileAttachments, undefined);

    const remove = await worker.handleRequest(rpc('session/updateQueue', {
      request: { sessionId, itemId: `user:${requestId}`, action: { kind: 'remove' } },
    }));
    assert.equal((await remove.json()).result.ok, true);
    assert.equal(bound, undefined);

    const catalog = await worker.handleRequest(rpc('commands/list', { agentId: sessionId }));
    const { value: commands } = (await catalog.json()).result;
    assert.deepEqual(commands.map(command => command.name), ['compact', 'plan']);
    assert.equal(commands[1].definitionId, '@deepseek-ai/dsh-plan-mode');
    assert.equal(commands[1].input.attachments, true);
    const plan = agentId => worker.handleRequest(rpc('commands/execute', {
      agentId, line: '/plan inspect the project', submittedAttachments: [{ type: 'file', receiptId }, inline],
    }));
    assert.equal((await (await plan(other.sessionId)).json()).result.ok, false);
    const { value: execution } = (await (await plan(sessionId)).json()).result;
    assert.equal(execution.result.kind, 'success');
    assert.equal(bound, execution.commandId);
    assert.equal(submitted.conversationId, scope.conversationId);
    assert.equal(submitted.text, '/plan inspect the project');
    assert.deepEqual(submitted.imageAttachments, [attachment, attachment]);
  } finally {
    await worker.close();
  }
});

test('the project composer projects an interrupted task and routes only identified empty Continue requests', async t => {
  let session;
  const taskId = randomUUID();
  let resumeTaskId = taskId;
  const submitted = [];
  const workers = createNativeWorkerConversations({
    sessionData: testDataService,
    sessions: {
      prepare(data, options) {
        session = Session.fromData(data, options);
        return session;
      },
      enter: () => () => {}, announce() {},
    },
    agents: { enter: () => () => {} }, emit() {}, logger: { warn: assert.fail },
  }, {
    onWorkerChanged: () => () => {}, listTasks: () => [],
    readWorkerSession: async () => ({ entries: [], model, session: { resumeTaskId } }),
    async createWorkerSession(input) { submitted.push(input); },
  }, async () => model);
  t.after(() => workers.close());
  const direct = { ...scope, direct: true };
  const { sessionId } = await workers.prepare(direct);
  const current = () => session.snapshotEvents().reduce(projectResumeProjection.apply, projectResumeProjection.init());
  assert.equal(current(), taskId);
  const submit = async args => (await (await workers.handleRequest(rpc('session/prompt', {
    request: { sessionId, requestId: randomUUID(), content: [], mode: 'queue', ...args },
  }))).json()).result;
  assert.equal((await submit({})).ok, false);
  assert.equal((await submit({ mode: 'steer', resumeFrom: taskId })).ok, false);
  assert.equal((await submit({ resumeFrom: taskId, resumeLanguage: 'en' })).ok, true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].text, undefined);
  assert.equal(submitted[0].resumeLanguage, 'en');
  assert.equal(submitted[0].resumeFrom, taskId);
  resumeTaskId = undefined;
  await workers.prepare(direct);
  assert.equal(current(), null);
});

test('the native worker shell routes only its own child IDs to Claude and validates the bound conversation', async () => {
  const native = new Map();
  const agents = new Map();
  const submitted = [];
  const stopped = [];
  const contextSample = { usedTokens: 25_000, contextWindow: 100_000 };
  const image = { attachmentId: 'a'.repeat(64), mediaType: 'image/png', bytes: 42, width: 10, height: 10 };
  const file = { attachmentId: 'b'.repeat(64), name: 'notes.txt', bytes: 7 };
  let contextUsage = contextSample;
  const ctx = {
    sessionData: testDataService,
    sessions: {
      prepare: (data, options) => Session.fromData(data, options),
      enter(session) { native.set(session.id, session); return () => native.delete(session.id); },
      announce() {},
    },
    agents: {
      enter(agent) { agents.set(agent.id, agent); return () => agents.delete(agent.id); },
    },
    attachments: {
      async saveFileStream({ data, name }) {
        const chunks = await Array.fromAsync(data);
        assert.equal(Buffer.concat(chunks).toString(), 'fixture');
        assert.equal(name, file.name);
        return file;
      },
      async admitPromptContent(parts) {
        assert.deepEqual(parts, [{ type: 'image', data: 'fixture', mediaType: 'image/png' }]);
        return [{ type: 'image', attachment: image }];
      },
    },
    logger: { warn(error) { assert.fail(error); } },
    emit() {},
  };
  const record = await createNativeWorkerConversations(ctx, {
    onWorkerChanged: () => () => {},
    async readWorkerSession(input) {
      if (!['worker-test', 'worker-other'].includes(input.workerId) || input.conversationId !== scope.conversationId) {
        throw new WorkerError('找不到这个专家。', 404);
      }
      const row = { id: 'prompt:task', taskId: 'task', type: 'user', text: 'Queued assignment',
        at: new Date().toISOString(), state: 'queued' };
      return { session: null, workerName: '专家', entries: [row], model, contextUsage };
    },
    async createWorkerSession(input) { submitted.push(input); },
    async sendWorkerVoice(input) { submitted.push(input); return { status: 'completed', text: 'Spoken reply' }; },
    async stopWorker(input) { stopped.push(input); },
  }, () => model);
  try {
    const [{ sessionId, anchor }, duplicate] = await Promise.all([
      record.prepare({ ...scope, taskId: 'task' }), record.prepare(scope),
    ]);
    assert.equal(duplicate.sessionId, sessionId);
    assert.deepEqual(anchor, { messageId: 'prompt:task' });
    assert.equal(agents.size, 1);
    assert.equal(native.get(sessionId).header.origin, 'subagent');
    assert.equal(native.get(sessionId).header.parentSession, scope.conversationId);
    assert.ok(native.get(sessionId).snapshotEvents().some(event =>
      event.type === 'subagent/descriptor' && event.data.mode === 'continuable'));
    const contextEvents = () => native.get(sessionId).snapshotEvents().filter(event => event.type === workerContextEvent);
    assert.equal(contextEvents().length, 1);
    assert.deepEqual(workerContextProjection.apply(null, contextEvents()[0]), contextSample);
    contextUsage = undefined;
    await record.prepare(scope);
    assert.equal(workerContextProjection.apply(contextSample, contextEvents().at(-1)), null);
    assert.equal(record.isWorker(sessionId), true);
    await assert.rejects(record.prepare({ ...scope, conversationId: sessionId }), /从侧栏重新打开原会话/u);
    await assert.rejects(record.prepare({ ...scope, conversationId: 'session-other' }), { status: 404 });

    const id = randomUUID();
    const prompt = (content, childSessionId = sessionId, headers) => record.handleRequest(rpc('subagents/prompt', {
      request: { childSessionId, requestId: id, delivery: 'queue', content },
    }, headers));
    const content = [{ type: 'text', text: 'Native composer message' }];
    assert.equal(await prompt(content, 'session-other-child'), undefined);
    assert.equal((await (await prompt(content, 'workpai-worker-unknown')).json()).result.error.code, 'subagent/not-found');
    assert.equal((await (await prompt(content, sessionId, { 'sec-fetch-site': 'cross-site' })).json()).result.ok, false);
    assert.equal((await (await prompt([{ type: 'image', data: 'image' }])).json()).result.ok, false);
    assert.equal(submitted.length, 0);
    assert.deepEqual((await (await prompt(content)).json()).result, { ok: true, value: { messageId: `user:${id}` } });
    assert.deepEqual(submitted.map(({ conversationId, cwd, workerId, id, text }) => ({ conversationId, cwd, workerId, id, text })),
      [{ ...scope, id, text: content[0].text }]);

    const upload = await record.handleRequest(new Request(`https://test.local/api/session/uploadFileBinary?sessionId=${sessionId}&name=notes.txt`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'fixture',
    }));
    const { value: { receiptId } } = await upload.json();
    const attachmentContent = [{ type: 'file', receiptId }, { type: 'image', data: 'fixture', mediaType: 'image/png' }];
    const submitAttachments = id => record.handleRequest(rpc('session/prompt', {
      request: { sessionId: id, requestId: randomUUID(), mode: 'queue', content: attachmentContent },
    }));
    const other = await record.prepare({ ...scope, workerId: 'worker-other' });
    assert.equal((await (await submitAttachments(other.sessionId)).json()).result.ok, false);
    assert.deepEqual((await (await submitAttachments(sessionId)).json()).result, { ok: true, value: { accepted: true } });
    assert.deepEqual(submitted.at(-1).fileAttachments, [file]);
    assert.deepEqual(submitted.at(-1).imageAttachments, [image]);

    assert.doesNotThrow(() => record.verifyVoice(sessionId));
    assert.throws(() => record.verifyVoice('workpai-worker-unknown'), { status: 404 });
    const voice = await record.submitVoice(sessionId, { id: randomUUID(), text: 'Worker voice input' });
    assert.equal(voice.text, 'Spoken reply');
    assert.equal(submitted.at(-1).conversationId, scope.conversationId);
    const stoppedReply = await record.handleRequest(rpc('subagents/interruptByUser', { childSessionId: sessionId }));
    assert.deepEqual((await stoppedReply.json()).result, { ok: true, value: { accepted: true } });
    assert.deepEqual(stopped, [scope]);
  } finally {
    await record.close();
  }
  assert.equal(agents.size, 0);
  assert.equal(native.size, 0);
});
