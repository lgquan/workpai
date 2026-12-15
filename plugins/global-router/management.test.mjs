import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createProjectDelegation } from '../../src/official/project-delegation.mjs';
import { projectChatEvent } from '../../src/official/project-chat.mjs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createManagement } from './management.mjs';

const target = { workspaceId: 'project', conversationId: 'chat', runId: 'turn' };
async function fixture(t, overrides = {}, workspace = { path: '/project', title: '官网', sessionIds: ['chat'] }) {
  const events = new EventEmitter();
  const tools = new Map();
  const agent = { id: 'marina', session: {}, ctx: { tools: { register: tool => tools.set(tool.name, tool) } } };
  const ctx = {
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
    storageDomain: { open: async () => ({ table: () => ({ get() {}, async put() {} }) }) },
    workspaceRegistry: { get: () => workspace }, logger: console,
  };
  const delivered = [];
  const run = { status: 'running', phase: 'model', title: '首页', questions: [], ...target };
  const management = await createManagement(ctx, {
    projectRun: (_path, _conversation, id) => id === run.runId ? run : undefined,
    followups: { destination: () => 'mobile', send: (...args) => { delivered.push(args); return 'sent'; } }, ...overrides,
  }, { accessibleConversationIds: () => workspace.sessionIds }, { current: () => true, originExists: () => true,
    locate: async () => ({ directory: workspace.path, temporary: workspace.temporary, title: workspace.title }) });
  t.after(() => management.close());
  management.register(agent, () => {});
  const claim = (text, turn = 1, rpcId = 'workpai-wechat-' + turn, attachments = []) => events.emit('agent/inbox/claimed', { agent, turn,
    message: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text }, ...attachments] } });
  const execute = (name, input) => tools.get(name).execute(input, { signal: t.signal });
  return { claim, execute, run, delivered, events, agent, management };
}

test('only a claimed Marina request can subscribe, then the original channel receives the actual result', async t => {
  const { claim, execute, run, delivered, events, agent } = await fixture(t);
  const follow = () => execute('follow_project_run', { ...target, action: 'follow' });
  await assert.rejects(follow, /本次项目指令/u);
  claim('帮我跟进这个任务');
  assert.equal((await follow()).following, true);
  events.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } });
  await assert.rejects(follow, /本次项目指令/u);
  Object.assign(run, { phase: 'completed', status: 'completed', reply: '已写入首页，待验收' });
  events.emit('workpai/project-worker-changed', 'chat');
  await delay(220);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0][0], 'mobile');
  assert.match(delivered[0][1], /已写入首页，待验收/u);
});

