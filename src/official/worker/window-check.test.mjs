import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindowCheck } from './window-check.mjs';

const window = { title: 'Test window', pid: 40, started: 'first', hwnd: '123' };
const inspect = { title: window.title, action: 'inspect' };

test('a late approval cannot open the test window after cancellation', async () => {
  const task = new AbortController();
  const pending = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const check = createWindowCheck({
    signal: task.signal,
    driver: async () => ({ resolveWindow: () => window, createWindowSession: () => assert.fail('Consent expired') }),
    approve(_, signal) { pending.resolve(signal); return answer.promise; },
  });
  const result = check.run(inspect);
  const signal = await pending.promise;
  task.abort();
  assert.equal(signal.aborted, true);
  answer.resolve(true);
  assert.equal((await result).status, 'skipped');
  await assert.rejects(check.run(inspect), /已结束/);
});

test('a test session serializes actions, rejects recycled window handles and releases control on takeover', async t => {
  let target = window;
  let takeover;
  let closed = 0;
  const entering = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const check = createWindowCheck({
    signal: t.signal, approve: async () => true,
    driver: async () => ({
      resolveWindow: () => target,
      createWindowSession({ onRevoke }) {
        takeover = onRevoke;
        return {
          async run({ action }) {
            if (action === 'inspect') return { controls: [] };
            entering.resolve();
            return pending.promise;
          },
          close() { closed++; },
        };
      },
    }),
  });
  const click = { title: window.title, action: 'invoke', target: 'save' };
  await assert.rejects(check.run(click), /inspect/);
  await check.run(inspect);
  assert.equal(check.screenshotTarget(window.title), window.hwnd);
  target = { ...window, started: 'replaced' };
  assert.throws(() => check.screenshotTarget(window.title), /已变化/);
  target = window;
  const result = check.run(click);
  await entering.promise;
  await assert.rejects(check.run(click), /上一条/);
  assert.throws(() => check.screenshotTarget(window.title), /授权/);
  takeover();
  pending.resolve({ controls: [] });
  await assert.rejects(result, /已停止/);
  await assert.rejects(check.run(inspect), /已结束/);
  await check.close();
  assert.equal(closed, 1);
});

const fill = { title: window.title, action: 'setValue', target: 'Note', value: 'sample' };
const field = { role: 'Edit', automationId: 'Note', value: 'before' };

function controlledFixture(t, { resolveWindow = () => window, windowAppId, approval, write, read, handoff } = {}) {
  const events = [];
  const check = createWindowCheck({
    signal: t.signal, controlled: true,
    approve(target, signal, step, control) {
      events.push('approve:' + step.action);
      return approval ? approval(target, signal, step, control) : true;
    },
    handoff(target, waiting) {
      assert.equal(target, window);
      assert.equal(waiting.aborted, false);
      events.push('handoff');
      return handoff?.();
    },
    record(target, action, outcome) { events.push(action + ':' + outcome); },
    driver: async () => ({ resolveWindow, windowAppId, createWindowSession({ controlled }) {
      assert.equal(controlled, true);
      return {
        async run(step, signal, approve) {
          if (step.action === 'inspect') return read ? read() : { controls: [field] };
          if (!await approve(field, signal)) return { status: 'skipped' };
          events.push('dispatch');
          return write ? write() : { dispatched: true, controls: [{ ...field, value: step.value }] };
        },
        withApproval: (callback, signal) => callback(signal, () => events.push('verified')),
        close() { events.push('close'); },
      };
    } }),
  });
  t.after(() => check.close());
  return { check, events };
}

test('controlled actions require a fresh approval, report the previous control and stop on denial', async t => {
  const { check, events } = controlledFixture(t, {
    approval(_target, _signal, step, control) {
      if (step.action === 'inspect') return true;
      assert.equal(control, field);
      return step.value === fill.value;
    },
  });
  await assert.rejects(check.run(fill), /inspect/);
  for (const bad of [{ ...fill, code: 'run' }, { ...fill, action: 'clickPoint' }, { ...fill, target: 'Password' }]) {
    await assert.rejects(check.run(bad), /有效/);
  }
  await check.run(inspect);
  const result = await check.run(fill);
  assert.equal(result.before.value, 'before');
  assert.equal(result.controls[0].value, fill.value);
  assert.equal(result.dispatched, true);
  assert.equal((await check.run({ ...fill, value: 'denied' })).status, 'skipped');
  await assert.rejects(check.run(fill), /已结束/);
  assert.deepEqual(events, ['approve:inspect', 'inspect:completed', 'approve:setValue', 'dispatch',
    'setValue:completed', 'approve:setValue', 'close', 'setValue:denied']);
});

