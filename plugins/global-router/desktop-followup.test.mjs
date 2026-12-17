import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createManagement } from './management.mjs';

const endpoint = 'https://workpai.test/api/workpai-followup';

// Exercise the menu handler through its real management and monitor wiring.
async function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const events = new EventEmitter();
  const workspace = { id: 'project', path: '/project', title: '官网', sessionIds: ['chat', 'other', 'idle'] };
  const run = { conversationId: 'chat', runId: 'first', status: 'running', phase: 'model' };
  const runs = [run];
  const archived = [];
  const records = [];
  const delivered = [];
  const state = { binding: 'private-binding', visible: [...workspace.sessionIds] };
  let saved = [];
  const table = {
    get: () => structuredClone(saved),
    put(_key, rows) { saved = structuredClone(rows); },
  };
  const ctx = {
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
    storageDomain: { open: async () => ({ table: () => table }) },
    workspaceRegistry: { get: id => id === workspace.id ? workspace : undefined, archivedSessionIds: archived },
    logger: { warn() {} },
  };
  const projects = {
    workspaceFor: id => workspace.sessionIds.includes(id) ? workspace : undefined,
    accessibleConversationIds: () => state.visible,
  };
  const services = {
    projectActivity: () => runs,
    projectRun: (_path, id, runId) => runs.find(row => row.conversationId === id && row.runId === runId),
    followups: {
      conversationId: id => id === 'workpai-claude-view' ? 'chat' : id,
      desktopTarget: () => state.binding,
      accepts: target => target === 'desktop' || target === state.binding,
      send(target, _text, _key, valid, item) {
        if (!valid()) return 'expired';
        delivered.push([item.runId, target]);
        return 'sent';
      },
    },
  };
  const lifecycle = {
    current: id => id === 'marina', reportSession: id => id,
    openDesktop: async () => ({ sessionId: 'marina' }),
    async locate(workspaceId, conversationId, _signal, record) {
      state.duringLookup?.();
      record([{ workspaceId, conversationId }]);
      return { title: '首页' };
    },
    recordDesktop(origin, references) { records.push({ origin, references }); },
  };
  const start = () => createManagement(ctx, services, projects, lifecycle);
  let management = await start();
  t.after(() => management.close());
  async function restart() {
    await management.close();
    management = await start();
  }
  async function menu(id = 'chat') {
    const response = await management.handleDesktop(new Request(endpoint + '?conversationId=' + id));
    assert.equal(response.status, 200);
    return response.json();
  }
  async function select({ conversationId, runId, bindingVersion }, channel, status = 200) {
    const response = await management.handleDesktop(new Request(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId, runId, channel, bindingVersion: channel === 'wechat' ? bindingVersion : undefined }),
    }));
    assert.equal(response.status, status);
    return response.json();
  }
  async function tick() {
    events.emit('workpai/project-worker-changed', 'chat');
    t.mock.timers.tick(120);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { state, run, runs, archived, records, delivered, table, restart, menu, select, tick };
}

test('the projected header follows the running turn first, then the oldest queued turn', async t => {
  const { run, runs, records, menu, select, table } = await fixture(t);
  runs.unshift({ ...run, conversationId: 'other', runId: 'foreign' },
    { ...run, status: 'queued', createdAt: '2026-12-17T02:00:00Z', runId: 'third' },
    { ...run, status: 'queued', createdAt: '2026-12-17T01:00:00Z', runId: 'second' });
  const header = await menu('workpai-claude-view');
  assert.deepEqual(header, await menu());
  assert.equal(header.conversationId, 'chat');
  assert.equal(header.runId, 'first');
  assert.equal((await select(header, 'desktop')).channel, 'desktop');
  assert.deepEqual(records, [{ origin: 'marina', references: [{ workspaceId: 'project', conversationId: 'chat' }] }]);
  run.status = 'completed';
  const queued = await menu();
  assert.equal(queued.runId, 'second');
  assert.equal(queued.channel, undefined);
  assert.equal((await select(header, 'cancel', 409)).code, 'run_unavailable');
  assert.deepEqual(table.get().map(row => row.runId), ['first']);
});

