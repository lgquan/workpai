import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isJsonValue } from '@deepseek-ai/dsh-util-values';
import { searchTokens } from '../../src/official/search-text.mjs';
import { openMemoryStore } from '../memory/store.mjs';
import { createWorkspaceMemory } from '../memory/index.mjs';
import { createGlobalMemory } from '../memory/global/index.mjs';
import { createProjectTasks } from '../project-tasks/index.mjs';
import { createGlobalRouter, globalRouterId } from './index.mjs';

async function fixture(t, { followed } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-marina-progress-'));
  const workspaces = ['a', 'b', 'c'].map(id => ({ id, path: join(root, id), title: '网站', sessionIds: [id + '-chat'] }));
  workspaces[0].sessionIds.push('archived', 'child', 'foreign', 'hidden');
  const rows = workspaces.flatMap(workspace => workspace.sessionIds.map(sessionId => ({ sessionId,
    cwd: sessionId === 'foreign' ? root : workspace.path, origin: sessionId === 'child' ? 'subagent' : undefined,
    projections: { values: { title: sessionId.endsWith('-chat') ? '官网' : sessionId === 'archived' ? '已归档' : '不可见' } }, updatedAt: 1780000000000,
  })));
  const get = id => workspaces.find(item => item.id === id);
  const archived = ['archived'];
  const listeners = new Map();
  const ctx = {
    storageDomain: { open: async () => ({ table: name => {
      if (name !== 'watches' || !followed) return new Map();
      const { id, path, sessionIds } = get(followed);
      return { get: () => [{ workspaceId: id, directory: path, conversationId: sessionIds[0],
        origin: globalRouterId, destination: 'desktop', runId: 'pending' }], async put() {} };
    } }) },
    workspaceRegistry: { list: () => workspaces, get, archivedSessionIds: archived },
    sessionController: { list: async () => ({ items: rows }) },
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name); },
    agents: { get: () => undefined }, logger: { warn() {} },
  };
  const memory = createGlobalMemory(root, { tokenize: searchTokens, runner: {} });
  const histories = new Map();
  const isStandalone = workspace => workspace?.temporary === true;
  const projects = createWorkspaceMemory(root, {
    isStandalone,
    workspaceRegistry: ctx.workspaceRegistry,
    sessionQuery: { async observeSession(id) {
      return { header: rows.find(row => row.sessionId === id), events: [], [Symbol.dispose]() {} };
    } },
    tokenize: searchTokens, isProjectSession: () => true,
    readHistory(id) { return { entries: histories.get(id) ?? [], complete: true }; },
  });
  projects.setShared('a', 'hidden', false);
  const ledger = createProjectTasks(root, { accessibleConversationIds: projects.accessibleConversationIds,
    authorizeSession: async () => true, workspaceFor: projects.workspaceFor });
  const services = {
    isStandalone, pendingProjectRuns: () => [],
    ...(followed && { followups: {}, projectRun: () => ({ status: 'running', phase: 'model' }) }),
    readLedger: ledger.readForAssistant, sessionTasks: ledger.sessionTasks,
    projectActivity: path => path === get('a')?.path ? ['child', 'foreign', 'hidden', 'a-chat'].map(conversationId => ({
      conversationId, title: conversationId === 'a-chat' ? '检查移动端' : '不可见', status: 'running', phase: 'question',
      updatedAt: '2026-12-15T04:00:00Z',
    })) : [],
  };
  const router = await createGlobalRouter(ctx, root, undefined, memory, projects, undefined, undefined, services);
  t.after(async () => {
    await router.close();
    await memory.close();
    await projects.close();
    ledger.close();
    await rm(root, { recursive: true, force: true });
  });
  const tools = new Map();
  const create = id => listeners.get('agent/created')({ agent: { id, session: { id, seq: 8 }, ctx: {
    systemPrompt: { section() {}, getSectionOrder() {}, suppressRuntimeContext() {}, context() {}, getContextOrder() {} },
    tools: { register: tool => tools.set(tool.name, tool), restrict() {}, setExecutor() {} },
  } } });
  create('a-chat');
  assert.equal(tools.has('read_project_progress'), false);
  assert.equal(tools.has('find_project_sessions'), false);
  assert.equal(tools.has('find_temporary_sessions'), false);
  create(globalRouterId);
  async function find(input, signal = t.signal) {
    const result = await tools.get('find_project_sessions').execute(input, { signal });
    assert.ok(isJsonValue(result));
    return result;
  }
  async function run(input, signal = t.signal) {
    const result = await tools.get('read_project_progress').execute(input, { signal });
    assert.ok(isJsonValue(result), 'DSH requires lossless JSON tool results');
    return result;
  }
  const locate = async (link, sessionId = globalRouterId) => {
    const path = '/api/global-router/project-source';
    return router.handle(new Request('http://localhost' + path, { method: 'POST', body: JSON.stringify({ sessionId, link }) }), path);
  };
  async function temporary(input) {
    const result = await tools.get('find_temporary_sessions').execute(input, { signal: t.signal });
    assert.ok(isJsonValue(result));
    return result;
  }
  return { root, find, temporary, projects, histories, run, locate, ledger, services, workspaces, rows, archived, ctx, memory, listeners, router };
}

