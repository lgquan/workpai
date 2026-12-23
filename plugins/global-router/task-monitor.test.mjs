import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTaskMonitor } from './task-monitor.mjs';
import { sendMarinaRelay } from '../../src/official/marina-relay.mjs';
import { EventEmitter } from 'node:events';

const item = { runId: 'first', workspaceId: 'workspace', directory: 'project', conversationId: 'chat', origin: 'marina', destination: 'desktop' };

test('monitor recovers exact turns, deduplicates interaction alerts and drops inaccessible or cancelled watches', async t => {
  let saved;
  const events = new Map();
  const ctx = { storageDomain: { open: async () => ({ table: () => ({ get: () => structuredClone(saved),
    put: (_, rows) => { saved = structuredClone(rows); } }) }) },
    on(name, fn) { events.set(name, fn); return () => events.delete(name); }, logger: console };
  const runs = new Map([[item.runId, { phase: 'question', questions: [{ id: 'a' }] }]]);
  const deliveries = [];
  const start = () => createTaskMonitor(ctx, { read: row => runs.get(row.runId),
    deliver: async (row, run, id, valid) => {
      assert.ok(valid());
      deliveries.push([row.runId, run.phase, id]);
      return run.phase === 'failed' ? 'retry' : 'sent';
    } });
  let monitor = await start();
  t.after(() => monitor.close());
  await Promise.all([monitor.follow(item), monitor.follow(item)]);
  await delay(200);
  assert.equal(saved.length, 1);
  assert.equal(deliveries.length, 1);
  await monitor.close();
  monitor = await start();
  await delay(200);
  assert.equal(deliveries.length, 1);
  runs.set('first', { phase: 'failed', status: 'failed' });
  events.get('workpai/project-worker-changed')('chat');
  await delay(200);
  assert.equal(saved.length, 1);
  monitor.refresh();
  await delay(200);
  assert.equal(deliveries.length, 3);
  assert.equal(deliveries[1][2], deliveries[2][2]);
  await monitor.cancel('first', 'desktop');
  await monitor.follow({ ...item, runId: 'gone' });
  runs.set('second', { phase: 'completed', status: 'completed' });
  await monitor.follow({ ...item, runId: 'second' });
  await delay(200);
  assert.equal(deliveries.length, 4);
  assert.equal(deliveries.at(-1)[0], 'second');
  assert.deepEqual(saved, []);
});

async function simulatedMonitor(t, deliver) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const events = new EventEmitter();
  let saved;
  const table = { get: () => structuredClone(saved), put: (_, rows) => { saved = structuredClone(rows); } };
  const ctx = {
    storageDomain: { open: async () => ({ table: () => table }) },
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn); },
    logger: console,
  };
  const runs = new Map();
  const start = () => createTaskMonitor(ctx, { read: row => runs.get(row.runId), deliver });
  let monitor = await start();
  t.after(() => monitor.close());
  async function tick(ms = 120) {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  }
  async function change(run) {
    runs.set(item.runId, run);
    events.emit('workpai/project-worker-changed', item.conversationId);
    await tick();
  }
  async function restart() {
    await monitor.close();
    monitor = await start();
    await tick();
    return monitor;
  }
  return { monitor, saved: table.get, runs, tick, change, restart, events, ctx, table };
}

test('pending work covers registration, reservation, user interaction and report retry until delivery', async t => {
  let retry = true;
  const state = await simulatedMonitor(t, (_row, run) => run.status === 'completed' && retry ? 'retry' : 'sent');
  const pending = () => state.monitor.hasPending(origin => origin === item.origin);
  const reservation = state.monitor.reserve(item);
  assert.equal(pending(), true);
  const release = await reservation;
  await state.tick();
  assert.equal(pending(), true);
  release();
  await state.change({ phase: 'question', questions: [{ id: 'q' }] });
  assert.equal(pending(), true);
  await state.change({ phase: 'approval', approvalIds: ['approval'] });
  assert.equal(pending(), true);
  await state.change({ status: 'completed' });
  assert.equal(pending(), true);
  retry = false;
  state.monitor.refresh();
  await state.tick();
  assert.equal(pending(), false);
  await assert.rejects(state.monitor.follow(item, () => { throw new Error('expired'); }), /expired/);
  assert.equal(pending(), false);
});

test('once acknowledged, a failed cursor or removal write retries storage alone', async t => {
  const sent = [];
  const state = await simulatedMonitor(t, (_row, run) => { sent.push(run.phase); return 'sent'; });
  const put = state.table.put;
  const fail = () => { throw new Error('storage unavailable'); };
  await state.monitor.follow(item);
  state.table.put = fail;
  await state.change({ phase: 'question', questions: [{ id: 'q' }] });
  await state.change({ phase: 'completed', status: 'completed' });
  assert.deepEqual(sent, ['question']);
  assert.equal(state.saved()[0].lastEvent, undefined);
  state.table.put = put;
  state.monitor.refresh();
  await state.tick();
  assert.equal(state.saved()[0].lastEvent, 'question:q');
  state.table.put = fail;
  await state.tick();
  assert.deepEqual(sent, ['question', 'completed']);
  state.table.put = put;
  state.monitor.refresh();
  await state.tick();
  assert.deepEqual(state.saved(), []);
  assert.deepEqual(sent, ['question', 'completed']);
});

