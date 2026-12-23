import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createProjectDelegation } from '../../src/official/project-delegation.mjs';
import { projectChatEvent } from '../../src/official/project-chat.mjs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createManagement } from './management.mjs';

const target = { workspaceId: 'project', conversationId: 'chat', runId: 'turn' };
async function fixture(t, overrides = {}, workspace = { path: '/project', title: '官网', sessionIds: ['chat'] }, table, reportSession = id => id) {
  const events = new EventEmitter();
  const tools = new Map();
  const agent = { id: 'marina', session: {}, ctx: { tools: { register: tool => tools.set(tool.name, tool) } } };
  const ctx = {
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
    storageDomain: { open: async () => ({ table: () => table ?? { get() {}, async put() {} } }) },
    workspaceRegistry: { get: () => workspace, archivedSessionIds: [] }, logger: console,
  };
  const delivered = [];
  const run = { status: 'running', phase: 'model', title: '首页', questions: [], ...target };
  const management = await createManagement(ctx, {
    projectRun: (_path, _conversation, id) => id === run.runId ? run : undefined,
    followups: { destination: () => 'mobile', send: (...args) => { delivered.push(args); return 'sent'; } }, ...overrides,
  }, { accessibleConversationIds: () => workspace.sessionIds }, { current: () => true, reportSession,
    locate: async () => ({ directory: workspace.path, temporary: workspace.temporary, title: workspace.title }) });
  t.after(() => management.close());
  management.register(agent, () => {});
  const claim = (text, turn = 1, rpcId = 'workpai-wechat-' + turn, attachments = []) => events.emit('agent/inbox/claimed', { agent, turn,
    message: { source: { kind: 'user', rpcId }, content: [{ type: 'text', text }, ...attachments] } });
  const execute = (name, input) => tools.get(name).execute(input, { signal: t.signal });
  return { claim, execute, run, delivered, events, agent, management, archived: ctx.workspaceRegistry.archivedSessionIds };
}

