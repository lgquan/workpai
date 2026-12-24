import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Session } from '@deepseek-ai/dsh-session-store';
import { testDataService } from '../test/session-fixture.mjs';
import { answerTaskQuestion } from './task-question.mjs';
import { createNativeTaskQuestions } from './native-task-question.mjs';
import { createProjectRouter } from '../project-router.mjs';
import { createWorkspaceProjects } from '../workspace-projects.mjs';

test('task questions retrieve older keyword matches, follow recorded sources, and limit clickable references', async () => {
  const tasks = Array.from({ length: 22 }, (_, index) => ({ id: `recent-${index}`, title: '普通任务' }));
  tasks.push({ id: 'first', title: '交付 PDF', result: '已交付 PDF' },
    { id: 'follow-up', title: '渲染图片', result: '已补发 PNG', sourceTaskId: 'first' });
  let calls = 0;
  const answer = await answerTaskQuestion({ question: '哪次把文档的预览单独发了一遍？', tasks,
    readProjects() { assert.fail('A task lookup does not need project details'); },
    async generate(_system, input) {
      if (++calls === 1) return '```json\n{"keywords":["ＰＮＧ"],"project":false}\n```';
      assert.deepEqual(input.taskRecords.slice(0, 2).map(task => task.id), ['follow-up', 'first']);
      assert.equal(input.taskRecords[1].result, '已交付 PDF');
      assert.ok(input.taskRecords.length < tasks.length);
      return JSON.stringify({ answer: '交付 PDF 后补发了图片。', taskIds: ['first', 'unknown', 'first', 'follow-up'] });
    },
  });
  assert.deepEqual(answer.references, [{ id: 'first', title: '交付 PDF' }, { id: 'follow-up', title: '渲染图片' }]);
});

function assistantContext(dataRoot) {
  const workspaces = new Map(['remove', 'keep', 'missed'].map(id => [id, { id, path: join(dataRoot, id) }]));
  const agents = new Map();
  const projections = new Map([['workpai-task-question-previous', 'old question'], ['session-claude', 'keep']]);
  const projectionCache = { async write({ id }) { projections.set(id, 'checkpoint'); } };
  const ctx = {
    workspaceRegistry: { get: id => workspaces.get(id), list: () => [...workspaces.values()] },
    storageDomain: {
      async open() { return { table: () => new Map() }; },
      get: name => name === 'session_projcache' ? { table: () => projections } : undefined,
    },
    get: name => name === 'sessionProjectionCache' ? projectionCache : undefined,
    agentDefaultModel: { currentSelection: () => ({ provider: 'fixture', model: 'fixture' }) },
    sessionData: testDataService,
    sessions: {
      prepare: (data, options) => Session.fromData(data, options),
      enter() { return () => {}; },
      announce(session) { void projectionCache.write(session); },
    },
    agents: { enter(agent) { agents.set(agent.id, agent); return () => agents.delete(agent.id); } },
    logger: { warn: error => assert.fail(error) },
    emit() {},
  };
  return { ctx, agents, workspaces, projections };
}

async function submitPrompt(native, sessionId, requestId, text) {
  const method = 'session/prompt';
  const response = await native.handleRequest(new Request(`http://localhost/api/${method}`, {
    method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method,
      payload: { args: { request: { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] } } } }),
  }));
  return (await response.json()).result;
}