test('temporary lists, older search and pending work use separate scopes and bounded evidence', async t => {
  const { temporary, find, projects, services, workspaces, rows, histories, run, locate, archived } = await fixture(t);
  const old = new Date(Date.now() - 45 * 86400000);
  for (let index = 0; index < 50; index++) {
    const id = 'temp-' + index;
    const sessionId = 'chat-' + index;
    const cwd = join(tmpdir(), id);
    workspaces.push({ id, path: cwd, title: '临时目录', sessionIds: [sessionId], temporary: true });
    rows.push({ sessionId, cwd, updatedAt: index < 8 ? Date.now() - index * 1000 : old.valueOf(),
      projections: { values: { title: index === 49 ? '整理发票' : '文档 ' + index } } });
  }
  services.pendingProjectRuns = () => [{ directory: workspaces.at(-1).path, conversationId: 'chat-49',
    title: '待答复', phase: 'question', runId: 'run', updatedAt: old.toISOString() }];
  const read = t.mock.method(projects, 'discoveryRecords');
  const page = await temporary({});
  assert.equal(page.matches.length, 6);
  assert.equal(read.mock.callCount(), 6);
  const more = await temporary({ offset: page.nextOffset });
  assert.deepEqual(more.matches.map(row => row.conversationId), ['chat-6', 'chat-7', 'chat-49']);
  assert.equal((await run({})).total, 3);
  assert.deepEqual((await find({ query: '发票' })).matches, []);
  const [match] = (await temporary({ query: '发票' })).matches;
  assert.equal(match.conversationId, 'chat-49');
  assert.deepEqual(await (await locate(match.link)).json(), { conversationId: 'chat-49' });
  assert.equal((await temporary({ active: true })).matches[0].workers[0].phase, 'question');
  const day = new Date(old.valueOf() - old.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  assert.equal((await temporary({ from: day, to: day, query: '发票' })).matches.length, 1);
  histories.set('chat-49', [{ id: 'u', type: 'user', text: '核对雪松订单', at: old.toISOString() }]);
  const originals = [];
  let offset = 0;
  do {
    const page = await temporary({ query: '雪松订单', originals: true, from: day, to: day, offset });
    originals.push(...page.matches);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(originals.length, 1);
  assert.equal(originals[0].evidence.role, 'user');
  services.projectActivityAt = id => id === 'chat-49' ? Date.now() + 1 : undefined;
  assert.equal((await temporary({})).matches[0].conversationId, 'chat-49');
  const progress = (await run({ workspaceId: match.workspaceId })).projects[0];
  assert.equal(progress.temporary, true);
  assert.equal(progress.board, undefined);
  archived.push('chat-49');
  assert.equal((await locate(match.link)).status, 200);
  projects.setShared(match.workspaceId, 'chat-49', false);
  assert.equal((await locate(match.link)).status, 409);
});

test('normal temporary search skips old unsummarized content until history or dates are explicit', async t => {
  const { ctx, projects, workspaces, rows, temporary, histories } = await fixture(t);
  const now = Date.now();
  const day = 86400000;
  t.mock.method(Date, 'now', () => now);
  workspaces[1].temporary = true;
  const row = rows.find(item => item.sessionId === 'b-chat');
  row.updatedAt = now - 7 * day;
  assert.equal((await temporary({})).matches.length, 1);
  row.updatedAt--;
  assert.deepEqual((await temporary({})).matches, []);
  row.updatedAt = now - 30 * day;
  assert.equal((await temporary({ query: '官网' })).matches.length, 1);
  row.updatedAt--;
  projects.setEnabled('b', 'b-chat', true);
  const read = t.mock.method(projects, 'discoveryRecords');
  const originals = t.mock.method(projects, 'discoveryMessages');
  assert.deepEqual((await temporary({ query: '官网' })).matches, []);
  row.updatedAt = now - 365 * day;
  const date = new Date(row.updatedAt);
  histories.set('b-chat', [{ id: 'u', type: 'user', text: '批量改名', at: date.toISOString() }]);
  assert.deepEqual((await temporary({ query: '批量改名', originals: true })).matches, []);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(originals.mock.callCount(), 0);
  const historical = await temporary({ query: '批量改名', originals: true, history: true });
  assert.equal(historical.matches[0].evidence.role, 'user');
  const localDay = new Date(row.updatedAt - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  assert.equal((await temporary({ from: localDay, to: localDay })).matches.length, 1);
  assert.equal((await temporary({ query: '官网', history: true })).matches.length, 1);
  ctx.workspaceRegistry.pinnedSessionIds = ['b-chat'];
  assert.equal((await temporary({})).matches[0].pinned, true);
  assert.equal((await temporary({ query: '官网' })).matches.length, 1);
  assert.deepEqual((await temporary({ from: '2099-01-01' })).matches, []);
  ctx.workspaceRegistry.pinnedSessionIds = [];
  assert.deepEqual((await temporary({ query: '官网' })).matches, []);
});

test('restored subscriptions keep a dormant temporary chat discoverable until delivery', async t => {
  const { workspaces, temporary, rows } = await fixture(t, { followed: 'b' });
  workspaces[1].temporary = true;
  rows.find(row => row.sessionId === 'b-chat').updatedAt = Date.now() - 365 * 86400000;
  assert.equal((await temporary({})).matches[0].following, true);
  assert.equal((await temporary({ query: '官网' })).matches[0].conversationId, 'b-chat');
  assert.deepEqual((await temporary({ active: true })).matches, []);
});

test('a temporary chat can be found through an older summary with verified source messages', async t => {
  const { root, workspaces, histories, projects, temporary, find, rows } = await fixture(t);
  rows.find(row => row.sessionId === 'b-chat').updatedAt = Date.now() - 365 * 86400000;
  workspaces[1].temporary = true;
  const at = '2025-01-01T00:00:00Z';
  histories.set('b-chat', [{ id: 'source', type: 'user', text: '整理雪松清单', at }]);
  projects.setEnabled('b', 'b-chat', true);
  const database = openMemoryStore(root, searchTokens);
  try {
    assert.ok(database.organize.commit('b', ['turn'], {
      id: 'segment', conversationId: 'b-chat', startedAt: at, finishedAt: at, recordedAt: at,
      dependencies: ['b-chat'], sourceRefs: [{ conversationId: 'b-chat', messageId: 'source' }],
      title: '采购', summary: '整理雪松清单', tags: [], items: [],
    }, { at: Date.parse(at) }, 'batch'));
  } finally { database.close(); }
  projects.setEnabled('b', 'b-chat', false);
  assert.deepEqual((await temporary({})).matches, []);
  assert.equal((await temporary({ query: '官网' })).matches.length, 1);
  assert.equal((await temporary({ query: '雪松清单', originals: true })).matches.length, 1);
  const [match] = (await temporary({ query: '雪松清单' })).matches;
  assert.equal(match.conversationId, 'b-chat');
  assert.equal(match.evidence.kind, 'segment');
  assert.deepEqual((await find({ query: '雪松清单' })).matches, []);
});

test('Marina reads live activity and current task evidence, disambiguates same-name chats and rechecks links', async t => {
  const { run, locate, ledger, rows, archived, projects, memory, listeners, router } = await fixture(t);
  await ledger.command('a-chat', { action: 'createTask', requestId: 'a', fields: { title: '发布', status: 'blocked', blocker: '缺少域名' } });
  await ledger.command('b-chat', { action: 'configure', enabled: true });
  const { task } = await ledger.command('b-chat', { action: 'createTask', requestId: 'b',
    fields: { title: '首页', status: 'in_review', acceptance: ['真机验证'] },
    evidence: [{ kind: 'message', source: { conversationId: 'b-chat', messageId: 'user:delivery' } }] },
  { actor: 'worker', turn: 'delivery' });
  const overview = await run({});
  const [a, b, c] = overview.projects;
  assert.equal(a.workers.items[0].phase, 'question');
  assert.equal(a.workers.total, 1);
  assert.equal(a.board.blocked[0].actor, 'user');
  assert.equal(b.board.inReview[0].actor, 'worker');
  assert.equal(b.board.summary.completed, 0);
  assert.equal(c.board.enabled, false);
  assert.equal(c.board.summary.total, 0);
  assert.doesNotMatch(JSON.stringify(overview), /不可见/u);
  assert.equal((await run({ status: 'blocked' })).projects[0].board.tasks[0].blocker, '缺少域名');
  const detail = (await run({ workspaceId: 'b', taskId: task.id })).projects[0].board.task;
  assert.deepEqual(detail.acceptance, ['真机验证']);
  assert.equal(detail.sources[0].messageId, 'user:delivery');
  assert.equal((await run({ workspaceId: 'a', taskId: task.id })).projects[0].board.task, null);
  const results = (await run({ query: '官网' })).projects;
  assert.notEqual(results[0].directory, results[1].directory);
  const links = results.map(result => result.conversations.items[0].link);
  assert.equal(new Set(links).size, 3);
  assert.equal(links[1], detail.sources[0].source.link);
  assert.deepEqual(await (await locate(links[1])).json(), { conversationId: 'b-chat' });
  assert.equal((await locate(links[0], 'a-chat')).status, 409);
  assert.equal((await locate('workpai://session/00000000000000000000')).status, 404);
  assert.equal((await run({ workspaceId: 'a', conversationId: 'child' })).projects[0].conversation, null);
  assert.equal((await run({ workspaceId: 'b', conversationId: 'b-chat' })).projects[0].conversation.link, links[1]);
  assert.ok(memory.projectUses(globalRouterId).every(row => row.kind === 'progress'));
  const stream = listeners.get('llm/stream')({ sessionId: globalRouterId }, async function* () { yield 'ok'; });
  assert.equal((await stream.next()).value, 'ok');
  rows.find(row => row.sessionId === 'b-chat').cwd = 'unregistered';
  assert.equal((await locate(links[1])).status, 404);
  archived.push('a-chat');
  assert.equal((await locate(links[0])).status, 200);
  assert.equal((await run({ workspaceId: 'a' })).projects[0].board.blocked[0].actor, 'user');
  projects.setShared('a', 'a-chat', false);
  assert.equal((await locate(links[0])).status, 409);
  assert.equal(router.acceptsInput(globalRouterId), false);
});

test('progress pages are bounded, isolate failures and respect removal during an in-flight lookup', async t => {
  const { run, workspaces, ledger, ctx, services, memory } = await fixture(t);
  await assert.rejects(run({ action: 'configure', enabled: true }));
  await assert.rejects(run({ taskId: 'missing' }));
  await assert.rejects(run({}, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(memory.projectUses(globalRouterId), []);
  for (let i = 0; i < 12; i++) await ledger.command('a-chat', { action: 'createTask', requestId: String(i),
    fields: { title: '首页 ' + i, status: 'blocked' } });
  for (const id of ['d', 'e', 'f']) workspaces.push({ id, path: join(tmpdir(), id), sessionIds: [] });
  services.readLedger = (id, ...args) => {
    if (id === 'b') throw new Error('private path');
    return ledger.readForAssistant(id, ...args);
  };
  const first = await run({ query: '首页' });
  assert.equal(first.nextOffset, 5);
  assert.equal((await run({ query: '首页', offset: first.nextOffset })).projects[0].workspaceId, 'f');
  assert.deepEqual(first.projects[1].board, { unavailable: true });
  const tasks = first.projects[0].board;
  assert.equal(tasks.nextOffset, 3);
  const more = (await run({ query: '首页', workspaceId: 'a', offset: tasks.nextOffset })).projects[0].board;
  assert.equal(more.nextOffset, 11);
  const last = (await run({ query: '首页', workspaceId: 'a', offset: more.nextOffset })).projects[0].board;
  assert.equal(last.nextOffset, null);
  assert.equal(new Set([...tasks.tasks, ...more.tasks, ...last.tasks].map(item => item.id)).size, 12);
  ctx.sessionController.list = async () => { workspaces.pop(); return { items: [] }; };
  await assert.rejects(run({ workspaceId: 'f' }), /项目范围已变化/u);
});

test('Marina ranks same-name sessions by topic, distinguishes project-only hints and follows the current task source', async t => {
  const { find, locate, ledger, services, workspaces } = await fixture(t);
  workspaces[0].title = '测试123';
  workspaces[0].sessionIds = ['a-chat'];
  await ledger.command('b-chat', { action: 'createTask', requestId: 'b', fields: { title: '下载页面设计' } });
  await ledger.command('a-chat', { action: 'createTask', requestId: 'a', fields: { title: '解决流空闲超时',
    progress: '300 秒时触发超时', tags: ['DeepSeek'] } });
  const { matches, profiles, partial } = await find({ query: '五分钟卡住' });
  assert.equal(partial, false);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].evidence.actor, 'user');
  assert.deepEqual(profiles[0].topics, ['DeepSeek']);
  assert.deepEqual(await (await locate(matches[0].link)).json(), { conversationId: 'a-chat' });
  const alternatives = await find({ query: '官网', keywords: ['下载'] });
  assert.equal(alternatives.matches[0].conversationId, 'b-chat');
  assert.equal(alternatives.matches.length, 3);
  const byProject = await find({ query: '测试123' });
  assert.equal(byProject.matches[0].projectOnly, true);
  assert.equal((await find({ workspaceId: 'a' })).matches.length, 1);
  services.sessionTasks = () => { throw new Error('unavailable'); };
  assert.equal((await find({ query: '官网' })).partial, true);
});

test('Marina searches bounded original pages on demand and rejects stale or out-of-scope messages', async t => {
  const { find, histories, workspaces, rows, memory, projects, locate, listeners } = await fixture(t);
  await assert.rejects(find({ originals: true }));
  await assert.rejects(find({ query: 'hello', originals: true }, AbortSignal.abort()), { name: 'AbortError' });
  const message = { id: 'first', type: 'user', at: '2026-12-01T02:00:00Z', text: '旧消息里的雪松计划' };
  for (const id of ['child', 'foreign', 'hidden']) histories.set(id, [message]);
  histories.set('a-chat', [{ ...message, partial: true }, { ...message, inherited: true }, { ...message, type: 'tool' }]);
  for (let i = 0; i < 10; i++) {
    const sessionId = 'more-' + i;
    workspaces[2].sessionIds.push(sessionId);
    rows.push({ sessionId, cwd: workspaces[2].path });
  }
  histories.set('more-9', [{ ...message, text: '前'.repeat(1800) + message.text + '后'.repeat(700) }]);
  const query = '雪松计划';
  assert.deepEqual((await find({ query })).matches, []);
  const first = await find({ originals: true, query });
  assert.deepEqual(first.matches, []);
  assert.equal(first.nextOffset, 12);
  assert.deepEqual(memory.projectUses(globalRouterId), []);
  const last = await find({ originals: true, query, offset: first.nextOffset });
  assert.equal(last.nextOffset, null);
  const [hit] = last.matches;
  assert.equal(hit.evidence.role, 'user');
  assert.match(hit.evidence.text, /雪松计划/u);
  assert.ok(hit.evidence.text.length < 270);
  assert.deepEqual(await (await locate(hit.link)).json(), { conversationId: 'more-9' });
  const refs = memory.projectUses(globalRouterId).filter(row => row.kind === 'message');
  assert.equal(refs.length, 1);
  assert.ok(await projects.verifyGlobalReferences(refs));
  histories.set('more-9', [{ ...message, text: '已经改动' }]);
  assert.equal(await projects.verifyGlobalReferences(refs), false);
  const stream = listeners.get('llm/stream')({ sessionId: globalRouterId }, async function* () { yield 'unexpected'; });
  await assert.rejects(stream.next(), /范围已变化/u);
});

test('project aliases point to a workspace while old decisions identify the exact conversation', async t => {
  const { root, find, projects, histories, locate, memory, archived, workspaces, rows } = await fixture(t);
  const workspace = workspaces[1];
  workspace.sessionIds.push('second');
  rows.push({ sessionId: 'second', cwd: workspace.path, projections: { values: { title: '官网' } } });
  histories.set('b-chat', [{ id: 'u', type: 'user', text: '保留离线版', at: '2026-12-11T01:00:00Z' }]);
  await projects.writeDecision('b', { title: '发行策略', body: '保留离线版', sourceRefs: [{ conversationId: 'b-chat', messageId: 'u' }] });
  const at = '2026-12-15T00:00:00Z';
  histories.set('second', [{ id: 'msg', type: 'user', text: 'WeHive 的下载链接', at }]);
  projects.setEnabled('b', 'second', true);
  const database = openMemoryStore(root, searchTokens);
  try {
    assert.ok(database.organize.commit('b', ['t'], {
      id: 's', conversationId: 'second', startedAt: at, finishedAt: at, recordedAt: at,
      dependencies: ['second'], sourceRefs: [{ conversationId: 'second', messageId: 'msg' }],
      title: '发布', summary: '修复下载链接', tags: ['官网下载'], items: [],
      project: { purpose: '个人工作助手', aliases: ['WeHive'], technologies: ['Electron'] },
    }, { at: Date.parse(at) }, 'batch'));
  } finally { database.close(); }
  const aliases = await find({ query: 'WeHive' });
  assert.equal(aliases.matches.length, 2);
  assert.ok(aliases.matches.every(match => match.projectOnly));
  assert.equal(aliases.profiles[0].purpose, '个人工作助手');
  const results = await find({ query: '离线版', keywords: ['WeHive'] });
  assert.equal(results.matches[0].conversationId, 'b-chat');
  assert.equal(results.matches[0].evidence.kind, 'decision');
  assert.match(results.matches[1].summary, /下载链接/u);
  assert.ok(memory.projectUses(globalRouterId).some(row => row.kind === 'decision'));
  archived.push('b-chat');
  assert.equal((await locate(results.matches[0].link)).status, 200);
  projects.setShared('b', 'b-chat', false);
  assert.equal((await locate(results.matches[0].link)).status, 409);
});