test('Marina sends a selected local file only after an explicit request to send it to WeChat', async t => {
  const root = join(process.cwd(), 'Marina Desktop');
  const path = join(root, 'report.pdf');
  const sent = [];
  const delegation = {
    async browse(input) { return { path: root, entries: [{ number: 1, name: 'report.pdf', path, type: 'file', sizeBytes: 7 }] }; },
    async readFile(input, maxBytes, check) { check(); assert.equal(input, path); assert.equal(maxBytes, 24 * 1024 * 1024); return { name: 'report.pdf', bytes: Buffer.from('pdfdata') }; },
  };
  const followups = { destination: () => 'mobile', async sendFile(...args) { sent.push(args); return 'sent'; } };
  const { claim, execute } = await fixture(t, { delegation, desktopPath: root, followups });
  claim('把桌面的 report.pdf 文件发到我微信上', 1);
  const page = await execute('browse_filesystem', { action: 'list', path: 'desktop' });
  assert.equal(page.entries[0].path, path);
  const result = await execute('send_local_file', { path });
  assert.deepEqual(result, { sent: true, name: 'report.pdf', sizeBytes: 7 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'mobile');
  assert.equal(sent[0][1].name, 'report.pdf');
});

test('Marina can locate and directly send a uniquely matched file from the system Downloads folder', async t => {
  const root = join(process.cwd(), 'Marina Downloads');
  const path = join(root, 'report.pdf');
  const sent = [];
  const delegation = {
    async browse(input) {
      assert.equal(input.path, root);
      return { path: root, entries: [{ number: 1, name: 'report.pdf', path, type: 'file', sizeBytes: 7 }] };
    },
    async readFile(input, maxBytes, check) {
      check();
      assert.equal(input, path);
      assert.equal(maxBytes, 24 * 1024 * 1024);
      return { name: 'report.pdf', bytes: Buffer.from('pdfdata') };
    },
  };
  const followups = { destination: () => 'mobile', async sendFile(...args) { sent.push(args); return 'sent'; } };
  const { execute, claim } = await fixture(t, { delegation, systemPaths: { downloads: root }, followups });
  claim('把下载目录里的 report.pdf 发到我微信上');
  await execute('browse_filesystem', { action: 'search', path: 'downloads', type: 'file', query: 'report.pdf' });
  const result = await execute('send_local_file', { path: '1' });
  assert.deepEqual(result, { sent: true, name: 'report.pdf', sizeBytes: 7 });
  assert.equal(sent.length, 1);
});

test('Marina asks which path to use when the current results contain duplicate file names', async t => {
  const root = join(process.cwd(), 'Marina Downloads');
  const firstPath = join(root, 'report.pdf');
  const secondPath = join(root, 'Archive', 'report.pdf');
  let sends = 0;
  const delegation = {
    async browse() {
      return { path: root, entries: [
        { number: 1, name: 'report.pdf', path: firstPath, type: 'file' },
        { number: 2, name: 'report.pdf', path: secondPath, type: 'file' },
      ] };
    },
    async readFile() { return { name: 'report.pdf', bytes: Buffer.from('file') }; },
  };
  const followups = { destination: () => 'mobile', async sendFile() { sends++; return 'sent'; } };
  const { claim, execute } = await fixture(t, { delegation, systemPaths: { downloads: root }, followups });
  claim('把下载目录里的 report.pdf 发到我微信上');
  await execute('browse_filesystem', { action: 'search', path: 'downloads', type: 'file', query: 'report.pdf' });
  await assert.rejects(execute('send_local_file', { path: '1' }), /多个同名文件/u);
  assert.equal(sends, 0);
});

test('Marina can finish sending a selected file after the tool turn ends during media preparation', async t => {
  const root = join(process.cwd(), 'Desktop');
  const path = join(root, 'report.pdf');
  let sent = false;
  const delegation = {
    async browse() { return { path: root, entries: [{ number: 1, name: 'report.pdf', path, type: 'file' }] }; },
    async readFile(_path, _maxBytes, check) { check(); return { name: 'report.pdf', bytes: Buffer.from('file') }; },
  };
  let events;
  const followups = { destination: () => 'mobile', async sendFile(_destination, _file, _key, check) {
    events.emit('session/event', session, { type: 'turn/end', data: { turn: 1 } });
    assert.equal(check(), true);
    sent = true;
    return 'sent';
  } };
  const { claim, execute, events: eventBus, agent } = await fixture(t, { desktopPath: root, delegation, followups });
  events = eventBus;
  const session = agent.session;
  claim('把桌面的 report.pdf 文件发到我微信', 1);
  await execute('browse_filesystem', { action: 'list', path: 'desktop' });
  const result = await execute('send_local_file', { path: '1' });
  assert.equal(result.sent, true);
  assert.equal(sent, true);
});

test('Marina can refresh an indexed desktop file selection after an app restart', async t => {
  const desktopPath = join(process.cwd(), 'Desktop');
  const filePath = join(desktopPath, 'photo.jpg');
  let browsedPath;
  let sentPath;
  const delegation = {
    async browse(input) {
      browsedPath = input.path;
      return { path: desktopPath, entries: [{ number: 13, name: 'photo.jpg', path: filePath, type: 'file' }] };
    },
    async readFile(path) { return { name: 'photo.jpg', bytes: Buffer.from('image') }; },
  };
  const followups = { destination: () => 'mobile', async sendFile(_destination, file) { sentPath = file.name; return 'sent'; } };
  const { claim, execute } = await fixture(t, { desktopPath, delegation, followups });
  claim('把第 13 张图发到我的微信', 1);
  const page = await execute('browse_filesystem', { action: 'list', path: 'desktop' });
  assert.equal(browsedPath, desktopPath);
  assert.equal(page.entries[0].number, 13);
  const result = await execute('send_local_file', { path: '13' });
  assert.equal(result.sent, true);
  assert.equal(sentPath, 'photo.jpg');
  const escapedPath = filePath.replaceAll('\\', '\\\\');
  await execute('send_local_file', { path: escapedPath });
  assert.equal(sentPath, 'photo.jpg');
});

test('Marina cannot send a file without an explicit user request or from outside the displayed page', async t => {
  const root = join(process.cwd(), 'Marina Desktop');
  const path = join(root, 'report.pdf');
  let sends = 0;
  const delegation = {
    async browse() { return { path: root, entries: [{ number: 1, name: 'report.pdf', path, type: 'file' }] }; },
    async readFile() { return { name: 'report.pdf', bytes: Buffer.from('file') }; },
  };
  const { claim, execute } = await fixture(t, { desktopPath: root, delegation, followups: { destination: () => 'mobile', async sendFile() { sends++; return 'sent'; } } });
  claim('我桌面上有哪些文件', 1);
  await execute('browse_filesystem', { action: 'list', path: 'desktop' });
  await assert.rejects(execute('send_local_file', { path }), /明确说明/u);
  claim('把桌面的 other.pdf 文件发到我微信上', 2);
  await execute('browse_filesystem', { action: 'list', path: 'desktop' });
  await assert.rejects(execute('send_local_file', { path: join(root, 'other.pdf') }), /browse_filesystem/u);
  assert.equal(sends, 0);
});

test('restored watches protect only the Marina segment that can still receive the report', async t => {
  const watch = { ...target, origin: 'earlier', destination: 'desktop', directory: '/project' };
  const table = { get: () => [watch], async put() {} };
  const destinations = new Map([['earlier', 'marina']]);
  const { management } = await fixture(t, {}, undefined, table, origin => destinations.get(origin));
  assert.equal(management.hasPending(undefined, 'marina'), true);
  assert.equal(management.hasPending({ id: 'marina' }), true);
  assert.equal(management.hasPending(undefined, 'earlier'), false);
  destinations.clear();
  assert.equal(management.hasPending(undefined, 'marina'), false);
});

test('only a claimed Marina request can subscribe, then the original channel receives the actual result', async t => {
  const { claim, execute, run, delivered, events, agent, archived, management } = await fixture(t, { delegation: {} });
  const follow = () => execute('follow_project_run', { ...target, action: 'follow' });
  await assert.rejects(follow, /本次项目指令/u);
  claim('帮我跟进这个任务');
  assert.equal((await follow()).following, true);
  events.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } });
  assert.equal(management.hasPending(agent.session, agent.id), true);
  await assert.rejects(follow, /本次项目指令/u);
  archived.push(target.conversationId);
  claim('继续执行', 2);
  await assert.rejects(execute('control_project_run', { ...target, action: 'resume' }), /请先恢复归档会话/u);
  archived.pop();
  Object.assign(run, { phase: 'completed', status: 'completed', reply: '已写入首页，待验收' });
  events.emit('workpai/project-worker-changed', 'chat');
  await delay(220);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0][0], 'mobile');
  assert.match(delivered[0][1], /已写入首页，待验收/u);
  assert.equal(management.hasPending(agent.session, agent.id), false);
});

