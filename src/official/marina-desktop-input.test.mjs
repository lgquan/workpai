import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { desktopInputGuard, desktopInputSource, glidePointer, traceDrag } from './marina-desktop-input.mjs';

function fixture() {
  const events = [];
  const guard = desktopInputGuard({
    point: { x: -20, y: 90 }, tick: 0,
    onPointer: event => events.push(event), onYield: state => events.push(state),
  });
  function poll(now, x, { tick = now, activity, input, movementTime = () => false } = {}) {
    return guard.observe({ position: { x, y: 90 }, activity: { tick, ...activity },
      input: input ?? { moved: true }, movementTime });
  }
  return { guard, poll, events };
}

function accelerate(t) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const delay = t.mock.method(timers, 'setTimeout', async ms => { now += ms; });
  syncBuiltinESMExports();
  t.after(() => {
    delay.mock.restore();
    syncBuiltinESMExports();
  });
  return ms => { now += ms; };
}

test('glide distance controls elapsed time and a stall skips missed moves', async t => {
  const advance = accelerate(t);
  const start = { x: 300, y: -80 };
  const landing = { x: -900, y: 820 };
  const signal = new AbortController().signal;
  const samples = [];
  const started = performance.now();
  await glidePointer(start, landing, signal, event => samples.push(event));
  assert.equal(performance.now() - started, 186);
  assert.ok(samples.length >= 8);
  let previous = start;
  for (const sample of samples) {
    assert.equal(sample.kind, 'move');
    assert.deepEqual(sample.landing, landing);
    assert.ok(sample.x < previous.x && sample.x > landing.x);
    assert.ok(sample.y > previous.y && sample.y < landing.y);
    previous = sample;
  }
  const began = performance.now();
  await glidePointer(start, { x: 301, y: -81 }, signal, assert.fail);
  assert.equal(performance.now(), began);
  await glidePointer(start, { x: 420, y: -80 }, signal, () => {});
  assert.ok(performance.now() - began >= 105 && performance.now() - began < 190);
  let count = 0;
  await glidePointer(start, landing, signal, () => { count++; advance(300); });
  assert.equal(count, 1);
});

test('a glide stops outside the button before a hover can change its appearance', async t => {
  accelerate(t);
  const signal = new AbortController().signal;
  const landing = { x: -300, y: 100 };
  const avoid = { x: 65, y: 35 };
  for (const start of [{ x: 80, y: 100 }, { x: -300, y: 480 }, { x: -500, y: -150 }]) {
    const samples = [];
    await glidePointer(start, landing, signal, move => samples.push(move), avoid);
    assert.ok(samples.length > 1);
    for (const { x, y } of samples) {
      assert.ok(Math.abs(x - landing.x) >= avoid.x || Math.abs(y - landing.y) >= avoid.y);
    }
  }
  await glidePointer({ x: -340, y: 100 }, landing, signal, assert.fail, avoid);
  await glidePointer(landing, landing, signal, assert.fail, avoid);
});

test('automatic travel scales with distance while precise drags pass through every bend', async t => {
  accelerate(t);
  const signal = new AbortController().signal;
  const start = { x: -12, y: 0 };
  const bend = { x: -12, y: 40 };
  const end = { x: 1228, y: 40 };
  await glidePointer(start, bend, signal, () => {});
  const shortTravel = performance.now();
  await glidePointer(start, end, signal, () => {});
  const longTravel = performance.now() - shortTravel;
  assert.ok(shortTravel > 0 && shortTravel < longTravel && longTravel < 200);
  const samples = [];
  await traceDrag([start, bend, bend, end], signal, action => samples.push(action));
  assert.ok(samples.some(({ x, y }) => x === bend.x && y === bend.y));
  assert.deepEqual(samples.at(-1), { kind: 'move', ...end, landing: end });
});

