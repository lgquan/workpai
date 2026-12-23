import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { annotationLifetime, createAnnotationLayer } from './marina-annotation.mjs';
import { createDesktopFeedback } from './marina-desktop-feedback.mjs';

const toggle = 'Control+Alt+Space';
const desktop = JSON.stringify({ type: 'operation.control', action: 'desktop' });

function fixture(t, { canExclude = true, excluded = () => true, conflict } = {}) {
  const windows = [], controls = [], notifications = [];
  const keys = new Map();
  const displays = [
    { id: 1, scaleFactor: 1.5, bounds: { x: -800, y: -100, width: 800, height: 1200 } },
    { id: 2, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  ];
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays,
    getDisplayNearestPoint: point => point.x < 0 ? displays[0] : displays.at(-1),
    screenToDipPoint: ({ x, y }) => x < 0 ? { x: x / 1.5, y: y / 1.5 } : { x, y },
  });
  class BrowserWindow extends EventEmitter {
    frames = [];
    webContents = Object.assign(new EventEmitter(), {
      send: (channel, frame) => this.frames.push({ channel, ...frame }),
    });
    constructor(options) {
      super();
      this.options = options;
      windows.push(this);
    }
    setIgnoreMouseEvents(value) { this.passThrough = value; }
    setContentProtection(value) { this.protected = value; }
    async loadFile(path) { this.path = path; }
    setBounds(bounds) { this.bounds = bounds; }
    showInactive() { this.inactive = true; }
    isVisible() { return !this.closed; }
    isDestroyed() { return this.closed; }
    destroy() {
      this.closed = true;
      this.emit('closed');
    }
  }
  const globalShortcut = {
    register(key, callback) {
      if (key === conflict || keys.has(key)) return false;
      keys.set(key, callback);
      return true;
    },
    unregister(key) { assert.equal(keys.delete(key), true); },
  };
  const native = {
    shortcutHeld: () => native.held, excluded,
    hideCursor() { assert.fail('desktop feedback must leave the system cursor visible'); },
  };
  const feedback = createDesktopFeedback({
    screen, BrowserWindow, globalShortcut, native, canExclude,
    control: action => controls.push(action),
    notify: (name, data) => notifications.push([name, data]),
  });
  t.after(feedback.dispose);
  const state = (mode, activity) => feedback.receive(JSON.stringify({
    type: 'operation.state', active: true, mode: 'continuous', desktop: { mode, activity },
  }));
  const pointer = (kind, x, y) => feedback.receive(JSON.stringify({ type: 'desktop.pointer', kind, x, y }));
  return { ...feedback, state, pointer, displays, windows, keys, controls, notifications, native, screen };
}

test('only an explicit desktop request creates pass-through, capture-protected display layers', async t => {
  const call = fixture(t);
  call.request(undefined);
  call.request('{');
  call.request(JSON.stringify({ type: 'operation.control', action: 'windows' }));
  call.state('desktop');
  assert.equal(call.keys.size, 0);
  assert.equal(call.windows.length, 0);
  call.request(desktop);
  call.request(desktop);
  await flush();
  assert.equal(call.keys.size, 2);
  assert.equal(call.windows.length, 2);
  for (const layer of call.windows) {
    assert.equal(layer.options.focusable, false);
    assert.equal(layer.options.webPreferences.sandbox, true);
    assert.equal(layer.options.webPreferences.nodeIntegration, false);
    assert.equal(layer.passThrough, true);
    assert.equal(layer.protected, true);
    assert.equal(layer.inactive, true);
    assert.deepEqual(layer.frames, [{ channel: 'marina:glow', state: 'connecting' }]);
  }
  call.receive('null');
  call.receive('{');
  call.state('desktop', 'thinking');
  call.pointer('target', -900, -75);
  const [left, right] = call.windows;
  assert.equal(left.frames.at(-2).state, 'thinking');
  assert.deepEqual(left.frames.at(-1), { channel: 'marina:glow', kind: 'target', x: 200, y: 50, arrow: true });
  assert.equal(right.frames.at(-1).state, 'thinking');
  call.pointer('scroll', 45, 60);
  assert.equal(left.frames.at(-1).kind, 'clear');
  assert.deepEqual(right.frames.at(-1), { channel: 'marina:glow', kind: 'scroll', x: 45, y: 60, arrow: false });
  call.pointer('click', 1920, 60);
  assert.equal(right.frames.at(-1).kind, 'clear');
  for (const [mode, activity] of [['desktop', 'yielding'], ['paused']]) {
    call.state(mode, activity);
    call.pointer('move', 80, 80);
    assert.equal(right.frames.at(-1).state, activity ?? mode);
  }
  call.keys.get('Escape')();
  assert.deepEqual(call.controls, ['stop']);
  assert.equal(call.keys.size, 0);
  assert.equal(call.screen.eventNames().length, 0);
  assert.ok(call.windows.every(layer => layer.closed));
  call.pointer('click', 1, 1);
  call.state('desktop');
  assert.equal(right.frames.at(-1).state, 'paused');
});