function desktopBridge() {
  const state = { binding: 'private-mobile', sent: [] };
  const followups = {
    desktopTarget: () => state.binding,
    accepts: id => id === 'desktop' || id === state.binding,
    send(id, text, _key, valid) {
      assert.equal(valid(), true);
      state.sent.push({ id, text });
      return 'sent';
    },
  };
  return { state, followups };
}

test('a desktop follow-up requires the actual request and matching WeChat binding, then sends only that result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, followups } = desktopBridge();
  const { claim, execute, run } = await fixture(t, { followups });
  const follow = channel => execute('follow_project_run', { ...target, action: 'follow', channel });
  claim('帮我跟进微信项目', 1, 'desktop-1');
  assert.equal((await follow()).channel, 'desktop');
  await assert.rejects(follow('wechat'), /明确说明/u);
  claim('完成后别发微信', 2, 'desktop-2');
  await assert.rejects(follow('wechat'), /明确说明/u);
  claim('帮我跟进这个项目的任务，完成后发到我微信上', 3, 'desktop-3');
  await assert.rejects(follow(), /channel=wechat/u);
  state.binding = 'replacement';
  await assert.rejects(follow('wechat'), /微信绑定/u);
  claim('完成后发微信', 4, 'desktop-4');
  const result = await follow('wechat');
  assert.equal(result.channel, 'wechat');
  assert.ok(!JSON.stringify(result).includes(state.binding));
  claim('继续帮我跟进', 5, 'desktop-5');
  assert.equal((await follow()).channel, 'wechat');
  Object.assign(run, { status: 'completed', reply: '首页已经调整' });
  t.mock.timers.tick(120);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.sent.map(row => row.id), ['replacement']);
  assert.match(state.sent[0].text, /首页已经调整/u);
});

