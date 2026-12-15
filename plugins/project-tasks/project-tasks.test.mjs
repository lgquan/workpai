import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as plugin from './cordis.mjs';

async function fixture(t, { beforeReadOriginal, isStandalone } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-project-tasks-'));
  const workspaces = [
    { id: 'first', path: join(root, 'first'), conversationIds: ['a', 'b', 'subagent'] },
    { id: 'second', path: join(root, 'second'), conversationIds: ['c'] },
  ];
  for (const { path } of workspaces) await mkdir(path);
  const sharing = new Map();
  const workspaceFor = id => workspaces.find(workspace => workspace.conversationIds.includes(id));
  const ctx = new Context();
  ctx.provide('sessionQuery', {
    async observeSession(id) {
      return { header: { cwd: workspaceFor(id).path, origin: id === 'subagent' ? 'subagent' : 'direct' },
        events: [{ type: 'project' }], [Symbol.dispose]() {} };
    },
  });
  ctx.provide('workPaiMemory', { memory: {
    workspaceFor,
    accessibleConversationIds(workspace, caller) {
      return workspaces.find(item => item.id === workspace).conversationIds
        .filter(source => source === caller || sharing.get(source) !== false);
    },
    async readOriginal(_workspace, { conversationId, messageId }) {
      await beforeReadOriginal?.();
      return messageId === 'original' ? { id: messageId, conversationId }
        : undefined;
    },
  } });
  const options = { dataRoot: root, isStandalone, isProjectSession: ({ events }) => events.some(event => event.type === 'project') };
  let fiber = await ctx.plugin(plugin, options);
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const get = () => ctx.get('workPaiProjectTasks');
  return {
    ctx, directory: workspaces[0].path, sharing,
    openForWorker: (...args) => get().openForWorker(...args),
    command: (...args) => get().command(...args),
    async fetch(sessionId, input, requestHeaders = { 'x-workpai-project-tasks': '1' }) {
      const path = '/api/workpai-project-tasks/command';
      return get().fetch(new Request('dsh-app://app' + path, {
        method: 'POST', headers: requestHeaders, body: JSON.stringify({ sessionId, ...input }),
      }), path);
    },
    async restart() {
      await fiber.dispose();
      fiber = await ctx.plugin(plugin, options);
    },
  };
}

const message = (conversationId, messageId = 'original') => ({ kind: 'message', source: { conversationId, messageId } });

test('temporary chats exclude project tracking even with an existing board', async t => {
  let standalone = false;
  const { ctx, command, fetch, openForWorker, restart } = await fixture(t, { isStandalone: id => standalone && id === 'second' });
  await command('c', { action: 'configure', enabled: true });
  await command('c', { action: 'createTask', requestId: 'legacy', fields: { title: 'Earlier task' } });
  standalone = true;
  await restart();
  assert.equal((await fetch('c', { action: 'configure', enabled: true })).status, 404);
  await assert.rejects(openForWorker('c'), { status: 404 });
  const ledger = ctx.get('workPaiProjectTasks');
  const visible = new Set(['c']);
  assert.deepEqual(ledger.sessionTasks('second', visible), []);
  const board = ledger.readForAssistant('second', visible, {});
  assert.equal(board.enabled, false);
  assert.deepEqual(board.tasks, []);
  assert.equal(typeof (await openForWorker('a')).read, 'function');
});