test('a delegated temporary chat passes the brief once and reports the result to the original channel', async t => {
  const workspace = { id: 'temp', path: join(process.cwd(), 'Chats', 'example'), temporary: true, sessionIds: [] };
  const submitted = [];
  const model = { provider: 'local', model: 'chosen' };
  const ctx = {
    workspaceRegistry: { get: () => workspace, archivedSessionIds: [] },
    sessionController: {
      async rename({ title }) { workspace.title = title; },
      async resolveAgent(id) {
        const session = { header: { cwd: workspace.path, id }, events: [{ type: projectChatEvent, data: { version: 2 } }] };
        return { agent: { session, model: { select(value) { assert.deepEqual(value, model); } } } };
      },
    },
    sessions: { flush: async () => true }, sessionProjections: { snapshot: () => ({}) }, emit() {},
  };
  const delegation = createProjectDelegation(ctx, {
    workspaceProjects: { isStandalone: row => row.temporary, createDelegatedChat(id) {
      workspace.sessionIds.push(id);
      return workspace;
    } },
    workers: { projectWorkerWorkspace: () => workspace, projectRun() {}, delegateProjectMessage(message) {
      submitted.push(message);
      return { runId: message.id };
    } }, initializeProjectChat: () => true, models: { select: async value => assert.deepEqual(value, model) },
  });
  const run = { status: 'running', phase: 'model', questions: [] };
  const { claim, execute, delivered, events } = await fixture(t, {
    delegation, isStandalone: row => row.temporary, projectRun: () => run,
  }, workspace);
  const attachment = { attachmentId: 'invoice' };
  const text = '开一个临时会话，用 chosen 核对发票';
  claim(text, 1, undefined, [{ type: 'file', attachment }]);
  const submit = input => execute('delegate_project_task', { temporary: true, title: '核对发票', model, ...input });
  await assert.rejects(submit({ directory: '/project' }), /省略/u);
  await assert.rejects(submit({ access: 'full-access' }), /明确/u);
  assert.equal(workspace.sessionIds.length, 0);
  const [result, duplicate] = await Promise.all([submit(), submit()]);
  assert.equal(result.following, true);
  assert.equal(result.modelSaved, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].text, text);
  assert.equal(submitted[0].access, undefined);
  assert.deepEqual(submitted[0].fileAttachments, [attachment]);
  assert.deepEqual(submitted[0].model, model);
  await assert.rejects(submit({ title: '另一个任务' }), /已经交办/u);
  Object.assign(run, { status: 'completed', phase: 'completed', reply: '核对完成' });
  events.emit('workpai/project-worker-changed', result.conversationId);
  await delay(220);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0][0], 'mobile');
  assert.match(delivered[0][1], /临时会话 · 核对发票[\s\S]*核对完成/u);
  claim('继续核对发票，权限设为完全访问', 2);
  const next = await execute('delegate_project_task', { title: '续办', workspaceId: result.workspaceId,
    conversationId: result.conversationId, access: 'full-access' });
  assert.equal(next.temporary, true);
  assert.equal(next.projectPermissionChanged, false);
  assert.equal(submitted[1].access, 'full-access');
  assert.deepEqual(workspace.sessionIds, [result.conversationId]);
});

test('a directory clarification carries the original task only to the next turn on its own channel', async t => {
  const submitted = [];
  const { claim, execute } = await fixture(t, { delegation: { async delegate(_input, request) {
    submitted.push(request.text);
    return { ...target, directory: '/project' };
  } } });
  const delegate = () => execute('delegate_project_task', { directory: '/work/Site', title: '首页', note: '网站', usePreviousRequest: true });
  claim('创建 Site 项目，做首页');
  await execute('hold_project_request', {});
  claim('/work', 2);
  await delegate();
  assert.deepEqual(submitted, ['创建 Site 项目，做首页\n/work']);
  claim('创建另一个项目', 3);
  await execute('hold_project_request', {});
  claim('/other', 4, 'desktop');
  await assert.rejects(delegate, /该来源/u);
  claim('/work', 5);
  await assert.rejects(delegate, /该来源/u);
});

