import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { superviseHost, watchHost } from './host-health.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const powerMonitor = new EventEmitter();
  const requests = [];
  const changes = [];
  const monitor = watchHost({ powerMonitor, probe: id => requests.push(id), onChange: state => changes.push(state) });
  t.after(monitor.close);
  function tick(count) {
    for (let i = 0; i < count; i++) t.mock.timers.tick(15_000);
  }
  return { monitor, requests, changes, powerMonitor, tick };
}

test('host probes coalesce, recover only from matching replies and distinguish disconnection', t => {
  const { monitor, requests, changes, tick, powerMonitor } = fixture(t);
  tick(3);
  assert.deepEqual(changes, []);
  tick(12);
  assert.deepEqual(requests, [1]);
  assert.deepEqual(changes, ['unresponsive']);
  monitor.acknowledge(0);
  assert.deepEqual(changes, ['unresponsive']);
  monitor.acknowledge(1);
  tick(1);
  assert.deepEqual(requests, [1, 2]);
  monitor.disconnect();
  monitor.disconnect();
  monitor.acknowledge(2);
  tick(20);
  assert.deepEqual(changes, ['unresponsive', 'connected', 'disconnected']);
  assert.equal(powerMonitor.listenerCount('resume'), 0);
});

test('wake and clock jumps invalidate old probes, intentional shutdown stays quiet', t => {
  const { monitor, requests, changes, tick, powerMonitor } = fixture(t);
  tick(3);
  powerMonitor.emit('suspend');
  tick(48);
  powerMonitor.emit('resume');
  assert.deepEqual(requests, [1, 2]);
  monitor.acknowledge(1);
  tick(2);
  assert.deepEqual(requests, [1, 2]);
  t.mock.timers.tick(3_600_000);
  assert.ok(requests.length >= 3);
  monitor.close();
  monitor.disconnect();
  tick(6);
  assert.deepEqual(changes, []);
  assert.equal(powerMonitor.listenerCount('suspend'), 0);
});

function recovery(t) {
  const children = [];
  const changes = [];
  const ui = { allowed: true, restarts: 0 };
  const service = superviseHost({
    canRestart: () => ui.allowed,
    onChange: state => changes.push(state),
    onRestart: () => ui.restarts++,
    start(report) {
      const exit = Promise.withResolvers();
      const ready = Promise.withResolvers();
      const child = {
        report, exit, ready, closed: exit.promise, requests: [],
        boot: () => ready.promise,
        fetch: request => child.requests.push(request),
        openStream: () => child,
        close: () => exit.resolve(),
      };
      children.push(child);
      return child;
    },
  });
  t.after(service.close);
  return { service, children, changes, ui };
}

test('a single restart requires exit, starts a fresh host and never replays the last request', async t => {
  const { service, children, changes, ui } = recovery(t);
  const original = children[0];
  service.fetch('write');
  original.report('unresponsive');
  await nextTurn();
  assert.equal(children.length, 1);
  original.report('disconnected');
  original.report('disconnected');
  await nextTurn();
  assert.equal(children.length, 1);
  original.exit.resolve();
  await nextTurn();
  assert.equal(children.length, 2);
  assert.equal(ui.restarts, 0);
  children[1].ready.resolve();
  await nextTurn();
  assert.equal(ui.restarts, 1);
  assert.deepEqual(children[1].requests, []);
  assert.equal(service.openStream(), children[1]);
  service.fetch('read');
  assert.deepEqual(children[1].requests, ['read']);
  original.report('disconnected');
  children[1].report('disconnected');
  children[1].exit.resolve();
  await nextTurn();
  assert.equal(children.length, 2);
  assert.deepEqual(changes, ['unresponsive', 'recovering', 'connected', 'disconnected']);
});

test('startup, update, call and shutdown guards are rechecked across the exit boundary', async t => {
  for (const guard of ['initial', 'before-exit', 'quit']) {
    const { service, children, changes, ui } = recovery(t);
    if (guard === 'initial') ui.allowed = false;
    children[0].report('disconnected');
    if (guard === 'before-exit') ui.allowed = false;
    if (guard === 'quit') await service.close();
    children[0].exit.resolve();
    await nextTurn();
    assert.equal(children.length, 1);
    assert.equal(ui.restarts, 0);
    assert.equal(changes.at(-1), guard === 'quit' ? 'recovering' : 'disconnected');
  }
});

test('a missing close and a failed replacement boot both require manual recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stuck = recovery(t);
  stuck.children[0].report('disconnected');
  t.mock.timers.tick(30_000);
  await nextTurn();
  stuck.children[0].exit.resolve();
  await nextTurn();
  assert.deepEqual(stuck.changes, ['recovering', 'disconnected']);
  assert.equal(stuck.children.length, 1);
  const failed = recovery(t);
  failed.children[0].report('disconnected');
  failed.children[0].exit.resolve();
  await nextTurn();
  failed.children[1].ready.reject(new Error('boot failed'));
  await nextTurn();
  assert.deepEqual(failed.changes, ['recovering', 'disconnected']);
  assert.equal(failed.ui.restarts, 0);
});

test('a slow replacement reports the wait and can still finish without being killed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { children, changes, ui } = recovery(t);
  children[0].report('disconnected');
  children[0].exit.resolve();
  await nextTurn();
  t.mock.timers.tick(60_000);
  assert.deepEqual(changes, ['recovering', 'unresponsive']);
  assert.equal(ui.restarts, 0);
  children[1].ready.resolve();
  await nextTurn();
  assert.deepEqual(changes, ['recovering', 'unresponsive', 'connected']);
  assert.equal(ui.restarts, 1);
});
