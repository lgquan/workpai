import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { desktopActivity, desktopUnlocked, trackVoiceFocus } from './windows-target.mjs';

test('only window approvals request the foreground root owner, and an unknown owner never gets an exemption', () => {
  let queries = 0;
  const api = {
    lastInput(input) { input.writeUInt32LE(12, 4); return 1; },
    foreground: () => 55n,
    ancestor: hwnd => hwnd === 55n ? 21n : undefined,
    keyState: () => 0,
    owner(hwnd, pid) {
      queries++;
      assert.equal(hwnd, 21n);
      pid[0] = process.ppid;
      return queries === 1 ? 7 : 0;
    },
  };
  const state = { tick: 12, foreground: '21', clicking: false, escape: false, switching: false };
  assert.deepEqual(desktopActivity({}, api), state);
  assert.deepEqual(desktopActivity({ wholeDesktop: true }, api), { ...state, modifier: false });
  assert.equal(queries, 0);
  assert.deepEqual(desktopActivity({ includeOwner: true }, api), { ...state, foregroundPid: process.ppid });
  assert.deepEqual(desktopActivity({ includeOwner: true }, api), state);
});

test('only an active, unlocked Windows session allows capture and dispatch', () => {
  const bytes = Buffer.alloc(20);
  bytes.writeUInt32LE(1); // WTSINFOEXW, level 1
  bytes.writeUInt32LE(1, 16); // WTS_SESSIONSTATE_UNLOCK
  let releases = 0;
  const api = {
    info(server, session, type, output, size) {
      output[0] = bytes;
      size[0] = bytes.length;
      return 1;
    },
    decode(data, offset) { return data.readInt32LE(typeof offset === 'number' ? offset : 0); },
    free() { releases++; },
  };
  assert.equal(desktopUnlocked(api), true);
  bytes.writeUInt32LE(4, 12); // WTSDisconnected, UNLOCK flag retained
  assert.equal(desktopUnlocked(api), false);
  bytes.writeUInt32LE(0, 12);
  bytes.writeUInt32LE(0, 16);
  assert.equal(desktopUnlocked(api), false);
  assert.equal(releases, 3);
});

function fixture(t, mainWindow) {
  const panel = new EventEmitter();
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(1n);
  panel.getNativeWindowHandle = () => handle;
  const hooks = new Map();
  panel.hookWindowMessage = (id, listener) => hooks.set(id, listener);
  function activate(state, other) {
    const word = Buffer.alloc(8), hwnd = Buffer.alloc(8);
    word.writeUInt16LE(state);
    hwnd.writeBigUInt64LE(other);
    api.active = 1n;
    hooks.get(0x0006)?.(word, hwnd);
    panel.emit('focus');
  }
  const requests = [];
  let changed;
  const api = {
    active: 1n,
    foreground: () => api.active,
    observe(listener) {
      changed = listener;
      return () => { changed = undefined; };
    },
    inspect(hwnd) {
      if (hwnd < 2n) return;
      return { hwnd: String(hwnd), title: api.title, pid: api.pid, thread: 7, started: api.started, path: 'chrome.exe' };
    },
    title: '练习 0/3',
    pid: 42,
    started: 'original',
    activate(hwnd) {
      requests.push(hwnd);
      api.active = hwnd;
    },
  };
  const focus = trackVoiceFocus(panel, { mainWindow, api });
  t.after(() => panel.emit('closed'));
  function switchTo(hwnd) {
    const old = api.active;
    api.active = hwnd;
    if (old === 1n) panel.emit('blur');
    if (hwnd === 1n) panel.emit('focus');
    changed?.(hwnd);
  }
  return { panel, focus, api, requests, switchTo, activate, notify: hwnd => changed(hwnd), observing: () => Boolean(changed) };
}