test('feedback always protects both monitors and keeps the panel above the overlay', async t => {
  const call = fixture(t);
  call.request(desktop);
  call.state('desktop');
  await flush();
  assert.equal(call.windows.length, 2);
  for (const [index, layer] of call.windows.entries()) {
    assert.ok(layer.passThrough && layer.inactive && !layer.options.focusable);
    const bounds = call.displays[index].bounds;
    // Full-monitor overlays can drop the voice panel behind the browser on pause.
    assert.deepEqual(layer.bounds, { ...bounds, height: bounds.height - 1 });
    assert.equal(layer.options.height, layer.bounds.height);
    assert.equal(layer.protected, true);
    const ready = layer.frames.at(-1);
    assert.equal(ready.state, 'waiting');
  }
  call.pointer('click', -900, -75);
  assert.deepEqual(call.windows[0].frames.at(-1), { channel: 'marina:glow', kind: 'click', x: 200, y: 50, arrow: false });
  assert.equal(call.windows[1].frames.at(-1).state, 'waiting');
  call.receive(JSON.stringify({ type: 'desktop.pointer', kind: 'move', x: -900, y: -75, landing: { x: -600, y: 90 } }));
  assert.deepEqual(call.windows[0].frames.at(-1), {
    channel: 'marina:glow', kind: 'move', x: 200, y: 50, arrow: false,
  });
  call.state('paused');
  assert.equal(call.windows[0].frames.at(-2).kind, 'clear');
  assert.ok(call.windows.every(win => win.frames.at(-1).state === 'paused'));
  call.state('page');
  assert.ok(call.windows.every(win => win.closed));
});

test('a disconnect clears the pointer and a reconnect restores feedback without losing the stop shortcut', async t => {
  const call = fixture(t);
  call.request(desktop);
  await flush();
  call.state('desktop');
  call.pointer('target', 10, 10);
  call.state('disconnected');
  assert.equal(call.windows[1].frames.at(-2).kind, 'clear');
  assert.equal(call.windows[1].frames.at(-1).state, 'paused');
  call.request(JSON.stringify({ type: 'operation.control', action: 'resume' }));
  call.state('desktop');
  assert.equal(call.windows[1].frames.at(-1).state, 'waiting');
  assert.equal(call.windows.length, 2);
  call.keys.get('Escape')();
  assert.deepEqual(call.controls, ['stop']);
});

test('monitor changes replace even loading layers and leaving the desktop drops hotkeys', async t => {
  const call = fixture(t);
  call.request(desktop);
  call.displays.shift();
  call.screen.emit('display-removed');
  call.state('desktop');
  await flush();
  assert.equal(call.windows.length, 3);
  assert.ok(call.windows.slice(0, 2).every(layer => layer.closed && !layer.frames.length));
  const current = call.windows.at(-1);
  const bounds = call.displays[0].bounds;
  assert.deepEqual(current.bounds, { ...bounds, height: bounds.height - 1 });
  assert.equal(current.frames.at(-1).state, 'waiting');
  call.state('page');
  assert.ok(current.closed);
  assert.equal(call.keys.size, 0);
  call.screen.emit('display-added');
  assert.equal(call.windows.length, 3);
});

test('unverified display affinity never paints, while shortcuts remain usable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = fixture(t, { excluded: () => false });
  call.request(desktop);
  await flush();
  call.state('desktop');
  call.pointer('target', 10, 10);
  for (let i = 0; i < 25; i++) {
    t.mock.timers.tick(20);
    await flush();
  }
  assert.ok(call.windows.every(layer => layer.closed && !layer.frames.length));
  call.keys.get('Escape')();
  assert.deepEqual(call.controls, ['stop']);
});

test('only dispatched actions move or renew the AI marker, even if hand motion crosses displays', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = fixture(t);
  call.request(desktop);
  call.state('desktop');
  call.pointer('move', 15, 15);
  await flush();
  call.pointer('follow', 16, 15);
  const layer = call.windows[1];
  assert.equal(layer.frames.at(-1).state, 'waiting');
  call.pointer('move', 40, 50);
  t.mock.timers.tick(1000);
  call.pointer('target', 80, 90);
  t.mock.timers.tick(1000);
  call.pointer('follow', 41, 50);
  call.pointer('follow', -900, -75);
  assert.deepEqual(layer.frames.at(-1), { channel: 'marina:glow', kind: 'target', x: 80, y: 90, arrow: true });
  assert.equal(call.windows[0].frames.at(-1).state, 'waiting');
  t.mock.timers.tick(150);
  call.pointer('follow', 42, 50);
  assert.equal(layer.frames.at(-1).kind, 'clear');
});