test('project assistant preserves disjoint DSH cache counts across storage and replay', { timeout: 15_000 }, async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-assistant-usage-'));
  const historyPath = join(dataRoot, 'project-assistant', 'history.sqlite');
  const { ctx, agents } = assistantContext(dataRoot);
  const sample = { inputTokens: 12, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 4, reasoningTokens: 3 };
  ctx.llm = { async *stream() {
    yield { type: 'text-delta', index: 0, text: '回答内容' };
    yield { type: 'usage', usage: sample };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } };
  const workers = { projectWorkerWorkspace: () => true, listTasks: () => [] };
  const router = createProjectRouter(ctx, workers);
  const open = () => createNativeTaskQuestions(ctx, workers, undefined, undefined, dataRoot, router);
  let native = open();
  t.after(async () => {
    native.close();
    await router.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  // Old rows lack a format marker. Preserve their existing interpretation and stored values.
  const previous = JSON.stringify({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, complete: true });
  {
    using db = new DatabaseSync(historyPath);
    db.prepare(`INSERT INTO task_question_turns
      (conversationId, requestId, question, askedAt, status, answer, answeredAt, usage)
      VALUES ('workspace:keep', 'old', 'old', '2026-01-01T00:00:00Z', 'completed', 'done', '2026-01-01T00:00:01Z', ?)`).run(previous);
  }
  const session = async () => (await native.prepareProject('keep', t.signal)).sessionId;
  const usage = id => agents.get(id).session.snapshotEvents().filter(event => event.type === 'assistant/attempt')
    .map(event => event.data.stream[0].chunk.usage);
  const id = await session();
  assert.equal((await submitPrompt(native, id, 'next', '查进度')).ok, true);
  await agents.get(id).whenIdle();
  const expected = [
    { inputTokens: 8, outputTokens: 5, cacheReadTokens: 2, totalTokens: 15 },
    { ...sample, totalTokens: 27 },
  ];
  assert.deepEqual(usage(id), expected);
  native.close();
  native = open();
  assert.deepEqual(usage(await session()), expected);
  using db = new DatabaseSync(historyPath, { readOnly: true });
  const rows = db.prepare('SELECT usage FROM task_question_turns ORDER BY rowid').all();
  assert.equal(rows[0].usage, previous);
  assert.deepEqual(JSON.parse(rows[1].usage), { ...sample, inputTokens: 20, requests: 1, complete: true });
});

test('removing a workspace clears its assistant records, cancels requests and recovers missed cleanup', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-project-assistant-'));
  const historyPath = join(dataRoot, 'project-assistant', 'history.sqlite');
  const legacyPath = join(dataRoot, 'task-questions.sqlite');
  const { ctx, agents, workspaces, projections } = assistantContext(dataRoot);
  const pending = Promise.withResolvers();
  let requestSignal;
  const router = { async answer({ question, signal, workspaceId, onActivity }) {
    if (question === '仍在回答') {
      requestSignal = signal;
      pending.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    }
    if (workspaceId === 'keep') {
      onActivity({ type: 'model', round: 0, active: true, reasoning: '先查验收条件。' });
      onActivity({ type: 'model', round: 0, active: false, reasoning: '先查验收条件。' });
      const tool = { type: 'tool', round: 0, id: 0, name: 'read_project_history', args: { query: '验收' } };
      onActivity({ ...tool, state: 'running' });
      onActivity({ ...tool, state: 'completed', text: '验收原话' });
      onActivity({ type: 'model', round: 1, active: false, reasoning: '' });
    }
    return '回答内容';
  } };
  const open = () => createNativeTaskQuestions(ctx, { projectWorkerWorkspace: () => true }, undefined, undefined, dataRoot, router);
  let native = open();
  const projects = await createWorkspaceProjects(ctx, () => native.reconcileProjects());
  t.after(async () => {
    await projects.close();
    native.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const session = async id => (await native.prepareProject(id, signal)).sessionId;
  const submit = (sessionId, requestId, text) => submitPrompt(native, sessionId, requestId, text);
  async function removeProject(id, allowed = true) {
    const pathname = '/api/workspace/delete';
    const request = new Request(`http://localhost${pathname}`, {
      method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'workspace/delete',
        payload: { args: { request: { workspaceId: id } } } }),
    });
    await projects.handle(request, pathname, async () => Response.json({ result: { ok: allowed && workspaces.delete(id) } }));
  }
  function storedOwners() {
    using db = new DatabaseSync(historyPath, { readOnly: true });
    return db.prepare('SELECT conversationId FROM task_question_turns ORDER BY rowid').all().map(row => row.conversationId);
  }

  await native.removeStaleProjections();
  const remove = await session('remove');
  const keep = await session('keep');
  const missed = await session('missed');
  assert.deepEqual([...projections.keys()], ['session-claude']);
  for (const id of [remove, keep, missed]) {
    assert.equal((await submit(id, 'record', '保存的问题')).ok, true);
    await agents.get(id).whenIdle();
  }
  await removeProject('remove', false);
  native.deleteConversation('session-claude');
  assert.deepEqual(storedOwners(), ['workspace:remove', 'workspace:keep', 'workspace:missed']);

  assert.equal((await submit(remove, 'pending', '仍在回答')).ok, true);
  await pending.promise;
  const settled = agents.get(remove).whenIdle();
  await removeProject('remove');
  await settled;
  assert.equal(requestSignal.aborted, true);
  assert.equal(agents.has(remove), false);
  assert.equal((await submit(remove, 'late', '再次打开')).ok, false);
  assert.deepEqual(storedOwners(), ['workspace:keep', 'workspace:missed']);

  const oldPath = workspaces.get('missed').path;
  workspaces.delete('missed');
  workspaces.set('replacement', { id: 'replacement', path: oldPath });
  native.close();
  await rename(historyPath, legacyPath);
  // Simulate a legacy process that exits with a committed answer still in its WAL.
  const writer = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    db.prepare('UPDATE task_question_turns SET answer = ? WHERE conversationId = ?').run('退出前保存的回答', 'workspace:keep');
    process.exit(0);
  `, legacyPath], { encoding: 'utf8' });
  assert.equal(writer.status, 0, writer.stderr);
  await access(legacyPath + '-wal');
  native = open();
  await assert.rejects(access(legacyPath), { code: 'ENOENT' });
  await assert.rejects(access(legacyPath + '-wal'), { code: 'ENOENT' });
  native.reconcileProjects();
  const restored = await session('keep');
  const restoredEvents = agents.get(restored).session.snapshotEvents();
  assert.ok(restoredEvents.some(event => event.type === 'assistant/message' && JSON.stringify(event.data).includes('退出前保存的回答')));
  assert.deepEqual(restoredEvents.filter(event => event.type === 'assistant/message')
    .flatMap(event => event.data.message.content).filter(block => block.type === 'reasoning'),
  [{ type: 'reasoning', text: '先查验收条件。' }]);
  const [call] = restoredEvents.filter(event => event.type === 'tool/call');
  const [result] = restoredEvents.filter(event => event.type === 'tool/result');
  assert.equal(call.data.name, 'read_project_history');
  assert.deepEqual(JSON.parse(call.data.arguments), { query: '验收' });
  assert.match(JSON.stringify(result.data), /验收原话/u);
  assert.equal(result.data.turn, call.data.turn);
  assert.equal(result.data.step, call.data.step);
  const replacement = await session('replacement');
  assert.equal(agents.get(replacement).session.snapshotEvents().some(event => event.type === 'user/message'), false);
  assert.deepEqual(storedOwners(), ['workspace:keep']);
});
