import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createProjectRouter, isProjectRouterMention, projectRouterReply } from './project-router.mjs';

const content = text => [{ type: 'text', text }];
const userEvent = (text, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, content: content(text) } });
const workerEvent = text => ({ type: 'assistant/message', data: { message: { content: [
  ...content(text), { type: 'reasoning', text: 'Hidden Worker reasoning' },
] } } });

function fixture(t, stream, readLedger) {
  const alpha = { id: 'alpha', title: 'Alpha', path: resolve('alpha'),
    sessionIds: ['session-a', 'session-b', 'session-archived', 'session-subagent', 'session-forged'] };
  const beta = { id: 'beta', title: 'Beta', path: resolve('beta'), sessionIds: ['session-other'] };
  const workspaces = [alpha, beta];
  const calls = [];
  const workerSessions = new Map();
  const searchRequests = [];
  const children = [];
  const sessions = {
    'session-a': { cwd: alpha.path, events: [userEvent('How should we build the homepage?'), workerEvent('Use the approved design.'),
      { type: 'tool/result', data: { text: 'Private tool output' } }] },
    'session-b': { cwd: alpha.path, inheritedEventCount: 1, events: [userEvent('Inherited private text'),
      userEvent('Approved color is blue.'), userEvent('Internal context injection', 'injected'),
      { type: projectRouterReply, data: { text: '@项目助手 Check the color', status: 'completed', reply: 'It was confirmed.' } },
      { type: projectRouterReply, data: { text: 'Pending private question', status: 'pending' } }] },
    'session-other': { cwd: beta.path, events: [userEvent('Other project private text')] },
    'session-archived': { cwd: alpha.path, events: [userEvent('Archived session text')] },
    'session-subagent': { cwd: alpha.path, origin: 'subagent', events: [userEvent('Hidden subagent context')] },
    'session-forged': { cwd: beta.path, events: [userEvent('Mismatched workspace text')] },
  };
  const router = createProjectRouter({
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(workspace => workspace.id === id),
      archivedSessionIds: ['session-archived'] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'coordinator' }) },
    sessionController: {
      async list() {
        return { items: Object.entries(sessions).map(([sessionId, { cwd, origin, blank = false, title }]) =>
          ({ sessionId, cwd, origin, blank, projections: { values: { title } } })) };
      },
    },
    sessionQuery: {
      async observeSession(id) {
        const { cwd, events, origin, inheritedEventCount = 0 } = sessions[id];
        return { header: { id, cwd, origin }, events: events.map((event, seq) => ({ ...event, seq })),
          inheritedEventCount, [Symbol.dispose]() {} };
      },
      async searchSessions(request) {
        searchRequests.push(request);
        return { items: ['session-b', 'session-other'].map(id => ({ header: { id }, bestMatch: { seq: 1 } })) };
      },
    },
    llm: { async *stream(request) {
      calls.push(request);
      if (stream) yield* stream(request);
      else {
        const response = '项目答复';
        yield { type: 'text-delta', index: 0, text: response };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    } },
  }, {
    projectWorkerWorkspace: cwd => workspaces.find(workspace => workspace.path === cwd),
    readWorkerSession: async ({ conversationId }) => ({ entries: workerSessions.get(conversationId) ?? [] }),
    listTasks(_conversationId, cwd) {
    if (cwd !== alpha.path) return [];
    return [{ id: 'task-a', conversationId: 'session-b', title: 'Homepage', status: 'running', progress: 'Inspecting layout' },
      { id: 'task-foreign', conversationId: 'session-other', title: 'Foreign task', status: 'running' }];
  } }, async () => ({ provider: 'test', model: 'coordinator' }), { readLedger, forkProcess(...args) {
    const child = fork(...args);
    children.push(child);
    return child;
  } });
  t.after(() => router.close());
  const ask = (conversationId, cwd, signal) => router.answer({ conversationId, cwd, content: content('@项目助手 查进度'), signal });
  return { router, ask, calls, searchRequests, children, alpha, beta, sessions, workerSessions };
}