test('an interruption or loss of the active layer removes the AI marker and cancels its timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const interrupt of [
    call => call.pointer('clear'),
    call => call.state('desktop', 'yielding'),
    call => call.state('desktop', 'interacting'),
    call => call.windows[1].emit('hide'),
    call => call.windows[1].emit('unresponsive'),
    call => call.windows[1].webContents.emit('render-process-gone'),
    call => call.screen.emit('display-metrics-changed'),
    call => call.keys.get('Escape')(),
    call => call.dispose(),
  ]) {
    const call = fixture(t);
    call.request(desktop);
    call.state('desktop');
    await flush();
    const layer = call.windows[1];
    call.pointer('target', 40, 50);
    assert.equal(layer.frames.at(-1).arrow, true);
    interrupt(call);
    assert.ok(layer.closed || layer.frames.some(frame => frame.kind === 'clear'));
    const count = layer.frames.length;
    t.mock.timers.tick(1150);
    assert.equal(layer.frames.length, count);
    call.dispose();
  }
});

test('read-only annotations follow monitor scaling and clear on scene changes, expiry or interruption', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = fixture(t);
  call.request(desktop);
  call.state('desktop', 'thinking');
  await flush();
  const [left, right] = call.windows;
  const watches = [];
  const screen = {
    watch(id, signal, changed, target) {
      const watch = { id, signal, changed, target };
      watches.push(watch);
      return () => { watch.stopped = true; };
    },
  };
  const frame = { id: 'scene', bounds: { x: -1200, y: -150 } };
  const layer = createAnnotationLayer(event => call.receive(JSON.stringify(event)));
  const signal = new AbortController().signal;
  const mark = { kind: 'annotation', shape: 'box', x: -900, y: -75, width: 180, height: 60, label: '' };
  layer.show(screen, frame, mark, signal);
  assert.deepEqual(watches[0].target, { unit: 'pixel', x: 300, y: 75 });
  assert.equal(watches[0].id, frame.id);
  assert.deepEqual(left.frames.at(-1), {
    channel: 'marina:glow', kind: 'annotation', shape: 'box', x: 200, y: 50, width: 120, height: 40, label: '',
  });
  call.state('desktop', 'waiting');
  t.mock.timers.tick(1150);
  assert.equal(left.frames.at(-1).state, 'waiting');
  watches[0].changed('focus');
  assert.equal(left.frames.at(-1).kind, 'clear');
  assert.ok(watches[0].stopped);
  const label = { ...mark, shape: 'label', x: 40, y: 80, label: '入口' };
  layer.show(screen, frame, label, signal);
  watches[0].changed('target');
  assert.equal(right.frames.at(-1).label, '入口');
  t.mock.timers.tick(annotationLifetime);
  assert.equal(right.frames.at(-1).kind, 'clear');
  assert.ok(watches[1].stopped);
  layer.show(screen, frame, mark, signal);
  layer.show(screen, frame, { kind: 'annotation', shape: 'clear' }, signal);
  assert.equal(left.frames.at(-1).kind, 'clear');
  layer.show(screen, frame, mark, signal);
  call.pointer('target', 40, 90);
  watches.at(-1).changed('target');
  assert.equal(right.frames.at(-1).kind, 'target');
  layer.show(screen, frame, label, signal);
  call.state('paused');
  assert.equal(right.frames.at(-2).kind, 'clear');
  assert.equal(right.frames.at(-1).state, 'paused');
  layer.clear();
  assert.deepEqual(call.controls, []);
});

test('a shortcut conflict is reported to the call and never unregistered by Marina', t => {
  const call = fixture(t, { conflict: 'Escape', canExclude: false });
  call.request(desktop);
  assert.deepEqual(call.notifications, [['shortcuts', { pause: true, stop: false }]]);
  assert.equal(call.windows.length, 0);
  call.dispose();
  assert.equal(call.keys.size, 0);
});

test('holding the pause shortcut cannot trigger resume and stop cancels a pending resume', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const call = fixture(t, { canExclude: false });
  call.request(desktop);
  call.state('desktop');
  const press = call.keys.get(toggle);
  const release = () => {
    call.native.held = false;
    t.mock.timers.tick(30);
  };
  call.native.held = true;
  press();
  call.state('paused');
  press();
  t.mock.timers.tick(120);
  release();
  assert.deepEqual(call.controls, ['pause']);
  assert.equal(call.notifications.length, 1);
  call.native.held = true;
  press();
  press();
  t.mock.timers.tick(90);
  assert.equal(call.notifications.length, 1);
  release();
  assert.equal(call.notifications.at(-1)[0], 'resume');
  call.native.held = true;
  press();
  call.keys.get('Escape')();
  release();
  assert.deepEqual(call.controls, ['pause', 'stop']);
  assert.equal(call.notifications.length, 2);
});