test('desktop users can switch or cancel the current reminder without stopping the task', async t => {
  const { followups } = desktopBridge();
  const choices = [];
  followups.onChoice = runId => choices.push(runId);
  const { claim, execute, run, management, agent } = await fixture(t, { followups });
  const update = (action, channel) => execute('follow_project_run', { ...target, action, channel });
  claim('完成后发微信', 1, 'desktop-1');
  await update('follow', 'wechat');
  claim('改成桌面提醒', 2, 'desktop-2');
  assert.equal((await update('follow', 'desktop')).channel, 'desktop');
  claim('取消微信提醒', 3, 'desktop-3');
  assert.equal((await update('cancel')).channel, 'desktop');
  assert.equal(management.hasPending(agent.session, agent.id), true);
  claim('完成后微信通知我', 4, 'desktop-4');
  await update('follow', 'wechat');
  claim('不要再提醒了', 5, 'desktop-5');
  assert.equal((await update('cancel')).following, false);
  assert.equal(management.hasPending(agent.session, agent.id), false);
  assert.deepEqual(choices, Array(5).fill(target.runId));
  assert.equal(run.status, 'running');
});

test('a desktop answer keeps the active channel and a resumed run can request its own WeChat report', async t => {
  const { followups, state } = desktopBridge();
  const delegation = { async control({ action }, request) {
    if (action === 'answer') return { action, runId: target.runId };
    const next = { ...target, directory: '/project', runId: 'resumed' };
    await request.prepareFollowup(next);
    return { action, runId: next.runId };
  } };
  let watches;
  const table = { get() {}, put(_key, rows) { watches = rows; } };
  const { claim, execute, run } = await fixture(t, { followups, delegation }, undefined, table);
  claim('跟进首页测试，结果发微信', 1, 'desktop-1');
  await execute('follow_project_run', { ...target, action: 'follow', channel: 'wechat' });
  claim('选第一项', 2, 'desktop-2');
  assert.equal((await execute('control_project_run', { ...target, action: 'answer' })).channel, 'wechat');
  Object.assign(run, { status: 'interrupted', resumable: true });
  claim('继续，完成后发微信', 3, 'desktop-3');
  const result = await execute('control_project_run', { ...target, action: 'resume', channel: 'wechat' });
  assert.equal(result.channel, 'wechat');
  assert.equal(result.runId, 'resumed');
  assert.equal(watches.find(item => item.runId === result.runId).destination, state.binding);
});

test('a held WeChat choice survives browsing and a desktop folder clarification but not a reversal or re-pair', async t => {
  for (const step of ['folder', 'revoke', 'replace']) {
    const { state, followups } = desktopBridge();
    let submissions = 0;
    const delegation = {
      async browse() { return { entries: [] }; },
      async delegate(_input, request) {
        const accepted = { ...target, directory: '/project' };
        await request.prepareFollowup(accepted);
        submissions++;
        return accepted;
      },
    };
    const { claim, execute } = await fixture(t, { followups, delegation });
    claim('新建项目，完成后发微信', 1, 'desktop-1');
    await execute('hold_project_request', {});
    await execute('browse_filesystem', { action: 'drives' });
    claim(step === 'revoke' ? '不要发微信了，先等一下' : '看看还有哪些盘', 2, 'desktop-2');
    await execute('hold_project_request', { action: 'keep' });
    if (step === 'replace') state.binding = 'replacement';
    claim('就在桌面上建', 3, 'desktop-3');
    const submit = execute('delegate_project_task', { channel: 'wechat', task: '做主页', title: '主页',
      directory: '/project', note: '网站', usePreviousRequest: true });
    if (step === 'folder') assert.equal((await submit).channel, 'wechat');
    else await assert.rejects(submit, step === 'revoke' ? /明确说明/u : /微信绑定/u);
    assert.equal(submissions, step === 'folder' ? 1 : 0);
  }
});

test('a binding lost during submission leaves the accepted chat intact and never forwards to the replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, followups } = desktopBridge();
  let count = 0;
  const delegation = { async delegate(_input, request) {
    const accepted = { ...target, directory: '/project' };
    await request.prepareFollowup(accepted);
    count++;
    state.binding = 'replacement';
    return accepted;
  } };
  const { claim, execute, run } = await fixture(t, { followups, delegation });
  claim('开个聊天写首页，完成后微信提醒我', 1, 'desktop-1');
  const submit = () => execute('delegate_project_task', { task: '写首页', title: '首页', temporary: true, channel: 'wechat' });
  const result = await submit();
  assert.equal(result.following, false);
  assert.match(result.notice, /任务已提交/u);
  assert.equal((await submit()).duplicate, true);
  assert.equal(count, 1);
  run.status = 'completed';
  t.mock.timers.tick(120);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.sent, []);
});