test('an acknowledged notification belongs only to its original subscription', async t => {
  const sent = [];
  const state = await simulatedMonitor(t, (_row, _run, id) => { sent.push(id); return 'sent'; });
  const put = state.table.put;
  await state.monitor.follow(item);
  state.table.put = () => { throw new Error('storage unavailable'); };
  await state.change({ status: 'completed' });
  state.table.put = put;
  await state.monitor.cancel(item.runId, item.destination);
  await state.monitor.follow(item);
  await state.tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(state.saved(), []);
});

test('an unchanged health alert is delivered once even across a question and restart', async t => {
  const sent = [];
  const state = await simulatedMonitor(t, (_row, run, key) => { sent.push(key); return 'sent'; });
  const idle = { status: 'running', phase: 'model', health: { alertId: 'idle' } };
  await state.monitor.follow(item);
  await state.change(idle);
  await state.change({ ...idle, phase: 'question', questions: [{ id: 'question' }] });
  await state.change(idle);
  await state.restart();
  assert.equal(sent.length, 2);
  await state.change({ ...idle, health: { alertId: 'new-issue' } });
  await state.change({ ...idle, status: 'completed' });
  assert.equal(new Set(sent).size, 4);
  assert.deepEqual(state.saved(), []);
});

test('a pending question does not block another delivery and expires when answered elsewhere', async t => {
  const sent = [];
  const inbox = { nextTurn: [], nextStep: [], remove(id) { this.nextTurn = this.nextTurn.filter(row => row.id !== id); } };
  const agent = { inbox, session: { snapshotEvents: () => [] }, followup: message => inbox.nextTurn.push(message) };
  const state = await simulatedMonitor(t, async (row, run, id, valid, signal) => {
    if (run.phase === 'question') {
      await sendMarinaRelay(state.ctx, agent, { id, text: 'question', waitForReply: true, signal });
    }
    if (!valid()) return 'retry';
    sent.push(row.runId);
    return 'sent';
  });
  await state.monitor.follow(item);
  await state.monitor.follow({ ...item, runId: 'another' });
  state.runs.set('another', { status: 'completed' });
  await state.change({ phase: 'question', questions: [{ id: 'q' }] });
  assert.deepEqual(sent, ['another']);
  assert.equal(inbox.nextTurn.length, 1);
  await state.change({ status: 'failed' });
  await state.tick();
  assert.equal(inbox.nextTurn.length, 0);
  assert.deepEqual(sent, ['another', 'first']);
  assert.deepEqual(state.saved(), []);
  assert.equal(state.events.listenerCount('session/event'), 0);
});

test('reserved watches survive a crash only for an accepted run', async t => {
  const sent = [];
  const state = await simulatedMonitor(t, row => { sent.push(row.runId); return 'sent'; });
  await state.monitor.reserve(item);
  await state.monitor.reserve({ ...item, runId: 'missing' });
  await state.change({ status: 'completed' });
  assert.equal(state.saved().length, 2);
  assert.deepEqual(sent, []);
  await state.restart();
  assert.deepEqual(sent, ['first']);
  assert.deepEqual(state.saved(), []);
});

test('cancel and shutdown abort only their own pending relay and keep unfinished watches for restart', async t => {
  const interrupted = [];
  const state = await simulatedMonitor(t, (row, _run, _id, _valid, signal) => new Promise(resolve => {
    signal.addEventListener('abort', () => {
      interrupted.push([row.runId, signal.reason]);
      resolve('retry');
    }, { once: true });
  }));
  await state.monitor.follow(item);
  await state.monitor.follow({ ...item, runId: 'another' });
  state.runs.set('another', { status: 'failed' });
  await state.change({ status: 'completed' });
  await state.monitor.cancel(item.runId, item.destination);
  await state.monitor.close();
  assert.deepEqual(interrupted, [['first', 'invalidated'], ['another', 'closing']]);
  assert.deepEqual(state.saved().map(row => row.runId), ['another']);
  assert.deepEqual(state.events.eventNames(), []);
});

test('repeated worker wakeups respect delivery retry spacing and keep the original client id', async t => {
  const sent = [];
  const state = await simulatedMonitor(t, (_row, _run, id) => { sent.push(id); return sent.length === 1 ? 'retry' : 'sent'; });
  await state.monitor.follow(item);
  await state.change({ status: 'completed' });
  await state.change({ status: 'completed' });
  assert.equal(sent.length, 1);
  await state.tick(30_000);
  await state.tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.deepEqual(state.saved(), []);
});

test('an unconfirmed fallback resumes at channel delivery after restart', async t => {
  const retries = [];
  const state = await simulatedMonitor(t, (row, _run, id) => {
    retries.push(row.fallbackEvent === id);
    return retries.length === 1 ? 'retry-fallback' : 'sent';
  });
  await state.monitor.follow(item);
  await state.change({ status: 'failed' });
  await state.change({ status: 'failed' });
  await state.restart();
  assert.deepEqual(retries, [false, true]);
  assert.deepEqual(state.saved(), []);
});