test('aborting mid-glide stops before the next sample', async t => {
  accelerate(t);
  const controller = new AbortController();
  const moves = [];
  await assert.rejects(glidePointer({ x: 0, y: 0 }, { x: 900, y: 50 }, controller.signal, event => {
    moves.push(event);
    controller.abort();
  }), { name: 'AbortError' });
  assert.equal(moves.length, 1);
});

test('hand motion leaves the last AI marker in place and never yields', () => {
  const { guard, poll, events } = fixture();
  const landing = { x: 700, y: 90 };
  for (const i of [1, 2, 3]) {
    const action = { kind: 'move', x: i * 100, y: 90, landing };
    guard.sent(action, i * 30);
    assert.equal(poll(i * 30, action.x, { input: {} }), undefined);
    assert.deepEqual(events.at(-1), action);
    assert.equal(poll(i * 30 + 5, action.x + 2), undefined);
  }
  for (const [i, x] of [303, 304, 305, 1100, -300].entries()) {
    assert.equal(poll(200 + i * 60, x), undefined);
    assert.deepEqual(events.at(-1), { kind: 'move', x: 300, y: 90, landing });
  }
  assert.equal(guard.yielding, false);
  assert.equal(events.length, 3);
});

test('automated motion keeps the pointer available, a manual move defers only physical use', t => {
  const advance = accelerate(t);
  const { guard, poll } = fixture();
  guard.sent({ kind: 'move', x: 50, y: 90 }, 3);
  poll(3, 50, { input: {} });
  assert.equal(guard.moving, false);
  poll(4, 51);
  advance(159);
  assert.equal(guard.moving, true);
  assert.equal(guard.yielding, false);
  advance(1);
  assert.equal(guard.moving, false);
});

test('a single poll can contain both an automated glide and user motion', () => {
  const { guard, poll, events } = fixture();
  guard.sent({ kind: 'move', x: 100, y: 90, landing: { x: 700, y: 90 } }, 10);
  assert.equal(poll(12, 101), undefined);
  assert.equal(guard.yielding, false);
  assert.deepEqual(events, [{ kind: 'move', x: 100, y: 90, landing: { x: 700, y: 90 } }]);
});

test('sent clicks and keys are distinguished from user activity during movement', () => {
  for (const interruption of [
    { input: { moved: true, keyboard: true } }, { input: { moved: true, buttons: true } },
    { activity: { clicking: true } }, { activity: { switching: true } },
  ]) {
    const { guard, poll } = fixture();
    guard.sent({ kind: 'click', x: 421, y: 90 }, 34);
    assert.equal(poll(35, 421, { tick: 34, input: {}, activity: { clicking: true } }), undefined);
    guard.sent({ kind: 'type', text: 'example' }, 1000, 1001);
    assert.equal(poll(1004, 421, { tick: 1001, input: {} }), undefined);
    assert.equal(poll(1010, 800), undefined);
    assert.equal(poll(1020, 820, interruption), undefined);
    assert.equal(guard.yielding, true);
    assert.equal(poll(1030, 820, { input: { unknown: true } }), 'activity');
  }
});

test('a held button, wheel or typing postpones resumption, ordinary motion does not', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { guard, poll, events } = fixture();
  poll(1, 120, { input: { buttons: true } });
  now = 1500;
  poll(1, 120, { activity: { clicking: true }, input: {} });
  now = 1980;
  poll(2, 120, { input: { buttons: true } });
  now = 2570;
  poll(3, 120, { input: { keyboard: true } });
  now = 3569;
  poll(4, 121);
  assert.deepEqual(events, [true]);
  assert.equal(guard.yielding, true);
  now = 3570;
  poll(5, 122);
  poll(6, 123);
  assert.deepEqual(events, [true, false]);
  assert.equal(guard.yielding, false);
});