test('archived conversations and replaced WeChat targets lose their subscription before delivery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['archive', 'replace']) {
    let accepts = true;
    const sent = [];
    const { claim, execute, run, archived, management } = await fixture(t, {
      followups: { destination: () => 'mobile', accepts: () => accepts, send: () => sent.push(true) },
    });
    claim('帮我跟进');
    await execute('follow_project_run', { ...target, action: 'follow' });
    if (action === 'archive') archived.push(target.conversationId);
    else accepts = false;
    run.status = 'completed';
    t.mock.timers.tick(120);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, []);
    assert.equal(management.isFollowing({ id: 'project', path: '/project' }, 'chat'), false);
  }
});

test('missing summaries keep the correct interaction, run state or health warning and verification', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cases = [
    [{ phase: 'question', questions: [{ id: 'q', questions: [] }] }, '需要答复'],
    [{ phase: 'approval', approvalIds: ['approve'] }, '请在桌面审核操作'],
    [{ phase: 'question', questions: [{ id: 'q', requiresDesktop: true, questions: [] }] }, '请在桌面审核项目规则'],
    [{ health: { alertId: 'alert-1', message: '进展暂时未知' } }, '本轮仍在进行中。进展暂时未知'],
    [{ status: 'completed', verification: '测试结果尚待确认', reply: '长'.repeat(2000) }, '本轮已结束'],
    [{ status: 'failed' }, '执行失败'],
    [{ status: 'cancelled' }, '已停止'],
    [{ status: 'interrupted' }, '执行中断'],
  ];
  for (const [next, expected] of cases) {
    const { claim, execute, run, delivered } = await fixture(t);
    claim('帮我跟进');
    await execute('follow_project_run', { ...target, action: 'follow' });
    Object.assign(run, next);
    t.mock.timers.tick(120);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(delivered.length, 1);
    const [destination, text, , , , options] = delivered[0];
    assert.equal(destination, 'mobile');
    assert.equal(options.status, expected);
    assert.ok(options.fallback.includes(expected));
    assert.match(options.fallback, /官网.*\n[\s\S]*在 WorkPai 中查看/u);
    assert.doesNotMatch(options.fallback, /任务已完成/u);
    if (next.verification) {
      assert.match(text, /本轮工具核验：测试结果尚待确认\nWorker 原回复：/u);
      assert.match(options.fallback, /测试结果尚待确认/u);
      assert.ok(text.length <= 1700);
    }
  }
});

test('a failed follow-up reservation retries only subscription after acceptance', async t => {
  for (const canRepair of [true, false]) {
    let submissions = 0;
    let writes = 0;
    const storage = { get() {}, async put() {
      writes++;
      if (!canRepair || writes === 1) throw new Error('storage unavailable');
    } };
    const delegation = { async delegate(_input, request) {
      const accepted = { ...target, directory: '/project' };
      await request.prepareFollowup(accepted);
      assert.equal(writes, 1);
      submissions++;
      return accepted;
    } };
    const { claim, execute } = await fixture(t, { delegation }, undefined, storage);
    claim('帮我做个首页');
    const send = () => execute('delegate_project_task', { workspaceId: 'project', task: '做一个首页', title: '首页' });
    const result = await send();
    assert.equal(result.following, canRepair);
    if (!canRepair) assert.match(result.notice, /任务已提交，跟进尚未确认/u);
    assert.equal((await send()).duplicate, true);
    assert.equal(writes, 2);
    assert.equal(submissions, 1);
  }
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
  const submit = input => execute('delegate_project_task', { temporary: true, title: '核对发票', task: '帮我核对这份发票', model, ...input });
  await assert.rejects(submit({ directory: '/project' }), /省略/u);
  await assert.rejects(submit({ access: 'full-access' }), /明确/u);
  assert.equal(workspace.sessionIds.length, 0);
  const [result, duplicate] = await Promise.all([submit(), submit()]);
  assert.equal(result.following, true);
  assert.equal(result.modelSaved, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].text, '帮我核对这份发票');
  assert.equal(submitted[0].text.includes('开一个临时会话'), false);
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
  const next = await execute('delegate_project_task', { task: '继续核对发票', title: '续办', workspaceId: result.workspaceId,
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
  const delegate = () => execute('delegate_project_task', { task: '帮我制作网站首页', directory: '/work/Site', title: '首页', note: '网站', usePreviousRequest: true });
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
  const task = { task: '帮我开发一个阅读器', usePreviousRequest: true, directory: join(parent, 'AI-Reader'), title: '阅读器', note: '项目' };
  await assert.rejects(execute('delegate_project_task', { ...task, directory: join(root, 'AI-Reader') }), /父目录/u);
  await assert.rejects(execute('delegate_project_task', { ...task, access: 'full-access' }), /权限/u);
  assert.equal(workspace, undefined);
  await execute('delegate_project_task', task);
  assert.equal(management.hasPending(agent.session), false);
  assert.ok((await stat(task.directory)).isDirectory());
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].cwd, task.directory);
  assert.equal(submitted[0].text, '帮我开发一个阅读器');
  assert.deepEqual(submitted[0].fileAttachments, [attachment]);
  await assert.rejects(execute('delegate_project_task', task), /该来源/u);
});