test('only a leading explicit 项目助手 mention selects the project Router', () => {
  assert.ok(isProjectRouterMention(content(' @项目助手 查进度')));
  assert.ok(isProjectRouterMention(content('@项目助手：可以并行吗？')));
  assert.equal(isProjectRouterMention(content('请显示 @项目助手 这段文字')), false);
  assert.equal(isProjectRouterMention(content('@项目助手蜂')), false);
  assert.equal(isProjectRouterMention([{ type: 'image', text: '@项目助手' }]), false);
});

test('a physical Router process shares scoped public context between project chats', { timeout: 15_000 }, async t => {
  const { ask, calls, searchRequests, children, alpha, beta } = fixture(t);
  assert.equal(await ask('session-a', alpha.path), '项目答复');
  assert.equal(await ask('session-b', alpha.path), '项目答复');
  assert.ok(Number.isInteger(children[0].pid));
  assert.equal(children.length, 1);
  assert.notEqual(children[0].pid, process.pid);
  assert.equal(await ask('session-other', beta.path), '项目答复');
  assert.equal(children.length, 2);
  assert.notEqual(children[0].pid, children[1].pid);
  const evidenceText = calls[0].messages[0].content[0].text;
  const evidence = JSON.parse(evidenceText);
  assert.equal(evidence.question, '查进度');
  assert.deepEqual(evidence.conversations.map(({ id }) => id), ['session-a', 'session-b', 'session-archived']);
  assert.match(evidenceText, /Use the approved design/);
  assert.match(evidenceText, /Approved color is blue/);
  assert.match(evidenceText, /It was confirmed/);
  assert.match(evidenceText, /Inspecting layout/);
  assert.match(evidenceText, /Archived session text/u);
  assert.doesNotMatch(evidenceText, /Hidden|private|Foreign task|Internal context|Mismatched workspace/u);
  assert.deepEqual(calls[0].tools.map(tool => tool.name), ['read_project_history']);
  assert.deepEqual(searchRequests[0].sessionFilters[0].values, alpha.sessionIds);
  assert.doesNotMatch(calls.at(-1).messages[0].content[0].text, /Approved color is blue/);
  await assert.rejects(ask('session-other', alpha.path), /未归档的项目会话/);
  await assert.rejects(ask('session-archived', alpha.path), /未归档的项目会话/);
  await assert.rejects(ask('session-forged', alpha.path), /不属于当前项目/);
  assert.equal(calls.length, 3);
});

