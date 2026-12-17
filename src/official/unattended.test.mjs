import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createUnattendedReminders } from './unattended.mjs';
import { projectChatEvent } from './project-chat.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const events = new EventEmitter();
  const workspace = { id: 'project', path: process.cwd(), sessionIds: ['chat', 'other'] };
  const registry = { get: id => id === workspace.id ? workspace : undefined, archivedSessionIds: [] };
  const ctx = {
    workspaceRegistry: registry, logger: console,
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
    sessionQuery: {
      async observeSession() {
        return { header: { cwd: workspace.path }, events: [
          { type: projectChatEvent, data: { version: 2 } },
          { type: 'session/title', data: { title: '核对官网' } },
        ], [Symbol.dispose]() {} };
      },
    },
  };
  const state = { target: 'wechat-one', visible: true, running: false, status: 'completed' };
  const sent = [];
  const watches = [];
  const workers = {
    projectWorkerRunning: () => state.running,
    projectRun: (directory, conversationId, runId) => ({
      runId, status: state.status, verification: '测试待验证', reply: '结果 ' + runId + '。'.repeat(600),
    }),
  };
  const wechat = {
    unattendedDestination: () => state.target,
    async sendFollowup(destination, text, key, valid, signal) {
      await state.preflight;
      if (valid() && !signal.aborted) sent.push({ destination, text, key });
      return 'sent';
    },
  };
  const reminders = createUnattendedReminders(ctx, {
    workers, wechat, watchIdle: (id, enabled) => watches.push([id, enabled]),
    projects: { workspaceFor: () => workspace, accessibleConversationIds: () => state.visible ? workspace.sessionIds : [] },
  });
  t.after(reminders.close);
  function submit(runId, desktop = true) {
    reminders.changed('chat', true, { type: 'submitted', directory: workspace.path, runId, desktop });
  }
  function finish(runId, running = false) {
    reminders.changed('chat', running, { type: 'completed', runId, messageId: 'reply:' + runId });
  }
  return { reminders, watches, sent, state, registry, events, submit, finish, tick: ms => t.mock.timers.tick(ms) };
}

test('only the final successful desktop submission in a queue gets one bound preview', async t => {
  const { submit, finish, watches, sent, reminders, tick } = fixture(t);
  submit('first');
  submit('last');
  finish('first', true);
  finish('last');
  finish('last');
  reminders.read('chat', 'reply:first');
  reminders.read('other', 'reply:last');
  assert.deepEqual(watches, [['last', true]]);
  tick(180_000);
  await Promise.all([reminders.idleResult('first', true), reminders.idleResult('last', true), reminders.idleResult('last', true)]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].destination, 'wechat-one');
  assert.match(sent[0].text, /^Marina · 核对官网\n测试待验证\n结果 last。+…$/u);
  assert.ok(sent[0].text.length < 540);
  finish('last');
  assert.deepEqual(watches, [['last', true], ['last', false]]);
});

test('history, delegated runs, disabled settings, failures and explicit choices never start an idle watch', t => {
  const { submit, finish, state, watches, reminders } = fixture(t);
  finish('history');
  submit('marina', false);
  finish('marina');
  state.target = undefined;
  submit('disabled');
  state.target = 'wechat-one';
  finish('disabled');
  submit('failed');
  reminders.changed('chat', false);
  submit('manual');
  reminders.discard('manual');
  finish('manual');
  submit('opt-out');
  reminders.reset();
  finish('opt-out');
  assert.deepEqual(watches, []);
});

test('read, superseded, archived, deleted or revoked results cannot be sent on a late idle response', async t => {
  const { submit, finish, state, registry, events, watches, reminders, tick, sent } = fixture(t);
  const cases = ['read', 'new', 'archive', 'delete', 'cancel', 'reset', 'rebind', 'activity', 'failed', 'scope', 'stale', 'early'];
  for (const id of cases) {
    submit(id);
    finish(id);
    switch (id) {
      case 'read': reminders.read('chat', 'reply:' + id); break;
      case 'new': submit('newer'); break;
      case 'archive':
        events.emit('domain/changed', { domain: 'workspace', table: '', operation: 'put', value: { archivedSessionIds: ['chat'] } });
        break;
      case 'delete': registry.get('project').sessionIds.shift(); break;
      case 'cancel': reminders.discard(id); break;
      case 'reset': reminders.reset(); break;
      case 'rebind': state.target = 'replacement'; break;
      case 'failed': state.status = 'failed'; break;
      case 'scope': state.visible = false; break;
    }
    tick(id === 'early' ? 10 : id === 'stale' ? 600_000 : 180_000);
    await reminders.idleResult(id, id !== 'activity');
    assert.equal(sent.length, 0, id);
    registry.get('project').sessionIds = ['chat', 'other'];
    Object.assign(state, { target: 'wechat-one', visible: true, status: 'completed' });
  }
  assert.equal(watches.filter(([, enabled]) => enabled).length, cases.length);
});

test('reading, activity or a committed workspace change aborts delivery before the registry refresh', async t => {
  const { submit, finish, state, sent, reminders, tick, events, watches } = fixture(t);
  const workspace = { domain: 'workspace', table: 'workspaces', key: 'project' };
  for (const id of ['read', 'unlock', 'archive', 'remove', 'delete']) {
    submit(id);
    finish(id);
    tick(180_000);
    const gate = Promise.withResolvers();
    state.preflight = gate.promise;
    const pending = reminders.idleResult(id, true);
    await new Promise(resolve => setImmediate(resolve));
    if (id === 'read') reminders.read('chat', 'reply:' + id);
    if (id === 'unlock') await reminders.idleResult(id, false);
    if (id === 'archive') events.emit('domain/changed', { domain: 'workspace', table: '', operation: 'put',
      value: { archivedSessionIds: ['chat'] } });
    if (id === 'remove') events.emit('domain/changed', { ...workspace, operation: 'put',
      value: { path: process.cwd(), sessionIds: ['other'] } });
    if (id === 'delete') events.emit('domain/changed', { ...workspace, operation: 'deleted' });
    assert.deepEqual(watches.splice(0), [[id, true], [id, false]]);
    gate.resolve();
    await pending;
    assert.deepEqual(sent, []);
  }
});