test('archived, hidden, idle and non-Worker conversations have no selectable run', async t => {
  const { state, archived, run, menu, select, table } = await fixture(t);
  const initial = await menu();
  for (const id of ['idle', 'marina']) assert.equal((await menu(id)).runId, undefined);
  archived.push('chat');
  assert.equal((await menu()).runId, undefined);
  await select(initial, 'desktop', 409);
  archived.pop();
  state.visible = [];
  assert.equal((await menu()).runId, undefined);
  await select(initial, 'wechat', 409);
  state.visible = ['chat'];
  state.duringLookup = () => { run.runId = 'next'; };
  assert.equal((await select(initial, 'desktop', 409)).code, 'run_unavailable');
  run.phase = 'stopping';
  assert.equal((await menu()).runId, undefined);
  assert.deepEqual(table.get(), []);
});

test('a missing, disconnected or replaced WeChat binding cannot take over a desktop reminder', async t => {
  const { state, menu, select, table } = await fixture(t);
  const original = await menu();
  assert.ok(original.bindingVersion);
  assert.ok(!JSON.stringify(original).includes(state.binding));
  state.binding = undefined;
  const unbound = await menu();
  assert.equal(unbound.wechatAvailable, false);
  assert.equal(unbound.bindingVersion, undefined);
  await select(unbound, 'desktop');
  for (const snapshot of [original, unbound]) {
    assert.equal((await select(snapshot, 'wechat', 409)).code, 'wechat_unavailable');
  }
  state.binding = 'replacement';
  await select(original, 'wechat', 409);
  await select(unbound, 'wechat', 409);
  const current = await menu();
  state.duringLookup = () => { state.binding = 'changed-again'; };
  assert.equal((await select(current, 'wechat', 409)).code, 'wechat_unavailable');
  assert.deepEqual(table.get().map(row => row.destination), ['desktop']);
});

test('switching channels survives restart, deduplicates alerts and sends one final report', async t => {
  const { state, run, menu, select, table, restart, tick, delivered } = await fixture(t);
  const initial = await menu();
  await select(initial, 'desktop');
  await Promise.all([select(initial, 'wechat'), select(initial, 'wechat')]);
  assert.deepEqual(table.get().map(row => row.destination), [state.binding]);
  Object.assign(run, { phase: 'approval', approvalIds: ['approve'] });
  await tick();
  await restart();
  const reopened = await menu();
  assert.equal(reopened.channel, 'wechat');
  await select(reopened, 'wechat');
  await tick();
  assert.deepEqual(delivered, [['first', state.binding]]);
  Object.assign(run, { status: 'completed', phase: 'completed', reply: '已完成' });
  await tick();
  assert.deepEqual(delivered, [['first', state.binding], ['first', state.binding]]);
  assert.deepEqual(table.get(), []);
});

test('failed switches preserve the original channel and cancel removes only the selected turn', async t => {
  const { run, runs, menu, select, table, tick, delivered } = await fixture(t);
  const other = { ...run, conversationId: 'other', runId: 'second' };
  runs.push(other);
  const initial = await menu();
  await select(initial, 'desktop');
  await select(await menu('other'), 'desktop');
  const put = table.put;
  table.put = () => { throw new Error('storage unavailable'); };
  await select(initial, 'wechat', 500);
  assert.equal((await menu()).channel, 'desktop');
  assert.deepEqual(table.get().map(row => row.destination), ['desktop', 'desktop']);
  table.put = put;
  assert.equal((await select(initial, 'cancel')).channel, undefined);
  assert.equal(run.status, 'running');
  run.status = 'completed';
  other.status = 'completed';
  await tick();
  assert.deepEqual(delivered, [['second', 'desktop']]);
});