test('Marina keeps the original brief and attachment while choosing a parent across several browser turns', async t => {
  const root = await mkdtemp(join(process.cwd(), 'marina-choice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'QUAN', 'DevCode');
  for (const name of ['A', 'B', 'C', 'QUAN']) await mkdir(join(root, name));
  await mkdir(parent);
  let workspace;
  const submitted = [];
  const ctx = {
    workspaceRegistry: { list: () => workspace ? [workspace] : [], get: () => workspace, archivedSessionIds: [] },
    sessionController: {
      async create({ sessionId }) { workspace.sessionIds.push(sessionId); return { sessionId }; },
      async rename() {},
      async resolveAgent(id) {
        const session = { header: { cwd: workspace.path, id }, events: [{ type: projectChatEvent, data: { version: 2 } }] };
        return { agent: { session } };
      },
    },
    sessionProjections: { snapshot: () => ({}) }, emit() {},
  };
  const delegation = createProjectDelegation(ctx, {
    dataRoot: join(root, 'data'),
    workspaceProjects: { register(input) { workspace = { ...input, id: 'project', sessionIds: [] }; return workspace; } },
    workers: { projectWorkerWorkspace: () => workspace, projectRun() {}, delegateProjectMessage(message) {
      submitted.push(message);
      return { runId: message.id };
    } }, initializeProjectChat: () => true,
  });
  const { claim, execute, management, agent } = await fixture(t, { delegation });
  const attachment = { attachmentId: 'plan' };
  claim('帮我创建 AI-Reader 项目，做阅读器', 1, undefined, [{ type: 'file', attachment }]);
  await execute('hold_project_request', {});
  claim('查看目录 ' + root, 2);
  const page = await execute('browse_filesystem', { action: 'list', path: root });
  assert.equal(page.entries[3].name, 'QUAN');
  assert.equal(management.hasPending(agent.session), true);
  await mkdir(join(root, 'AA'));
  claim('第四个里面呢？', 3);
  await assert.rejects(execute('browse_filesystem', { action: 'list', path: join(root, 'C') }), /编号/u);
  await execute('browse_filesystem', { action: 'list', path: join(root, 'QUAN') });
  assert.equal(workspace, undefined);
  claim('选里面的 DevCode，就放这里', 4);
  const task = { usePreviousRequest: true, directory: join(parent, 'AI-Reader'), title: '阅读器', note: '项目' };
  await assert.rejects(execute('delegate_project_task', { ...task, directory: join(root, 'AI-Reader') }), /父目录/u);
  await assert.rejects(execute('delegate_project_task', { ...task, access: 'full-access' }), /权限/u);
  assert.equal(workspace, undefined);
  await execute('delegate_project_task', task);
  assert.equal(management.hasPending(agent.session), false);
  assert.ok((await stat(task.directory)).isDirectory());
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].cwd, task.directory);
  assert.equal(submitted[0].text, '帮我创建 AI-Reader 项目，做阅读器\n选里面的 DevCode，就放这里');
  assert.deepEqual(submitted[0].fileAttachments, [attachment]);
  await assert.rejects(execute('delegate_project_task', task), /该来源/u);
});

test('a selection is scoped to its displayed page, channel, binding and timeout', async t => {
  let identity = 'mobile';
  const root = process.cwd();
  const delegation = { browse: () => ({ path: root, entries: [] }), delegate() { assert.fail('stale request'); } };
  const { claim, execute } = await fixture(t, { delegation, followups: { destination: () => identity } });
  const task = { directory: join(root, 'Site'), title: '首页', note: '网站', usePreviousRequest: true };
  const delegate = () => execute('delegate_project_task', task);
  let turn = 0;
  async function start() {
    claim('创建 Site', ++turn);
    await execute('hold_project_request', {});
    claim('看看 ' + root, ++turn);
    await execute('browse_filesystem', { action: 'list', path: root });
  }
  await start();
  identity = 'other';
  claim('就放这里', ++turn);
  await assert.rejects(delegate(), /该来源/u);
  await start();
  claim('算了', ++turn);
  await assert.rejects(delegate(), /该来源/u);
  await start();
  claim('取消刚才的请求', ++turn);
  await execute('hold_project_request', { action: 'cancel' });
  claim('就放这里', ++turn);
  await assert.rejects(delegate(), /该来源/u);
  await start();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 16 * 60_000);
  claim('就放这里', ++turn);
  await assert.rejects(delegate(), /该来源/u);
});

test('matching names and questions cannot select an unintended project location', async t => {
  const root = process.cwd();
  const entries = ['A', 'B'].map((name, i) => ({ name: 'DevCode', type: 'directory', number: i + 1, path: join(root, name, 'DevCode') }));
  const selection = [];
  const delegation = {
    browse: () => ({ path: root, entries }),
    async delegate(input, request) {
      selection.push(request.selectedParent);
      return { ...target, directory: input.directory };
    },
  };
  const { claim, execute } = await fixture(t, { delegation });
  let turn = 0;
  for (const reply of ['选 DevCode，就放这里', '选第三个，就放这里', '第四个里面呢？', '选第二个', '就放这里']) {
    claim('在 ' + root + ' 找 DevCode', ++turn);
    await execute('browse_filesystem', { action: 'search', path: root, query: 'DevCode' });
    claim(reply, ++turn);
    await execute('delegate_project_task', { directory: join(root, 'App'), note: '网站', title: '首页' });
  }
  assert.deepEqual(selection, [undefined, undefined, undefined, entries[1].path, root]);
});