test('the host and local endpoint share grouped tasks, permissions and persistent workspace settings', async t => {
  const { command, fetch, restart } = await fixture(t);
  assert.equal(await fetch('a', { action: 'status' }, {}).then(r => r.status), 403);
  assert.equal(await fetch('a', { action: 'status' }, {
    'x-workpai-project-tasks': '1', 'sec-fetch-site': 'cross-site',
  }).then(r => r.status), 403);
  assert.equal(await fetch('subagent', { action: 'status' }).then(r => r.status), 404);
  assert.equal(await fetch('a', { action: 'list' }).then(r => r.status), 200);
  assert.equal(await fetch('a', { action: 'configure', enabled: true }).then(r => r.status), 200);
  assert.equal((await command('b', { action: 'status' })).enabled, true);
  assert.equal((await command('c', { action: 'status' })).enabled, false);

  const { group } = await command('a', { action: 'createGroup', requestId: 'group', name: '第一批交付' });
  const titles = ['实现导入', '海报终稿', '第三章初稿', '核对数据缺失值'];
  for (const title of titles) {
    const create = { action: 'createTask', requestId: title, fields: { title, groupId: group.id, dueOn: '2026-12-26' } };
    const { task } = await command('a', create);
    assert.equal((await command('a', create)).task.id, task.id);
  }
  await command('a', { action: 'renameGroup', requestId: 'rename', groupId: group.id, expectedRevision: group.revision, name: '第一阶段' });
  const response = await fetch('b', { action: 'list', query: '第一阶段' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const list = await response.json();
  assert.deepEqual(list.tasks.map(task => task.title).sort(), titles.sort());
  assert.equal(list.groups[0].name, '第一阶段');
  assert.equal(list.counts.pending, 4);

  await command('c', { action: 'configure', enabled: true });
  const task = list.tasks[0];
  await assert.rejects(command('c', { action: 'get', taskId: task.id }), { status: 404 });
  await assert.rejects(command('c', { action: 'createTask', requestId: 'foreign', fields: { title: '其他项目', groupId: group.id } }), { status: 404 });
  await command('b', { action: 'updateTask', requestId: 'move', taskId: task.id, expectedRevision: task.revision, fields: { groupId: null } });
  await assert.rejects(command('b', { action: 'updateTask', requestId: 'stale', taskId: task.id,
    expectedRevision: task.revision, fields: { status: 'completed' } }), { status: 409 });
  await command('b', { action: 'configure', enabled: false });
  await restart();
  assert.equal((await command('a', { action: 'status' })).enabled, false);
  await command('a', { action: 'configure', enabled: true });
  assert.equal((await command('b', { action: 'get', taskId: task.id })).task.groupId, null);
  assert.equal((await command('b', { action: 'list', groupId: group.id })).total, 3);
});

test('a user can delete a group without losing its tasks, even after deleting the submitting chat', async t => {
  const { command, fetch, ctx, restart, openForWorker } = await fixture(t);
  const { group } = await command('a', { action: 'createGroup', requestId: 'group', name: '评审' });
  const { task } = await command('a', { action: 'createTask', requestId: 'task', fields: { title: '核对样稿', groupId: group.id, status: 'in_review' } });
  const { group: renamed } = await command('a', { action: 'renameGroup', requestId: 'rename', groupId: group.id, expectedRevision: group.revision, name: '联合评审' });
  const deletion = { action: 'deleteGroup', requestId: 'delete', groupId: group.id, expectedRevision: renamed.revision };
  await command('a', { action: 'configure', enabled: true });
  const worker = await openForWorker('a');
  assert.throws(() => worker.write('live-turn', { action: 'deleteGroup', groupId: group.id, expectedRevision: renamed.revision }));
  await command('a', { action: 'configure', enabled: false });
  assert.equal((await fetch('b', { ...deletion, expectedRevision: group.revision })).status, 409);
  assert.deepEqual(await (await fetch('b', deletion)).json(), { deletedGroupId: group.id });
  assert.deepEqual(await command('b', deletion), { deletedGroupId: group.id });
  assert.deepEqual((await command('a', { action: 'list' })).groups, []);
  assert.equal((await command('a', { action: 'list', groupId: null })).tasks[0].id, task.id);
  await ctx.parallel('workpai/session-deleted', 'b');
  await restart();
  assert.deepEqual((await command('a', { action: 'list' })).groups, []);
  const { task: saved } = await command('a', { action: 'get', taskId: task.id });
  assert.equal(saved.groupId, null);
  assert.equal(saved.status, 'in_review');
  assert.equal(saved.revision, task.revision);
});

test('the host records completion dates for manual and Worker updates', async t => {
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date'], now: new Date(2026, 11, 10, 0, 30) });
  const { command, fetch, restart, openForWorker } = await fixture(t);
  const { task } = await command('a', { action: 'createTask', requestId: 'create',
    fields: { title: '验收报名页', dueOn: '2026-12-12', status: 'in_review' } });
  assert.equal(task.completedOn, null);
  const update = (current, fields, requestId) => ({ action: 'updateTask', requestId,
    taskId: current.id, planId: current.planId, expectedRevision: current.revision, fields });
  const done = update(task, { status: 'completed' }, 'complete');
  const { task: completed } = await (await fetch('a', done)).json();
  assert.equal(completed.completedOn, '2026-12-10');
  assert.equal(completed.dueOn, '2026-12-12');
  clock.setTime(new Date(2026, 11, 13, 0, 30).getTime());
  assert.equal((await command('a', done)).task.completedOn, '2026-12-10');
  const { task: edited } = await command('a', update(completed, { notes: '补充验收备注' }, 'edit'));
  assert.equal(edited.completedOn, '2026-12-10');
  const { task: reopened } = await command('a', update(edited, { status: 'in_progress' }, 'reopen'));
  assert.equal(reopened.completedOn, null);

  await command('a', { action: 'configure', enabled: true });
  const worker = await openForWorker('b');
  const { requestId, ...completeAgain } = update(reopened, { status: 'completed' }, 'complete-again');
  const { task: finished } = await worker.write(requestId, completeAgain);
  assert.equal(finished.completedOn, '2026-12-13');
  const { task: historical } = await worker.write('historical', { action: 'createTask',
    fields: { title: '录入已验收的旧事项', status: 'completed', completedOn: '2026-12-05' } });
  assert.equal(historical.completedOn, '2026-12-05');

  await restart();
  const { tasks } = await command('a', { action: 'list' });
  assert.equal(tasks.find(item => item.id === task.id).completedOn, '2026-12-13');

  clock.setTime(new Date(2026, 11, 14, 0, 30).getTime());
  await command('a', update(historical, { notes: '补记记录' }, 'edit-historical'));
  const { task: pending } = await command('a', { action: 'createTask', requestId: 'pending', fields: { title: '待办' } });
  const sortedIds = async sort => (await (await fetch('a', { action: 'list', sort })).json()).tasks.map(item => item.id);
  assert.deepEqual(await sortedIds('completed'), [task.id, historical.id, pending.id]);
  assert.equal((await sortedIds('updated')).at(-1), task.id);
});

test('withdrawn sources are removed from fields, searches, citations, and progress without removing independent work', async t => {
  const { command, ctx, sharing } = await fixture(t);
  await command('a', { action: 'configure', enabled: true });
  const { group } = await command('a', { action: 'createGroup', requestId: 'group', name: '私有分组' });
  const { task: original } = await command('b', { action: 'createTask', requestId: 'public',
    fields: { title: '公开设计', status: 'in_progress' }, evidence: [message('b')] });
  const { task: alone } = await command('a', { action: 'createTask', requestId: 'private', fields: { title: '仅 A 的事项' } });
  const { task: edited } = await command('a', { action: 'updateTask', requestId: 'private-progress',
    taskId: original.id, expectedRevision: original.revision,
    fields: { status: 'blocked', nextStep: '独有进展', groupId: group.id }, evidence: [message('a')] });
  assert.equal((await command('b', { action: 'get', taskId: original.id })).task.status, 'blocked');
  sharing.set('a', false);
  await assert.rejects(command('b', { action: 'get', taskId: alone.id }), { status: 404 });
  assert.equal((await command('b', { action: 'list', query: '独有进展' })).total, 0);
  const list = await command('b', { action: 'list' });
  assert.deepEqual(list.groups, []);
  assert.deepEqual(list.counts, { in_progress: 1 });
  const { task: publicResult } = await command('b', { action: 'get', taskId: original.id });
  assert.equal(publicResult.revision, original.revision);
  assert.equal(publicResult.groupId, null);
  assert.ok(!JSON.stringify(publicResult).includes('独有进展'));
  assert.deepEqual(publicResult.plans[0].evidence.map(item => item.source.conversationId), ['b']);
  assert.equal((await command('a', { action: 'get', taskId: original.id })).task.revision, edited.revision);
  await assert.rejects(command('b', { action: 'addEvidence', requestId: 'private-evidence',
    taskId: original.id, expectedRevision: original.revision, planId: original.planId, evidence: [message('a')] }), { status: 404 });

  await ctx.parallel('workpai/session-deleted', 'a');
  sharing.set('a', true);
  assert.deepEqual((await command('b', { action: 'list' })).counts, { in_progress: 1 });
  await assert.rejects(command('b', { action: 'get', taskId: alone.id }), { status: 404 });
});

test('a late Git reference belongs to the original plan and never changes the active acceptance state', async t => {
  const { command, directory } = await fixture(t);
  await command('a', { action: 'configure', enabled: true });
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet');
  git('-c', 'user.name=WorkPai Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Old plan');
  const hash = git('rev-parse', 'HEAD');
  const { task: first } = await command('a', { action: 'createTask', requestId: randomUUID(),
    fields: { title: '报告', status: 'completed', acceptance: ['旧标准'] }, evidence: [message('a')] });
  const { task: second } = await command('b', { action: 'revisePlan', requestId: randomUUID(), taskId: first.id,
    expectedRevision: first.revision, note: '用户确认重新开版', fields: { title: '报告', acceptance: ['新标准'] }, evidence: [message('b')] });
  const { task: after } = await command('a', { action: 'addEvidence', requestId: randomUUID(), taskId: first.id,
    expectedRevision: second.revision, planId: first.planId, evidence: [{ kind: 'git', hash }] });
  assert.equal(after.planId, second.planId);
  assert.equal(after.status, 'pending');
  assert.equal(after.plans[0].status, 'completed');
  assert.equal(after.plans[0].evidence.find(item => item.kind === 'git').hash, hash);
  assert.equal((await command('b', { action: 'list', query: hash.slice(0, 8) })).total, 1);
  await assert.rejects(command('a', { action: 'addEvidence', requestId: 'unknown', taskId: after.id,
    expectedRevision: after.revision, planId: after.planId, evidence: [{ kind: 'git', hash: 'f'.repeat(40) }] }), { status: 422 });
  await assert.rejects(command('a', { action: 'addEvidence', requestId: 'missing-source', taskId: after.id,
    expectedRevision: after.revision, planId: after.planId, evidence: [message('a', 'missing')] }), { status: 404 });
});

test('a write waiting for evidence cannot cross a workspace enablement change', async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { command, openForWorker } = await fixture(t, { async beforeReadOriginal() {
    entered.resolve();
    await resume.promise;
  } });
  t.after(resume.resolve);
  await command('a', { action: 'configure', enabled: true });
  const request = { action: 'createTask', requestId: 'slow', fields: { title: '边界检查' }, evidence: [message('a')] };
  const worker = await openForWorker('a');
  const { requestId, ...change } = request;
  const saving = worker.write('live-turn', change);
  const rejected = assert.rejects(saving, { status: 409 });
  await entered.promise;
  await command('b', { action: 'configure', enabled: false });
  await command('b', { action: 'configure', enabled: true });
  resume.resolve();
  await rejected;
  assert.equal((await command('b', { action: 'list' })).total, 0);
  assert.equal((await command('a', request)).task.title, '边界检查');
});

test('Worker writes immediately, links the running turn and shares the saved revision across chats', async t => {
  const { command, openForWorker, restart, fetch } = await fixture(t);
  const disabled = await openForWorker('a');
  assert.equal(disabled.write, undefined);
  assert.equal((await disabled.read({})).total, 0);
  await command('a', { action: 'configure', enabled: true });
  const writer = await openForWorker('a');
  const other = await openForWorker('b');
  const change = { action: 'createTask', fields: { title: '海报终稿', status: 'in_progress' } };
  const { task } = await writer.write('turn-a', change);
  assert.equal((await writer.write('turn-a', change)).task.id, task.id);
  assert.equal((await other.read({ taskId: task.id })).task.status, 'in_progress');
  await assert.rejects(other.write('duplicate', change), { status: 409 });
  assert.equal(task.notes, null);
  const update = { action: 'updateTask', taskId: task.id, planId: task.planId, expectedRevision: task.revision,
    fields: { status: 'in_review', notes: '纸质样稿另行验收\n下周归档' }, note: '样稿已交付' };
  const { task: updated } = await other.write('turn-b', update);
  await assert.rejects(writer.write('stale-turn', { ...update, fields: { status: 'completed' } }), { status: 409 });
  assert.deepEqual(updated.history.at(-1).source, { conversationId: 'b', messageId: 'user:turn-b' });
  assert.equal(updated.history.at(-1).actor, 'worker');
  assert.deepEqual(updated.plans[0].evidence.map(item => item.source), [
    { conversationId: 'a', messageId: 'user:turn-a' }, { conversationId: 'b', messageId: 'user:turn-b' },
  ]);
  await command('a', { action: 'configure', enabled: false });
  await assert.rejects(writer.write('late', change), { status: 409 });
  assert.equal((await openForWorker('b')).write, undefined);
  assert.equal((await other.read({ taskId: task.id })).task.revision, updated.revision);
  assert.equal((await fetch('b', { action: 'review' })).status, 400);
  await restart();
  const { task: saved } = await command('a', { action: 'get', taskId: task.id });
  assert.equal(saved.status, 'in_review');
  assert.equal(saved.notes, update.fields.notes);
  assert.equal((await command('a', { action: 'list', query: '纸质样稿' })).tasks[0].id, task.id);
  await command('b', { action: 'updateTask', requestId: 'clear-notes', taskId: task.id, expectedRevision: saved.revision, fields: { notes: null } });
  assert.equal((await command('a', { action: 'get', taskId: task.id })).task.notes, null);
  assert.equal((await command('a', { action: 'list', query: '纸质样稿' })).total, 0);
});

test('Worker can review the whole project and page through filtered results with project record disabled', async t => {
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date'], now: new Date(2026, 11, 10, 0, 30) });
  const { command, openForWorker, sharing } = await fixture(t);
  const create = (requestId, fields, sessionId = 'a') =>
    command(sessionId, { action: 'createTask', requestId, fields: { title: requestId, ...fields } });
  const { group } = await command('a', { action: 'createGroup', requestId: 'implementation', name: '实施' });
  const { group: empty } = await command('a', { action: 'createGroup', requestId: 'empty', name: '交付' });
  const { task: blocked } = await create('表单受阻', { groupId: group.id, status: 'blocked', dueOn: '2026-12-05' });
  const { task: review } = await create('等验收', { status: 'in_review', dueOn: '2026-12-10' });
  await create('已完成', { groupId: group.id, status: 'completed', dueOn: '2026-12-01' });
  await create('已归档', { archived: true, status: 'blocked', dueOn: '2026-12-01' });
  await create('已取消', { status: 'cancelled', dueOn: '2026-12-01' });
  await create('已被替换', { status: 'superseded', dueOn: '2026-12-01' });
  await create('其他项目', { status: 'blocked', dueOn: '2026-12-01' }, 'c');
  clock.setTime(new Date(2026, 11, 10, 10, 30).getTime());
  for (let index = 0; index < 32; index++) {
    await create('待办 ' + index, { groupId: group.id, dueOn: '2026-12-09' });
  }

  const worker = await openForWorker('b');
  assert.equal(worker.write, undefined);
  assert.ok(!(await worker.read({})).tasks.some(item => item.id === blocked.id));
  const overview = await worker.read({ overview: true });
  assert.equal(overview.asOf, '2026-12-10');
  assert.deepEqual(overview.summary, { total: 35, completed: 1, unfinished: 34, overdue: 33,
    byStatus: { pending: 32, blocked: 1, in_review: 1, completed: 1 } });
  assert.equal(overview.groups.find(item => item.id === group.id).unfinished, 33);
  assert.equal(overview.groups.find(item => item.id === empty.id).total, 0);
  assert.equal(overview.groups.find(item => item.id === null).byStatus.in_review, 1);
  assert.equal(overview.highlights.blocked[0].id, blocked.id);
  assert.equal(overview.highlights.inReview[0].id, review.id);
  assert.equal(overview.highlights.overdue.length, 8);
  assert.equal(overview.highlights.overdue[0].id, blocked.id);
  assert.equal(await worker.read({ taskId: blocked.id }).then(result => result.task.id), blocked.id);

  const filters = { groupId: group.id, status: 'pending', query: '待办', archived: false, overdue: true };
  const first = await worker.read(filters);
  assert.equal(first.total, 32);
  assert.equal(first.tasks.length, 30);
  assert.equal(first.nextOffset, 30);
  const second = await worker.read({ ...filters, offset: first.nextOffset });
  assert.equal(second.nextOffset, null);
  assert.equal(second.tasks.length, 2);
  assert.equal(new Set([...first.tasks, ...second.tasks].map(item => item.id)).size, 32);
  const overdue = await worker.read({ overdue: true });
  assert.equal(overdue.total, overview.summary.overdue);
  assert.equal(overdue.tasks[0].id, blocked.id);
  assert.deepEqual((await worker.read({ groupId: null, status: 'in_review' })).tasks.map(item => item.id), [review.id]);
  assert.equal((await worker.read({ status: 'blocked', archived: true })).total, 1);
  const other = await openForWorker('c');
  assert.equal((await other.read({ overview: true })).summary.total, 1);
  sharing.set('a', false);
  assert.equal((await worker.read({ overview: true })).summary.total, 0);
});

test('an old plan can receive evidence but cannot change the status of a replacement plan', async t => {
  const { command, openForWorker } = await fixture(t);
  await command('a', { action: 'configure', enabled: true });
  const worker = await openForWorker('a');
  const { task: first } = await worker.write('first', { action: 'createTask', fields: { title: '校对第一版' } });
  const { task: second } = await worker.write('second', { action: 'revisePlan', taskId: first.id,
    expectedRevision: first.revision, planId: first.planId, note: '用户确认更换验收对象', fields: { title: '校对第二版' } });
  const oldPlan = { taskId: first.id, expectedRevision: second.revision, planId: first.planId };
  await assert.rejects(worker.write('late', { action: 'updateTask', ...oldPlan, fields: { status: 'completed' } }), { status: 409 });
  const { task } = await worker.write('late', { action: 'addEvidence', ...oldPlan, note: '第一版已经交付' });
  assert.equal(task.status, 'pending');
  assert.equal(task.planId, second.planId);
  assert.equal(task.plans[0].evidence.at(-1).source.messageId, 'user:late');
});

test('fixed task fields and different deliverable types survive reload alongside old schedules', async t => {
  const { command, openForWorker, directory, restart, fetch } = await fixture(t);
  await writeFile(join(directory, 'draft.txt'), 'first draft');
  const { task: legacy } = await command('a', { action: 'createTask', requestId: 'legacy', fields: { title: '验收样稿', schedule: 'next' } });
  assert.equal(legacy.priority, null);
  assert.equal(legacy.progress, null);
  await command('a', { action: 'configure', enabled: true });
  const worker = await openForWorker('a');
  const file = { kind: 'file', path: './draft.txt' };
  const link = { kind: 'link', url: 'https://example.org/reports/first', label: '评审报告' };
  const update = { action: 'updateTask', taskId: legacy.id, planId: legacy.planId, expectedRevision: legacy.revision,
    fields: { priority: 'high', progress: '第一版已交付', assignee: '评审会话', status: 'paused', blocker: '按协调决定暂缓' },
    evidence: [file, link] };
  assert.equal((await fetch('a', { ...update, requestId: 'wrong-priority', fields: { priority: 'urgent' } })).status, 400);
  assert.equal((await fetch('a', { ...update, requestId: 'bad-link', evidence: [{ ...link, url: 'file:///tmp/draft' }] })).status, 400);
  await assert.rejects(worker.write('bad-path', { ...update, evidence: [{ ...file, path: '../other.txt' }] }), { status: 422 });
  const { task } = await worker.write('deliver', update);
  assert.deepEqual(task.artifacts.map(item => item.kind), ['link', 'file']);
  await restart();
  const { task: saved } = await command('b', { action: 'get', taskId: legacy.id });
  assert.equal(saved.schedule, 'next');
  assert.equal(saved.priority, 'high');
  assert.equal(saved.progress, '第一版已交付');
  assert.equal(saved.assignee, '评审会话');
  assert.equal(saved.status, 'paused');
  assert.equal(saved.artifacts[1].path, 'draft.txt');
  for (const query of ['第一版', '评审会话', 'draft.txt', 'example.org', legacy.id]) {
    assert.equal((await command('b', { action: 'list', query })).tasks[0].id, legacy.id);
  }
});

test('workers find the same task across chats and distinguish explicitly different goals', async t => {
  const { command, openForWorker } = await fixture(t);
  await command('a', { action: 'configure', enabled: true });
  const a = await openForWorker('a');
  const b = await openForWorker('b');
  const { task } = await a.write('start', { action: 'createTask', fields: { title: '验收　 Ａpp',
    status: 'blocked', blocker: '等待测试机', acceptance: ['横屏不截断'] } });
  for (const query of ['验收 app', '等待测试机', '横屏']) {
    assert.deepEqual((await b.read({ query })).tasks.map(row => row.id), [task.id]);
  }
  const fields = { title: '验收 App', goal: '核对平板' };
  await assert.rejects(b.write('duplicate', { action: 'createTask', fields }), { status: 409 });
  await b.write('clarify', { action: 'updateTask', taskId: task.id, planId: task.planId,
    expectedRevision: task.revision, fields: { goal: fields.goal } });
  await assert.rejects(a.write('same', { action: 'createTask', fields }), { status: 409 });
  await a.write('another', { action: 'createTask', fields: { ...fields, goal: '核对手机' } });
  assert.equal((await b.read({ query: '验收 app' })).total, 2);
});

test('a change to accepted requirements isolates the previous result and clears obsolete state', async t => {
  const { command, restart, sharing, openForWorker, ctx } = await fixture(t);
  await command('a', { action: 'configure', enabled: true });
  const { task } = await command('a', { action: 'createTask', requestId: 'start', fields: {
    title: '首页', goal: '兼容移动端', status: 'blocked', blocker: '等测试机', nextStep: '借设备',
    acceptance: ['横屏'], completedOn: '2026-12-10' } });
  assert.equal(task.completedOn, null);
  const update = (row, fields) => ({ action: 'updateTask', taskId: row.id, planId: row.planId,
    expectedRevision: row.revision, fields });
  const worker = await openForWorker('b');
  const { task: done } = await worker.write('accept', update(task, { status: 'completed', completedOn: '2026-12-11' }));
  assert.equal(done.blocker, null);
  assert.equal(done.nextStep, null);
  const { task: edited } = await worker.write('edit', update(done, { acceptance: ['横屏'], assignee: '甲' }));
  assert.equal(edited.planId, task.planId);
  assert.equal(edited.completedOn, '2026-12-11');
  const change = { ...update(edited, { acceptance: ['竖屏'] }), requestId: 'new-standard' };
  const { task: revised } = await command('a', change);
  assert.equal(revised.id, task.id);
  assert.notEqual(revised.planId, done.planId);
  assert.equal(revised.goal, task.goal);
  assert.equal(revised.assignee, '甲');
  assert.equal(revised.completedOn, null);
  assert.equal(revised.status, 'in_review');
  assert.equal(revised.plans[0].completedOn, '2026-12-11');
  assert.deepEqual(revised.plans[0].acceptance, ['横屏']);
  assert.equal(revised.plans[0].evidence.length, 2);
  assert.deepEqual(revised.plans[1].evidence, []);
  await restart();
  assert.deepEqual((await command('a', change)).task, revised);
  const { task: late } = await command('b', { action: 'addEvidence', requestId: 'late', taskId: task.id,
    expectedRevision: revised.revision, planId: task.planId, evidence: [message('b')] });
  assert.equal(late.status, 'in_review');
  assert.deepEqual(late.plans[1].evidence, []);
  const current = ctx.get('workPaiProjectTasks').readForAssistant('first', new Set(['a', 'b']), { overview: true });
  assert.equal(current.highlights.inReview[0].conversationId, 'a');
  assert.equal(current.updatedAt, revised.updatedAt);
  const b = await openForWorker('b');
  const { task: accepted } = await b.write('accepted', update(late, { status: 'completed' }));
  const read = ctx.get('workPaiProjectTasks').readForAssistant;
  const ids = new Set(['a', 'b']);
  const board = () => read('first', ids, { taskId: task.id }).task;
  assert.deepEqual(board().sources, [{ conversationId: 'b', messageId: 'user:accepted' }]);
  assert.equal(board().status, 'completed');
  const { task: reopened } = await b.write('rework', update(accepted, { goal: '兼容桌面', status: 'in_progress' }));
  assert.deepEqual(reopened.acceptance, ['竖屏']);
  assert.equal(reopened.status, 'in_progress');
  assert.equal(board().status, 'in_progress');
  assert.equal(board().planId, reopened.planId);
  assert.equal(read('first', ids, { overview: true }).summary.completed, 0);
  assert.equal(reopened.completedOn, null);
  sharing.set('a', false);
  assert.equal((await b.read({})).total, 0);
});

test('assistant reads only scoped live board data with bounded pages and no write commands', async t => {
  const { command, ctx, sharing } = await fixture(t);
  const read = ctx.get('workPaiProjectTasks').readForAssistant;
  const ids = new Set(['a', 'b', 'c']);
  assert.equal(read('first', ids, { overview: true }).summary.total, 0);
  const { task } = await command('a', { action: 'createTask', requestId: 'review', fields: { title: '首页',
    status: 'in_review', acceptance: ['检查横屏'], completedOn: '2026-12-10', progress: '长'.repeat(2000) } });
  for (let i = 0; i < 9; i++) {
    await command('b', { action: 'createTask', requestId: 'other-' + i, fields: { title: '报告' + i } });
  }
  const overview = read('first', ids, { overview: true });
  assert.equal(overview.enabled, false);
  assert.equal(overview.summary.total, 10);
  assert.equal(overview.summary.byStatus.in_review, 1);
  assert.equal(overview.summary.completed, 0);
  const page = read('first', ids, { query: '报告' });
  assert.equal(page.nextOffset, 8);
  assert.equal(read('first', ids, { query: '报告', offset: page.nextOffset }).tasks.length, 1);
  const detail = read('first', ids, { taskId: task.id }).task;
  assert.deepEqual(detail.acceptance, ['检查横屏']);
  assert.equal(detail.completedOn, null);
  assert.equal(detail.truncated, true);
  assert.equal(detail.history, undefined);
  assert.equal(detail.plans, undefined);
  assert.throws(() => read('first', ids, { action: 'configure', enabled: true }));
  assert.throws(() => read('first', ids, { workspaceId: 'second' }));
  assert.throws(() => read('second', ids, { taskId: task.id }), { status: 404 });
  assert.throws(() => read('first', new Set(['b']), { taskId: task.id }), { status: 404 });
  sharing.set('a', false);
  assert.equal(read('first', ids, { overview: true }).summary.total, 9);
  assert.throws(() => read('first', ids, { taskId: task.id }), { status: 404 });
});