test('Marina resolves the personal desktop for file listings and keeps the actual path for follow-up choices', async t => {
  const root = await mkdtemp(join(process.cwd(), 'marina-desktop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktopPath = join(root, 'Moved Desktop');
  const folder = join(desktopPath, 'Notes');
  await mkdir(folder, { recursive: true });
  await writeFile(join(desktopPath, 'report.txt'), 'private content');
  const delegation = createProjectDelegation({}, { dataRoot: join(root, 'data') });
  const { claim, execute } = await fixture(t, { desktopPath, delegation });
  const list = input => execute('browse_filesystem', { action: 'list', ...input });
  claim('你能看到我桌面有哪些文件吗', 1, 'desktop-1');
  const page = await list({ path: desktopPath });
  assert.equal(page.path, desktopPath);
  assert.deepEqual(page.entries.map(entry => entry.name), ['Notes', 'report.txt']);
  assert.deepEqual(await list({ path: 'desktop' }), page);
  await assert.rejects(list({ path: root }), /编号/u);
  await assert.rejects(list({ path: folder }), /编号/u);
  claim('第一个里面呢', 2, 'desktop-2');
  assert.equal((await list({ path: folder })).path, folder);
  claim('List files on my Desktop', 3);
  const files = await list({ path: 'desktop', type: 'file' });
  assert.deepEqual(files.entries.map(entry => entry.name), ['report.txt']);
  assert.doesNotMatch(JSON.stringify(files), /private content/u);
});

test('the desktop alias requires a matching user request or a previously selected path', async t => {
  const desktopPath = join(process.cwd(), 'Desktop');
  const delegation = { browse() { assert.fail('unexpected filesystem access'); } };
  const { claim, execute } = await fixture(t, { desktopPath, delegation });
  for (const [index, text] of ['查看其他目录', '桌面端版本是多少', '不要查看我的桌面', 'Open the desktop app'].entries()) {
    claim(text, index + 1);
    await assert.rejects(execute('browse_filesystem', { action: 'list', path: 'desktop' }), /路径/u);
    await assert.rejects(execute('browse_filesystem', { action: 'list', path: desktopPath }), /路径/u);
  }
});

test('a selection is scoped to its displayed page, channel, binding and timeout', async t => {
  let identity = 'mobile';
  const root = process.cwd();
  const delegation = { browse: () => ({ path: root, entries: [] }), delegate() { assert.fail('stale request'); } };
  const { claim, execute } = await fixture(t, { delegation, followups: { destination: () => identity } });
  const task = { task: '帮我制作网站首页', directory: join(root, 'Site'), title: '首页', note: '网站', usePreviousRequest: true };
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
    await execute('delegate_project_task', { task: '帮我制作网站首页', directory: join(root, 'App'), note: '网站', title: '首页' });
  }
  assert.deepEqual(selection, [undefined, undefined, undefined, entries[1].path, root]);
});