test('workspace assistant finds Claude originals and excludes queued text, tools and other projects', { timeout: 15_000 }, async t => {
  const { router, calls, sessions, workerSessions, alpha } = fixture(t, async function* ({ messages }) {
    if (messages.length === 1) {
      yield { type: 'reasoning-delta', index: 0, text: '先查项目里的验收原话。' };
      yield { type: 'block-start', index: 1, blockType: 'tool-call' };
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'lookup', name: 'read_project_history',
        arguments: JSON.stringify({ conversationId: 'session-b', query: '窄窗口' }) } };
      yield { type: 'finish', reason: { kind: 'tool_calls' } };
      return;
    }
    yield { type: 'text-delta', index: 0, text: '项目答复' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const marker = { type: 'plugin:workpai/project-chat', data: { version: 2 } };
  sessions['session-b'].events = [marker];
  sessions['session-b'].inheritedEventCount = 0;
  sessions['session-other'].events = [marker];
  workerSessions.set('session-b', [
    { type: 'user', state: 'accepted', text: '窄窗口必须覆盖 360px。' },
    { id: 'assistant:1', type: 'assistant', text: '会验证 360px。' },
    { type: 'user', state: 'queued', text: '窄窗口排队内容' },
    { type: 'tool', text: '窄窗口内部工具结果' },
  ]);
  workerSessions.set('session-other', [{ type: 'user', state: 'accepted', text: '另一项目的窄窗口内部要求' }]);
  const activity = [];
  assert.equal(await router.answer({ workspaceId: alpha.id, question: '窄窗口怎么验收？',
    onActivity: event => activity.push(structuredClone(event)) }), '项目答复');
  assert.ok(activity.some(event => event.type === 'model' && event.reasoning === '先查项目里的验收原话。' && event.active));
  const start = activity.find(event => event.type === 'tool' && event.state === 'running');
  const end = activity.find(event => event.type === 'tool' && event.state === 'completed');
  assert.equal(start.name, 'read_project_history');
  assert.equal(start.args.query, '窄窗口');
  assert.equal(end.id, start.id);
  assert.match(end.text, /窄窗口必须覆盖 360px/u);
  const modelInputs = JSON.stringify(calls.at(-1).messages);
  assert.match(modelInputs, /窄窗口必须覆盖 360px/u);
  assert.match(modelInputs, /"role":"tool"/u);
  assert.doesNotMatch(modelInputs, /排队内容|内部工具结果|另一项目的/u);
});

test('the Router can search old public text and page through original messages in any project chat', { timeout: 15_000 }, async t => {
  const find = { query: '移动端验收' };
  const marker = '移动端验收必须覆盖 360px。';
  const original = `${'用户原文。'.repeat(1450)}${marker}保留每一行。\n最后一行。`;
  const { ask, alpha, sessions } = fixture(t, async function* ({ messages }) {
    const results = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content[0].text));
    const round = results.length;
    if (round === 3) {
      assert.equal(results[2].text, original.slice(results[1].nextOffset));
      assert.equal(results[1].text + results[2].text, original);
      assert.equal(results[2].nextOffset, null);
      yield { type: 'text-delta', index: 0, text: marker };
      return;
    }
    const args = round === 0 ? find : round === 1
      ? { conversationId: 'session-old', message: 0 }
      : { conversationId: 'session-old', message: 0, offset: results[1].nextOffset };
    if (round === 0) assert.doesNotMatch(messages[0].content[0].text, /360px/u);
    if (round === 1) {
      assert.deepEqual(results[0].matches.map(match => match.conversationId), ['session-old']);
      assert.match(results[0].matches[0].text, /360px/u);
      assert.equal(results[0].matches[0].message, 0);
    }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `call-${round}`,
      name: 'read_project_history', arguments: JSON.stringify(args) } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  });
  for (let index = 0; index < 7; index++) {
    const id = `session-extra-${index}`;
    alpha.sessionIds.push(id);
    sessions[id] = { cwd: alpha.path, events: [userEvent(`其他话题 ${index}`)] };
  }
  alpha.sessionIds.push('session-old');
  sessions['session-old'] = { cwd: alpha.path, events: [userEvent(original), ...Array.from({ length: 15 }, () => workerEvent('近期回复'))] };
  sessions['session-forged'].events.push(userEvent(marker));
  sessions['session-subagent'].events.push(userEvent(marker));
  assert.equal(await ask('session-a', alpha.path), marker);
});