test('mouse activation identifies the live main window even if the foreground hook missed the switch', t => {
  const main = Buffer.alloc(8);
  main.writeBigUInt64LE(2n);
  const { focus, api, requests, activate, notify } = fixture(t, {
    getNativeWindowHandle: () => main, isDestroyed: () => false,
  });
  api.active = 4n;
  notify(2n);
  api.pid = process.pid;
  activate(2, 2n);
  assert.equal(focus.restore(), 'restored');
  for (const [mode, hwnd] of [[0, 2n], [1, 2n], [2, 3n], [2, 0n]]) {
    activate(mode, hwnd);
    assert.equal(focus.restore(), 'no-target');
  }
  activate(2, 2n);
  api.title = '页面已变化';
  assert.equal(focus.restore(), 'changed');
  assert.deepEqual(requests, [2n]);
});

test('only the live WorkPai main window can receive focus back within the panel process', t => {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(2n);
  let destroyed = false;
  const { focus, api, requests, switchTo } = fixture(t, {
    getNativeWindowHandle: () => handle, isDestroyed: () => destroyed,
  });
  api.pid = process.pid;
  api.title = 'WorkPai';
  api.active = 2n;
  assert.equal(focus.remember(), true);
  switchTo(1n);
  assert.equal(focus.restore(), 'restored');
  switchTo(3n);
  switchTo(1n);
  assert.equal(focus.restore(), 'no-target');
  switchTo(2n);
  switchTo(1n);
  destroyed = true;
  assert.equal(focus.restore(), 'changed');
  assert.deepEqual(requests, [2n]);
});

test('a modal window can become the foreground just after its activation notification', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { focus, api, requests, activate, notify } = fixture(t);
  api.title = '确认另存为';
  api.active = 3n;
  notify(2n);
  api.active = 2n;
  t.mock.timers.tick(150);
  activate(2, 0n);
  assert.equal(focus.restore(), 'restored');
  assert.deepEqual(requests, [2n]);
  notify(3n);
  activate(2, 0n);
  t.mock.timers.tick(150);
  assert.equal(focus.restore(), 'no-target');
});

test('panel activation without WM_MOUSEACTIVATE hands back only the latest external foreground', t => {
  const { panel, focus, api, requests, switchTo, observing } = fixture(t);
  switchTo(2n);
  switchTo(3n);
  api.title = '练习 1/3'; // The page advanced while the browser still had focus.
  switchTo(1n);
  assert.equal(focus.restore(), 'restored');
  assert.deepEqual(requests, [3n]);
  assert.equal(api.active, 3n);
  api.active = 1n;
  focus.restore();
  assert.deepEqual(requests, [3n]);
  assert.equal(observing(), true);
  panel.emit('closed');
  assert.equal(observing(), false);
});

test('returning focus rejects recycled windows, changed pages, and an intervening user switch', t => {
  const { focus, api, requests, switchTo } = fixture(t);
  switchTo(2n);
  api.started = 'replacement';
  switchTo(1n);
  assert.equal(focus.restore(), 'no-target');
  switchTo(3n);
  switchTo(1n);
  api.title = '其他页面';
  assert.equal(focus.restore(), 'changed');
  switchTo(4n);
  switchTo(1n);
  switchTo(5n);
  assert.equal(focus.restore(), 'already-away');
  assert.deepEqual(requests, []);
  assert.equal(api.active, 5n);
});

test('a late event or a foreground change during identity verification cannot trigger activation', t => {
  const { focus, api, requests, switchTo, notify } = fixture(t);
  switchTo(2n);
  switchTo(1n);
  notify(3n);
  assert.equal(focus.restore(), 'no-target');
  switchTo(2n);
  switchTo(1n);
  const inspect = api.inspect;
  api.inspect = hwnd => {
    api.active = 3n;
    return inspect(hwnd);
  };
  assert.equal(focus.restore(), 'switched');
  assert.deepEqual(requests, []);
});

test('the panel checks the actual foreground after a refused handoff and never retries it later', t => {
  const { focus, api, requests, switchTo } = fixture(t);
  switchTo(2n);
  switchTo(1n);
  api.activate = hwnd => requests.push(hwnd);
  assert.equal(focus.restore(), 'denied');
  focus.restore();
  assert.deepEqual(requests, [2n]);
});