test('a same-title replacement, changed owner or unavailable window invalidates the approval permanently', async t => {
  const original = { ...window, thread: 22, path: 'example.exe', appId: 'example' };
  for (const change of [{ hwnd: '124' }, { started: 'next' }, { thread: 23 }, { path: 'other.exe' },
    { appId: 'other' }, { title: 'Renamed' }, null]) {
    let current = original;
    const { check, events } = controlledFixture(t, {
      resolveWindow() {
        // The Windows resolver rejects minimized, closed and non-unique targets.
        if (!current) throw new Error('No unique restored window');
        return current;
      },
      approval(_target, _signal, step) {
        if (step.action === 'setValue') current = change && { ...original, ...change };
        return true;
      },
    });
    await check.run(inspect);
    assert.equal((await check.run(fill)).status, 'failed');
    current = original;
    assert.equal(check.revoked, true);
    await assert.rejects(check.run(inspect), /已结束/);
    await assert.rejects(check.capture(window.title, t.signal, assert.fail), /已停止/);
    assert.equal(events.includes('dispatch'), false);
    assert.equal(events.filter(event => event === 'close').length, 1);
  }
});

test('a different hosted app cannot inherit the same window and process after approval', async t => {
  let app = 'first!App';
  const { check, events } = controlledFixture(t, { windowAppId: () => app, approval(target, _signal, step) {
    assert.equal(target.windowAppId, 'first!App');
    if (step.action === 'setValue') app = 'second!App';
    return true;
  } });
  assert.equal((await check.run(inspect)).status, 'completed');
  assert.equal((await check.run(fill)).status, 'failed');
  assert.equal(check.revoked, true);
  assert.ok(!events.includes('dispatch'));
});

test('a failed post-write read is uncertain, closes the session and prevents replay', async t => {
  const { check, events } = controlledFixture(t, { write() { throw new Error('helper output: private'); } });
  await check.run(inspect);
  const result = await check.run(fill);
  assert.equal(result.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /private|sample/u);
  await assert.rejects(check.run(fill), /已结束/);
  assert.equal(events.filter(x => x === 'dispatch').length, 1);
});

test('a verification prompt after a dispatch requests handoff without claiming success', async t => {
  const { check, events } = controlledFixture(t, { write() {
    throw Object.assign(new Error('private'), { code: 'WINDOW_HANDOFF_REQUIRED' });
  } });
  await check.run(inspect);
  assert.equal(check.revoked, false);
  assert.equal((await check.run(fill)).status, 'unknown');
  assert.equal(check.revoked, true);
  assert.deepEqual(events.slice(-3), ['close', 'handoff', 'setValue:unknown']);
});

test('automatic and explicit handoff close the helper before waiting and never re-open it', async t => {
  for (const automatic of [true, false]) {
    const { check, events } = controlledFixture(t, { read: automatic && (() => {
      throw Object.assign(new Error('private'), { code: 'WINDOW_HANDOFF_REQUIRED' });
    }) });
    if (!automatic) await check.run(inspect);
    const result = await check.run(automatic ? inspect : { ...inspect, action: 'handoff' });
    assert.equal(result.status, 'handoff');
    assert.deepEqual(events.slice(-3, -1), ['close', 'handoff']);
    await assert.rejects(check.run(inspect), /已结束/);
    await assert.rejects(check.capture(window.title, t.signal, assert.fail), /已停止/);
  }
});

test('capture excludes commands and discards a frame when the window changes mid-capture', async t => {
  let current = window;
  const { check } = controlledFixture(t, { resolveWindow: () => current });
  await check.run(inspect);
  await assert.rejects(check.capture(window.title, t.signal, async (hwnd, _signal, verify) => {
    assert.equal(hwnd, window.hwnd);
    await assert.rejects(check.run(fill), /上一条/);
    await verify();
    current = { ...window, pid: 125 };
    return { png: 'discard' };
  }), /已停止/);
  await assert.rejects(check.run(inspect), /已结束/);
});