test('the Router lists project chats by page and refuses direct reads outside their public scope', { timeout: 15_000 }, async t => {
  const { ask, alpha, sessions } = fixture(t, async function* ({ messages }) {
    const tools = messages.filter(message => message.role === 'tool');
    const results = tools.map(message => JSON.parse(message.content[0].text));
    if (results.length === 5) {
      assert.equal(tools[3].isError, true);
      assert.deepEqual(results[4].conversations.map(entry => entry.conversationId), ['session-project-3', 'session-project-4', 'session-project-5']);
      assert.equal(results[4].total, 9);
      assert.equal(results[4].nextOffset, null);
      yield { type: 'text-delta', index: 0, text: '范围正确' };
      return;
    }
    const inputs = results.length === 0 ? [{}, { conversationId: 'session-other' }, { conversationId: 'session-archived' }]
      : [{ conversationId: 'session-subagent' }, { offset: results[0].nextOffset }];
    if (results.length) {
      assert.equal(results[0].nextOffset, 6);
      assert.equal(results[0].total, 9);
      assert.equal(results[0].conversations[0].title, '主页设计');
      assert.deepEqual(results[0].conversations.map(entry => entry.conversationId),
        ['session-a', 'session-b', 'session-archived', 'session-project-0', 'session-project-1', 'session-project-2']);
      assert.ok(tools[1].isError);
      assert.match(JSON.stringify(results[2]), /Archived session text/u);
    }
    for (const [index, args] of inputs.entries()) {
      yield { type: 'block-end', index, block: { type: 'tool-call', id: `call-${results.length}-${index}`,
        name: 'read_project_history', arguments: JSON.stringify(args) } };
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  });
  sessions['session-a'].title = '主页设计';
  for (const id of ['session-empty', 'session-other-draft']) {
    alpha.sessionIds.push(id);
    sessions[id] = { cwd: alpha.path, blank: true, events: [] };
  }
  for (let index = 0; index < 6; index++) {
    const id = `session-project-${index}`;
    alpha.sessionIds.push(id);
    sessions[id] = { cwd: alpha.path, events: [userEvent(`其他话题 ${index}`)] };
  }
  assert.equal(await ask('session-a', alpha.path), '范围正确');
});

test('cancelling a project query aborts only its model request', { timeout: 15_000 }, async t => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const { ask, children, alpha } = fixture(t, async function* ({ signal, messages }) {
    if (JSON.parse(messages[0].content[0].text).currentConversationId === 'session-a') {
      started.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      aborted.resolve();
      return;
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '项目答复' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const controller = new AbortController();
  const pending = ask('session-a', alpha.path, controller.signal);
  await started.promise;
  assert.equal(await ask('session-b', alpha.path), '项目答复');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await aborted.promise;
  assert.equal(children.length, 1);
  assert.equal(await ask('session-b', alpha.path), '项目答复');
});

test('the workspace and chat assistants can check the current board independently of execution status', async t => {
  const reads = [];
  const { router, calls, ask, alpha } = fixture(t, async function* ({ messages }) {
    if (messages.length === 1) {
      for (const [index, name] of ['read_project_ledger', 'update_project_ledger'].entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'block-end', index, block: { type: 'tool-call', id: 'call-' + index, name,
          arguments: JSON.stringify({ overview: true }) } };
      }
      yield { type: 'finish', reason: { kind: 'tool_calls' } };
      return;
    }
    yield { type: 'text-delta', index: 0, text: '首页待验收' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, (workspaceId, ids, input) => {
    reads.push({ workspaceId, ids, input });
    return { enabled: true, summary: { byStatus: { in_review: 1 } } };
  });
  const activity = [];
  await router.answer({ workspaceId: alpha.id, question: '首页通过验收了吗？', onActivity: event => activity.push(event) });
  alpha.sessionIds = ['session-a'];
  await ask('session-a', alpha.path);
  assert.deepEqual(calls[0].tools.map(tool => tool.name), ['read_project_history', 'read_project_ledger']);
  assert.match(calls[0].system, /in_review 是已交付待验收/u);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].workspaceId, alpha.id);
  assert.deepEqual(reads[0].input, { overview: true });
  assert.ok(reads[0].ids.has('session-archived') && !reads[0].ids.has('session-other'));
  assert.deepEqual([...reads[1].ids], ['session-a']);
  assert.match(JSON.stringify(calls[1].messages), /in_review/u);
  assert.ok(activity.some(event => event.name === 'read_project_ledger' && event.state === 'completed'));
  assert.ok(activity.some(event => event.name === 'update_project_ledger' && event.state === 'failed'));
});