test('RDP coalesced motion and screen-edge movement do not pause or mask Esc', () => {
  const { guard, poll, events } = fixture();
  const movementTime = (point, tick) => point.x === -50 && tick === 70;
  assert.equal(poll(60, -50, { input: {}, movementTime }), undefined);
  assert.equal(poll(70, -50, { input: {}, movementTime }), undefined);
  assert.deepEqual(events, []);
  poll(80, -50, { input: {}, movementTime });
  assert.equal(guard.yielding, true);
  assert.equal(poll(90, 30, { activity: { escape: true } }), 'escape');
});

test('a motion packet arriving before its timestamp only accounts for the next poll', () => {
  const { guard, poll } = fixture();
  assert.equal(poll(1, 120, { tick: 0 }), undefined);
  assert.equal(poll(2, 120, { input: {} }), undefined);
  assert.equal(guard.yielding, false);
  poll(3, 120, { input: {} });
  assert.equal(guard.yielding, true);
});

test('Ctrl/Alt gate input while the shortcut is resolved, Esc takes priority', () => {
  const { guard, poll, events } = fixture();
  assert.equal(poll(3, -20, { activity: { modifier: true }, input: { keyboard: true } }), undefined);
  assert.equal(guard.yielding, true);
  assert.equal(poll(750, -20, { activity: { modifier: true }, input: {} }), undefined);
  assert.deepEqual(events, [true]);
  assert.equal(poll(760, -20, { activity: { escape: true }, input: { keyboard: true } }), 'escape');
  assert.equal(poll(770, -20, { input: {} }), undefined);
  assert.equal(guard.yielding, true);
});

test('the local event source reads keyboard headers only and detects wheels during movement', () => {
  const packets = [];
  let current;
  const subscriptions = [];
  const api = {
    GetRegisteredRawInputDevices: () => 0,
    RegisterRawInputDevices(devices) {
      subscriptions.push([devices.readUInt32LE(4), devices.readUInt32LE(20)]);
      return 1;
    },
    CreateWindowExW: () => 123,
    DestroyWindow: handle => assert.equal(handle, 123),
    PeekMessageW(message, hwnd, min, max) {
      assert.equal(hwnd, 123);
      assert.equal(min, max);
      message.writeUInt32LE(0xff, 8);
      current = packets.shift();
      return !!current;
    },
    GetMessageExtraInfo: () => current.tag ?? 0,
    DefWindowProcW: () => {},
    GetRawInputData(handle, request, input, size) {
      if (request === 0x10000005) {
        assert.equal(size[0], 24);
        input.writeUInt32LE(current.keyboard ? 1 : 0);
        input.writeBigUInt64LE(current.device ?? 0n, 8);
        return 24;
      }
      assert.equal(request, 0x10000003);
      assert.equal(current.keyboard, undefined);
      assert.equal(size[0], 48);
      input.writeInt32LE(current.dx ?? 0, 36);
      input.writeUInt16LE(current.buttons ?? 0, 28);
      input.writeUInt32LE(current.tag ?? 0, 44);
      return 48;
    },
  };
  const create = desktopInputSource({ func: signature => api[signature.match(/__stdcall (\w+)/u)[1]] });
  const source = create(118);
  packets.push({ dx: 1, buttons: 1, tag: 118 });
  assert.deepEqual(source.poll(), { moved: false, keyboard: false, buttons: false });
  const injected = { keyboard: true, tag: 118 };
  packets.push(injected, injected);
  assert.equal(source.poll().keyboard, false);
  for (const other of [{ ...injected, device: 42n }, { keyboard: true, tag: 119 }, { keyboard: true }]) {
    packets.push(injected, other, injected);
    assert.equal(source.poll().keyboard, true);
  }
  for (const buttons of [1, 2, 0x400, 0x800]) {
    packets.push({ dx: 2 }, { buttons }, { keyboard: true });
    assert.deepEqual(source.poll(), { moved: true, keyboard: true, buttons: true });
  }
  source.close();
  assert.deepEqual(subscriptions, [[0x100, 0x100], [1, 1]]);
});
