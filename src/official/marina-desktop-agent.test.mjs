import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createControlLookup, editorProbe } from './marina-desktop-apps.mjs';
import { patternProbe } from './marina-desktop-patterns.mjs';
import { createMarinaDesktop } from './marina-desktop.mjs';

const click = { kind: 'click', x: 500, y: 500 };
const text = { kind: 'type', text: '临时内容' };

function rig(t, options = {}) {
  const screen = {
    width: 400, height: 200, bounds: { x: -300, y: -120, width: 400, height: 200 },
    foreground: '1', focus: '11', data: Buffer.alloc(400 * 200 * 4),
  };
  const sent = [], glides = [], interruptions = [];
  const state = { target: '1', title: 'title' };
  const native = {
    check: () => screen.foreground,
    status: () => state.panel ? undefined : {
      owner: 'owner', title: state.title, surface: state.surface, rootOwner: 'private-handle',
    },
    target: () => state.target,
    capture: () => ({ ...screen, data: Buffer.from(screen.data) }),
    glide(point) { glides.push(point); },
    land(point) { state.point = point; },
    cursor: () => state.point,
    send(input, foreground, target, { signal, guard, onDispatch }) {
      guard();
      assert.equal(foreground, screen.foreground);
      signal.throwIfAborted();
      sent.push({ input, target, signal });
      onDispatch();
      if (input.kind === 'mouse_down') this.holding = true;
      if (input.kind === 'mouse_up') this.holding = false;
      state.after?.(input);
    },
    releaseHeld() { this.holding = false; },
    close() {},
  };
  const driver = {
    createDesktopNative(callbacks) { state.callbacks = callbacks; return native; },
    listControls: options.lookup ?? assert.fail,
    invokePrepared: options.invoke,
  };
  const desktop = createMarinaDesktop({
    driver, uia: Boolean(options.lookup), nativeControls: Boolean(options.invoke), adaptive: options.adaptive,
    onPointer: options.onPointer, onYield: options.onYield,
    trace: options.trace, valid: () => !state.revoked,
    onTakeover: reason => interruptions.push(reason) });
  t.after(desktop.close);
  return { desktop, native, state, screen, sent, glides, interruptions };
}

test('a dispatch consumes earlier proposals and reports only the visible change and subsequent frame', async t => {
  const { desktop, screen, sent, state } = rig(t);
  const uploaded = await desktop.sample();
  const later = desktop.capture();
  state.after = () => { screen.data[0]++; };
  const receipt = await desktop.execute(click, uploaded.id);
  assert.equal(receipt.status, 'dispatched');
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.verificationPending, false);
  assert.equal(receipt.changed, true);
  assert.ok(receipt.at >= receipt.completedAt && receipt.completedAt >= receipt.dispatchedAt);
  assert.notEqual(receipt.frameId, later.id);
  assert.deepEqual(sent[0].input, { kind: 'click', x: -100, y: -20 });
  assert.equal((await desktop.execute(click, later.id)).status, 'rejected');
  assert.equal(sent.length, 1);
});

test('the physical cursor remains independent while the desktop yields and rejects stale proposals', async t => {
  const events = [];
  const { desktop, state, sent } = rig(t, {
    onPointer: point => events.push(point),
    onYield: (yielding, reason) => events.push({ yielding, reason }),
  });
  state.point = { x: -215, y: 29 };
  assert.deepEqual(desktop.cursor(), state.point);
  const old = desktop.capture();
  state.callbacks.onYield(true, 'activity');
  state.callbacks.onYield(false, 'activity');
  assert.deepEqual(events, [
    { kind: 'clear' }, { yielding: true, reason: 'activity' }, { yielding: false, reason: 'activity' },
  ]);
  assert.equal((await desktop.execute(click, old.id)).status, 'rejected');
  assert.equal(sent.length, 0);
  desktop.pause();
  assert.equal(desktop.cursor(), undefined);
});

test('an unchanged screen after a scroll gives no success evidence, and cannot authorize a replay', async t => {
  const { desktop, sent } = rig(t);
  const action = { ...click, kind: 'scroll', dy: -3 };
  const { id } = desktop.capture();
  const receipt = await desktop.execute(action, id);
  assert.equal(receipt.status, 'dispatched');
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.verificationPending, false);
  assert.equal(receipt.changed, false);
  assert.equal((await desktop.execute(action, id)).status, 'rejected');
  assert.equal(sent.length, 1);
});

test('the input receipt separates delayed focus, a distant panel and a transient landing highlight', async t => {
  const { desktop, screen, native, state, sent } = rig(t);
  const capture = native.capture;
  state.after = () => {
    let reads = 0;
    native.capture = () => {
      reads++;
      if (reads === 2) screen.focus = '22';
      return capture();
    };
  };
  const first = await desktop.execute(click, desktop.capture().id);
  assert.equal(first.observation.samples, 2);
  assert.equal(first.observation.arrived, true);
  assert.equal(first.observation.focusChanged, true);
  assert.ok(first.observation.firstChangeMs <= first.observation.elapsedMs);
  state.after = () => {
    screen.data.fill(255, 0, 400 * 32 * 4);
    screen.data[(100 * 400 + 200) * 4] = 255;
    let reads = 0;
    native.capture = () => {
      if (++reads === 2) screen.data[(100 * 400 + 200) * 4] = 0;
      return capture();
    };
  };
  const second = await desktop.execute(click, desktop.capture().id);
  assert.equal(second.observation.samples, 3);
  assert.equal(second.observation.localChanged, false);
  assert.equal(second.observation.remoteChanged, true);
  assert.equal(second.observation.stable, true);
  assert.equal(sent.length, 2);
});

test('only the first pre-scan read can reuse recent action feedback and the planner always gets fresh pixels', async t => {
  const events = [];
  const { desktop, screen, state } = rig(t, {
    adaptive: true,
    trace(event, data) { if (event === 'capture') events.push(data); },
  });
  state.after = () => { screen.focus = '42'; };
  const receipt = await desktop.execute(click, desktop.capture().id);
  screen.data[0] = 25;
  const next = await desktop.inspect();
  assert.equal(next.frame.data[0], 25);
  assert.notEqual(next.frame.id, receipt.frameId);
  assert.ok(next.frame.at >= receipt.at);
  await desktop.inspect();
  assert.deepEqual(events.map(item => [item.status, item.samples]), [['observation', 1], ['hit', 1], ['tree', 2]]);
  assert.ok(events.every(item => item.timing.captureMs >= 0 && item.timing.frameAgeMs >= 0));
});

test('a transient foreground invalidates predictions, even when the original window is visible again', async t => {
  const { desktop, native, sent } = rig(t, { adaptive: true });
  native.foregroundRevision = 4;
  const { frame } = await desktop.inspect();
  native.foregroundRevision += 2;
  assert.equal(desktop.current(frame.id), false);
  const changed = Promise.withResolvers();
  const stop = desktop.watch(frame.id, undefined, changed.resolve);
  assert.equal(await changed.promise, 'surface');
  assert.deepEqual(stop(), { reason: 'surface', samples: 0 });
  assert.equal((await desktop.execute(click, frame.id)).status, 'rejected');
  assert.equal(sent.length, 0);
});

test('an adaptive watch confirms changed pixels promptly and backs off while idle', { timeout: 4000 }, async t => {
  const events = [];
  const { desktop, screen, native } = rig(t, {
    adaptive: true,
    trace(event, data) { if (event === 'capture') events.push(data); },
  });
  const { frame } = await desktop.inspect();
  const changed = Promise.withResolvers();
  const capture = native.capture;
  const reads = [];
  native.capture = () => {
    reads.push(performance.now());
    if (reads.length === 3) screen.data.fill(255);
    return capture();
  };
  const stop = desktop.watch(frame.id, undefined, changed.resolve);
  assert.equal(await changed.promise, 'overlay');
  assert.deepEqual(stop(), { reason: 'overlay', samples: 4 });
  assert.ok(reads[1] - reads[0] > 110);
  assert.ok(reads[2] - reads[1] > 220);
  assert.equal(events.at(-1).samples, 4);
  assert.ok(events.at(-1).timing.sampleIntervalMs > 0);
});

test('the planning watch distinguishes a settled target change from continuing banner animation', { timeout: 4000 }, async t => {
  const { desktop, native, screen, sent } = rig(t);
  const { frame } = await desktop.inspect();
  const change = Promise.withResolvers();
  const capture = native.capture;
  let sample = 0;
  native.capture = () => {
    screen.data.fill(++sample % 2 ? 255 : 0, 0, 400 * 50 * 4);
    if (sample >= 3) screen.data.fill(255, 4 * (400 * 100 + 200), 4 * (400 * 100 + 208));
    return capture();
  };
  const stop = desktop.watch(frame.id, undefined, change.resolve, { unit: 'pixel', x: 200, y: 100 });
  assert.equal(await change.promise, 'target');
  assert.deepEqual(stop(), { samples: 4, reason: 'target' });
  assert.equal((await desktop.execute(click, frame.id)).status, 'rejected');
  assert.equal(sent.length, 0);
});

test('a foreground transition after dispatch retries only the observation', async t => {
  const { desktop, native, screen, sent, state } = rig(t);
  const capture = native.capture;
  state.after = () => {
    native.capture = () => {
      native.capture = capture;
      screen.foreground = '2';
      throw Object.assign(new Error('activation'), { code: 'STALE_FOREGROUND' });
    };
  };
  const result = await desktop.execute(click, desktop.capture().id);
  assert.equal(result.status, 'dispatched');
  assert.equal(result.observation.surfaceChanged, true);
  assert.equal(result.observation.localChanged, undefined);
  assert.equal(sent.length, 1);
});

test('a pure pixel overlay, focus and foreground changes invalidate separate planning watches', { timeout: 4000 }, async t => {
  const { desktop, screen } = rig(t);
  for (const [reason, mutate] of [
    ['overlay', () => screen.data.fill(255, 4 * 400 * 50, 4 * 400 * 150)],
    ['focus', () => { screen.focus = '7'; }],
    ['surface', () => { screen.foreground = '2'; }],
  ]) {
    const { frame } = await desktop.inspect();
    const change = Promise.withResolvers();
    const stop = desktop.watch(frame.id, undefined, change.resolve);
    mutate();
    assert.equal(await change.promise, reason);
    assert.equal(stop().reason, reason);
  }
});

test('ignoring settled pixels keeps the watch live for later target and focus changes', { timeout: 4000 }, async t => {
  const { desktop, native, screen } = rig(t);
  const { frame } = await desktop.inspect();
  const capture = native.capture;
  let samples = 0;
  native.capture = () => {
    samples++;
    if (samples === 1) screen.data.fill(255, 4 * 400 * 40, 4 * 400 * 62);
    if (samples === 4) screen.data.fill(255, 4 * (400 * 130 + 200), 4 * (400 * 130 + 208));
    if (samples === 7) screen.focus = '7';
    return capture();
  };
  const notices = [];
  const done = Promise.withResolvers();
  const stop = desktop.watch(frame.id, undefined, reason => {
    notices.push([samples, reason]);
    if (reason !== 'focus') return false;
    done.resolve();
  }, { unit: 'pixel', x: 200, y: 130 });
  t.after(stop);
  await done.promise;
  assert.deepEqual(notices, [[2, 'overlay'], [5, 'target'], [7, 'focus']]);
  assert.deepEqual(stop(), { samples: 7, reason: 'focus' });
});

test('an ignored overlay cannot mask a foreground switch', { timeout: 4000 }, async t => {
  const { desktop, screen } = rig(t);
  const { frame } = await desktop.inspect();
  screen.data.fill(255);
  const notices = [];
  const done = Promise.withResolvers();
  const stop = desktop.watch(frame.id, undefined, reason => {
    notices.push(reason);
    if (reason === 'overlay') {
      screen.foreground = '2';
      return false;
    }
    done.resolve();
  });
  t.after(stop);
  await done.promise;
  assert.deepEqual(notices, ['overlay', 'surface']);
  assert.deepEqual(stop(), { samples: 2, reason: 'surface' });
});

test('new views invalidate old coordinates and locate a crop directly on the full desktop', async t => {
  const { desktop, sent } = rig(t);
  const zoom = { kind: 'zoom', x: 500, y: 0, width: 500, height: 500 };
  const full = desktop.capture();
  assert.equal((await desktop.execute(zoom, full.id)).status, 'observed');
  const detail = await desktop.sample();
  assert.deepEqual(detail.bounds, { x: -100, y: -120, width: 200, height: 100 });
  assert.equal((await desktop.execute(click, full.id)).status, 'rejected');
  assert.equal((await desktop.execute(click, detail.id)).status, 'dispatched');
  assert.deepEqual(sent[0].input, { kind: 'click', x: 0, y: -70 });
  const old = desktop.capture();
  assert.equal((await desktop.execute({ kind: 'observe' })).status, 'observed');
  assert.deepEqual(desktop.capture().bounds, full.bounds);
  assert.equal((await desktop.execute(click, old.id)).status, 'rejected');
});

test('a virtual desktop change invalidates a crop even when the old crop still fits', async t => {
  const { desktop, screen, sent } = rig(t);
  const zoom = { kind: 'zoom', x: 500, y: 0, width: 500, height: 500 };
  const detail = await desktop.execute(zoom, desktop.capture().id);
  screen.bounds = { ...screen.bounds, x: -180 };
  assert.equal((await desktop.execute(click, detail.frameId)).status, 'rejected');
  assert.deepEqual(desktop.capture().bounds, screen.bounds);
  assert.equal(sent.length, 0);
});

test('stale window, title, focus, caret and overlay block input without preventing observation', async t => {
  const { desktop, state, screen, sent } = rig(t);
  for (const change of [
    () => { screen.foreground = '2'; },
    () => { state.title = 'other'; },
    () => { state.surface = 'resized'; },
    () => { screen.focus = '22'; },
    () => { screen.caret = '22/7/18/7/22'; },
  ]) {
    const { id } = desktop.capture();
    change();
    assert.equal((await desktop.execute(text, id)).status, 'rejected');
  }
  state.panel = true;
  const visible = await desktop.sample();
  assert.equal(visible.width, 400);
  assert.equal((await desktop.execute(text, visible.id)).status, 'rejected');
  state.target = '0';
  assert.equal((await desktop.execute(click, desktop.capture().id)).status, 'rejected');
  assert.equal(sent.length, 0);
});

test('a visible application can receive a click even when the panel has focus', async t => {
  const { desktop, state, sent } = rig(t);
  state.panel = true;
  state.target = '5';
  assert.equal((await desktop.execute(click, desktop.capture().id)).status, 'dispatched');
  assert.equal(sent[0].target, '5');
});

test('inspection never forwards screenshots without a foreground or on a protected surface', async t => {
  const { desktop, screen, state } = rig(t, { lookup: assert.fail });
  screen.foreground = '0';
  await assert.rejects(desktop.inspect(), { code: 'NO_FOREGROUND' });
  screen.foreground = '1';
  state.panel = true;
  await assert.rejects(desktop.inspect(), { code: 'NO_FOREGROUND' });
});

test('switching windows during capture discards the old tree and reads the new foreground', async t => {
  const scanned = [];
  const { desktop, native, screen, state, sent } = rig(t, {
    lookup(hwnd) {
      scanned.push(hwnd);
      return [{ ...rows()[1], name: '窗口' + hwnd }];
    },
  });
  const capture = native.capture;
  let reads = 0;
  native.capture = () => {
    reads++;
    if (reads === 2) throw Object.assign(new Error('switch'), { code: 'STALE_FOREGROUND' });
    if (reads === 3) return { ...capture(), foreground: '0' };
    if (reads === 4) {
      state.target = screen.foreground = '2';
      state.title = '新窗口';
    }
    return capture();
  };
  const view = await desktop.inspect();
  assert.deepEqual(scanned, ['1', '2']);
  assert.equal(view.frame.foreground, '2');
  assert.equal(view.title, '新窗口');
  assert.deepEqual(view.controls.map(item => item.name), ['窗口2']);
  assert.equal(sent.length, 0);
});

test('a newly active empty window gets a fresh look before falling back to pixels', async t => {
  let scans = 0;
  const { desktop, screen, state } = rig(t, {
    lookup(hwnd) {
      scans++;
      if (hwnd === '2' && scans === 3) return rows();
      return [];
    },
  });
  await desktop.inspect();
  assert.equal(scans, 1);
  state.target = screen.foreground = '2';
  assert.equal((await desktop.inspect()).controls.length, 5);
  state.target = screen.foreground = '3';
  const canvas = await desktop.inspect();
  assert.equal(canvas.frame.foreground, '3');
  assert.deepEqual(canvas.controls, []);
  const attempts = scans;
  await desktop.inspect();
  assert.equal(scans, attempts + 1);
});

test('a task cancellation or desktop takeover interrupts a retry even if control resumes', async t => {
  const { desktop, native, state, sent } = rig(t);
  let reads = 0;
  native.capture = () => {
    reads++;
    throw Object.assign(new Error('switch'), { code: 'STALE_FOREGROUND' });
  };
  const task = new AbortController();
  const first = desktop.inspect(task.signal);
  await new Promise(resolve => setImmediate(resolve));
  task.abort();
  await assert.rejects(first, { name: 'AbortError' });
  const second = desktop.inspect();
  await new Promise(resolve => setImmediate(resolve));
  state.callbacks.onTakeover('locked');
  desktop.resume();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(reads, 2);
  assert.equal(sent.length, 0);
});

test('stale pixels, occlusion or revocation during pointer travel block the final click', async t => {
  const { desktop, native, screen, sent, state } = rig(t);
  for (const change of [
    () => { screen.data[(100 * 400 + 200) * 4] = 255; },
    () => { state.target = '4'; },
    () => { state.revoked = true; },
  ]) {
    native.glide = change;
    assert.equal((await desktop.execute(click, desktop.capture().id)).status, 'rejected');
  }
  assert.equal(sent.length, 0);
});

test('unrelated animation is allowed and a custom editor rechecks its last input anchor', async t => {
  const { desktop, native, screen, sent } = rig(t);
  native.glide = () => { screen.data[0] = 255; };
  assert.equal((await desktop.execute(click, desktop.capture().id)).status, 'dispatched');
  const before = desktop.capture();
  screen.data[(100 * 400 + 200) * 4] = 255;
  assert.equal((await desktop.execute(text, before.id)).status, 'rejected');
  assert.equal(sent.length, 1);
});

test('invalid actions, coordinates, wheel amounts and drag paths cannot even move the cursor', async t => {
  const { desktop, sent, glides } = rig(t);
  for (const action of [
    { kind: 'open' }, { kind: 'click', x: 1000, y: 2 }, { kind: 'scroll', x: 0, y: 0, dy: -11 },
    { kind: 'drag', points: [click] }, { kind: 'drag_path', points: [click, { x: 1, y: -1 }] },
    { kind: 'type', text: '' }, { kind: 'hotkey', keys: ['Ctrl', 'Alt', 'Space'] },
  ]) assert.equal((await desktop.execute(action, desktop.capture().id)).status, 'rejected');
  assert.equal(sent.length, 0);
  assert.equal(glides.length, 0);
});

test('a complete drag preserves every physical point including the negative desktop origin', async t => {
  const { desktop, sent } = rig(t);
  const points = [{ x: 0, y: 0 }, { x: 999, y: 0 }, { x: 999, y: 999 }];
  assert.equal((await desktop.execute({ kind: 'drag_path', points }, desktop.capture().id)).status, 'dispatched');
  assert.deepEqual(sent[0].input.points, [{ x: -300, y: -120 }, { x: 99, y: -120 }, { x: 99, y: 79 }]);
});

test('a drag accepts only a reversible and repeatable pointer preview at the start', async t => {
  const points = [{ x: 200, y: 100 }, { x: 240, y: 120 }, { x: 200, y: 100 }];
  for (const scenario of ['preview', 'persistent', 'different', 'outside', 'click']) {
    const { desktop, native, state, screen, sent } = rig(t);
    state.point = { x: -180, y: -20 };
    let visits = 0;
    native.land = point => {
      state.point = point;
      const atStart = point.x === -100;
      if (atStart) visits++;
      const offset = (100 * screen.width + 200) * 4;
      if (scenario === 'persistent' && !atStart) return;
      screen.data[offset] = atStart ? (scenario === 'different' && visits > 1 ? 90 : 180) : 0;
      if (scenario === 'outside') screen.data[offset + 5 * 4] = 180;
    };
    const action = scenario === 'click' ? click : { kind: 'drag', points, unit: 'pixel' };
    const result = await desktop.execute(action, desktop.capture().id);
    assert.equal(result.status, scenario === 'preview' ? 'dispatched' : 'rejected', scenario);
    assert.equal(sent.length, scenario === 'preview' ? 1 : 0);
  }
});

function rows() {
  const common = { x: -120, y: -30, width: 40, height: 20, enabled: true, context: '', path: 'doc' };
  return [
    { ...common, key: 'r1', x: -250, role: 'Text', name: '第一行' },
    { ...common, key: 'a', role: 'Button', name: '更多' },
    { ...common, key: 'r2', x: -250, y: 0, role: 'Text', name: '第二行' },
    { ...common, key: 'b', y: 0, role: 'Button', name: '更多', hit: true },
    { ...common, key: 'f', y: 30, role: 'Edit', name: '名称', focused: true, value: '内容', selection: '容' },
  ];
}

test('a panel changing during UIA acquisition forces a rescan and sustained changes fall back to fresh pixels', async t => {
  let scans = 0;
  let still = true;
  const { desktop, screen } = rig(t, {
    adaptive: true,
    lookup() {
      if (++scans === 1 || !still) screen.data.fill(255 - screen.data[0]);
      return [{ ...rows()[1], name: String(scans) }];
    },
  });
  const consistent = await desktop.inspect();
  assert.equal(consistent.controls[0].name, '2');
  assert.equal(consistent.frame.data[0], 255);
  still = false;
  const animated = await desktop.inspect();
  assert.equal(scans, 4);
  assert.equal(animated.frame.data[0], 255);
  assert.equal(animated.uia.status, 'unavailable');
  assert.deepEqual(animated.controls, []);
});

test('same-name controls retain separate row labels, frame-scoped IDs and private identities', async t => {
  const traces = [];
  const lookup = (hwnd, signal, bounds, point) => {
    assert.equal(hwnd, '1');
    assert.equal(signal.aborted, false);
    assert.deepEqual(bounds, screen.bounds);
    if (point) assert.deepEqual(point, { x: -100, y: 10 });
    return rows();
  };
  const { desktop, screen, sent } = rig(t, { lookup, trace(event, data) {
    if (event === 'uia') traces.push(data);
  } });
  const { frame, controls, focus } = await desktop.inspect();
  assert.equal(controls[1].context, '第一行');
  assert.equal(controls[3].context, '第二行');
  assert.equal(controls[3].x, 180);
  assert.equal(controls[3].y, 120);
  assert.ok(!('key' in controls[3]) && !('path' in controls[3]));
  assert.equal(focus.value, '内容');
  assert.equal(focus.selection, '容');
  const action = { kind: 'click', controlId: controls[3].id };
  const result = await desktop.execute(action, frame.id);
  assert.equal(result.status, 'dispatched');
  assert.equal(result.source, 'uia');
  assert.deepEqual(traces.map(item => [item.kind, item.frame, item.controls]), [
    ['tree', frame.id, 5], ['hit-test', frame.id, 5],
  ]);
  assert.ok(!JSON.stringify(traces).includes('第一行'));
  assert.deepEqual([sent[0].input.x, sent[0].input.y], [-100, 10]);
  assert.equal((await desktop.execute(action, frame.id)).status, 'rejected');
  assert.equal((await desktop.execute(action, desktop.capture().id)).status, 'rejected');
});

test('inspection distinguishes missing, incomplete and empty UIA data and keeps document keys private', async t => {
  const items = rows();
  items.push({ ...items[0], role: 'Document', key: 'secret-key', path: 'opaque-parent' });
  let reply = Object.assign(items, { visited: 1000, truncated: true });
  const { desktop } = rig(t, { lookup: () => reply });
  const first = await desktop.inspect();
  assert.equal(first.uia.status, 'available');
  assert.equal(first.uia.visited, 1000);
  assert.equal(first.uia.truncated, true);
  assert.ok(first.uia.duration >= 0);
  assert.deepEqual(first.identities.c6, { key: 'secret-key', path: 'opaque-parent' });
  assert.equal(first.rootOwner, 'private-handle');
  assert.doesNotMatch(JSON.stringify(first), /secret-key|opaque-parent|private-handle/u);
  assert.equal((await desktop.inspect()).document, first.document);
  items.at(-1).key = 'new-document';
  assert.notEqual((await desktop.inspect()).document, first.document);
  reply = [];
  assert.equal((await desktop.inspect()).uia.status, 'empty');
  reply = { timeout: true };
  assert.equal((await desktop.inspect()).uia.status, 'timeout');
  reply = undefined;
  assert.equal((await desktop.inspect()).uia.status, 'unavailable');
});

test('a predicted click rechecks the previous control and actual target together after pointer travel', async t => {
  let change;
  const { desktop, sent } = rig(t, { lookup: (hwnd, signal, bounds, point, priority) => {
    const items = rows();
    items[1].expansion = 'Expanded';
    items[3].expansion = 'Collapsed';
    if (point) {
      assert.equal(priority, true);
      change(items);
    }
    return items;
  } });
  const action = { kind: 'click', controlId: 'c4',
    preconditions: [{ controlId: 'c2', property: 'expansion', equals: 'Expanded' }] };
  for (change of [
    items => { items[1].expansion = 'Collapsed'; },
    items => { items[1].key = 'new'; },
    items => { items[3].expansion = 'Expanded'; },
    items => { items.truncated = true; },
    items => { items.modal = true; },
  ]) {
    const { frame } = await desktop.inspect();
    assert.equal((await desktop.execute(action, frame.id)).status, 'rejected');
  }
  assert.equal(sent.length, 0);
  change = () => {};
  const { frame } = await desktop.inspect();
  assert.equal((await desktop.execute(action, frame.id)).status, 'dispatched');
  assert.equal(sent.length, 1);
});

test('predicted third click checks both prior controls and the focused field at landing or native preparation', async t => {
  for (const native of [undefined, 'expand']) {
    let change, prepared;
    const calls = [];
    const { desktop, screen, sent } = rig(t, {
      lookup(hwnd, signal, bounds, point, priority, prepare) {
        const items = rows();
        Object.assign(items[0], { role: 'Button', expansion: 'Expanded' });
        items[1].expansion = 'Expanded';
        Object.assign(items[3], { expansion: 'Collapsed', patterns: ['expand'] });
        Object.assign(items[4], { focused: false, selection: '' });
        if (point) {
          prepared = prepare;
          if (change === 'fold') items[0].expansion = 'Collapsed';
          if (change === 'identity') items[0].key = 'new';
          if (change === 'focus') items[4].focused = true;
          if (change === 'caret') screen.caret = '11/7/18/7/22';
        }
        return items;
      },
      invoke(id, text, signal, authorize, onDispatch) {
        authorize();
        calls.push(id);
        onDispatch();
        return 'dispatched';
      },
    });
    const action = { kind: 'click', controlId: 'c4', native,
      preconditions: ['c1', 'c2'].map(controlId => ({ controlId, property: 'expansion', equals: 'Expanded' })) };
    for (change of ['fold', 'identity', 'focus', 'caret', 'ready']) {
      screen.caret = undefined;
      const view = await desktop.inspect();
      const result = await desktop.execute(action, view.frame.id);
      assert.equal(result.status, change === 'ready' ? 'dispatched' : 'rejected', change);
    }
    if (native) assert.deepEqual(prepared.prior.map(item => item.key), ['r1', 'a']);
    assert.equal(calls.length + sent.length, 1);
  }
});

test('predicted selection requires independent, unchanged single-select owners and live selection support', async t => {
  let mode;
  const { desktop, sent } = rig(t, { lookup(hwnd, signal, bounds, point) {
    const items = rows();
    Object.assign(items[1], { role: 'ListItem', selected: true, selectionContainer: 'first-list' });
    Object.assign(items[3], { role: 'ListItem', selected: false, selectionContainer: 'second-list', patterns: ['select'] });
    if (mode === 'shared') items[3].selectionContainer = 'first-list';
    if (mode === 'missing') delete items[3].selectionContainer;
    if (point) {
      if (mode === 'recycled') items[3].selectionContainer = 'replacement';
      if (mode === 'prior') delete items[1].selectionContainer;
      if (mode === 'multiple') delete items[3].patterns;
    }
    return items;
  } });
  const action = { kind: 'click', controlId: 'c4',
    preconditions: [{ controlId: 'c2', property: 'selected', equals: true }] };
  for (mode of ['shared', 'missing', 'recycled', 'prior', 'multiple', 'independent']) {
    const view = await desktop.inspect();
    assert.equal(view.identities.c2.selectionContainer, 'first-list');
    assert.doesNotMatch(JSON.stringify(view), /first-list|second-list/u);
    const result = await desktop.execute(action, view.frame.id);
    assert.equal(result.status, mode === 'independent' ? 'dispatched' : 'rejected', mode);
  }
  assert.equal(sent.length, 1);
});

test('a physical expander click verifies the actual header and its group, never the body', async t => {
  let change;
  const { desktop, sent } = rig(t, { lookup(hwnd, signal, bounds, point) {
    const group = { ...rows()[1], key: 'group', role: 'Group', expansion: 'Expanded', height: 80 };
    const header = { ...rows()[1], key: 'header', path: 'doc/group', toggle: 'On', hit: true };
    const items = [group, header];
    if (point) {
      assert.deepEqual(point, { x: -100, y: -20 });
      change(items);
    }
    return items;
  } });
  const action = { kind: 'click', controlId: 'c1' };
  for (change of [
    items => { items[0].expansion = 'Collapsed'; },
    items => { items[1].hit = false; },
    items => { items[1].path = 'doc/other'; },
    items => { items[1].toggle = 'Off'; },
    items => { items.push({ ...items[1], key: 'duplicate' }); },
    items => { items.truncated = true; },
  ]) {
    const { frame } = await desktop.inspect();
    assert.equal((await desktop.execute(action, frame.id)).status, 'rejected');
  }
  assert.equal(sent.length, 0);
  change = () => {};
  const { frame, identities } = await desktop.inspect();
  assert.deepEqual(identities.c1.header, { x: 200, y: 100 });
  const result = await desktop.execute(action, frame.id);
  assert.equal(result.status, 'dispatched');
  assert.deepEqual(result.point, { x: -100, y: -20 });
  assert.equal(sent.length, 1);
});

test('UIA flags a partial editor viewport without reading the rest of the document',
  { skip: process.platform !== 'win32' }, () => {
    const script = `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
      ${editorProbe}
      $document = [pscustomobject]@{ Start = 0; End = 261; Reads = 0 }
      $document | Add-Member ScriptMethod GetText { $this.Reads++; throw 'Hidden document content' }
      $range = [pscustomobject]@{ Start = 0; End = 4; Unavailable = $false }
      $range | Add-Member ScriptMethod GetText { 'text' }
      $range | Add-Member ScriptMethod CompareEndpoints {
        param($from, $other, $to)
        if ($this.Unavailable) { throw 'Provider closed' }
        return $this.([string]$from) - $other.([string]$to)
      }
      $provider = [pscustomobject]@{ DocumentRange = $document; Range = $range }
      $provider | Add-Member ScriptMethod GetVisibleRanges { ,@($this.Range) }
      $provider | Add-Member ScriptMethod GetSelection { ,@() }
      $element = [pscustomobject]@{ Provider = $provider }
      $element | Add-Member ScriptMethod TryGetCurrentPattern {
        param($id, $result)
        $result.Value = $this.Provider
        return $true
      }
      foreach ($mode in 'head','tail','complete','error','unfocused') {
        $item = @{ focused = $mode -ne 'unfocused' }
        $range.Start = if ($mode -eq 'tail') { 257 } else { 0 }
        $range.End = $range.Start + 4
        $range.Unavailable = $mode -eq 'error'
        $document.End = if ($mode -eq 'complete') { 4 } else { 261 }
        Read-Editor $element $item
        [Console]::WriteLine($mode + ' ' + $item.value + ' ' + [bool]$item.valueTruncated)
      }
      [Console]::WriteLine($document.Reads)`;
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
    assert.deepEqual(output.trim().split(/\r?\n/u), [
      'head text True', 'tail text True', 'complete text False', 'error text True', 'unfocused text False', '0',
    ]);
  });

test('WinForms event proxies and stale or multiple-selection providers cannot offer native selection',
  { skip: process.platform !== 'win32' }, () => {
    const script = `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
      $cache = [System.Windows.Automation.CacheRequest]::new()
      ${patternProbe}
      foreach ($framework in 'WinForm','WPF') {
        $element = @{ Cached = @{ FrameworkId = $framework } }
        foreach ($item in @(
          @{ enabled = $true; role = 'TreeItem'; expansion = 'Collapsed' },
          @{ enabled = $true; role = 'TreeItem'; expansion = 'Expanded' },
          @{ enabled = $true; role = 'ListItem'; selected = $false }
        )) {
          Read-Patterns $element $item '1.2'
          if ($item.patterns) { [Console]::WriteLine($framework + ' ' + $item.patterns[0]) }
        }
      }
      $owner = [pscustomobject]@{ multiple = $false }
      $owner | Add-Member ScriptMethod GetRuntimeId { 1,2 }
      $owner | Add-Member ScriptMethod GetCurrentPattern { @{ Current = @{ CanSelectMultiple = $this.multiple } } }
      $row = [pscustomobject]@{ Cached = @{ FrameworkId = 'WPF' }; owner = $owner; selected = $false }
      $row | Add-Member ScriptMethod GetCurrentPattern {
        @{ Current = @{ IsSelected = $this.selected; SelectionContainer = $this.owner } }
      }
      foreach ($mode in 'changed','multiple','other','valid') {
        $owner.multiple = $mode -eq 'multiple'
        $row.selected = $mode -eq 'changed'
        $key = if ($mode -eq 'other') { '3.4' } else { '1.2' }
        $item = @{ enabled = $true; role = 'ListItem'; selected = $false; hit = $true }
        try { Read-Patterns $row $item $key } catch {}
        if ($item.patterns) { [Console]::WriteLine($mode + ' ' + $item.patterns[0]) }
      }`;
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
    assert.deepEqual(output.trim().split(/\r?\n/u), ['WPF expand', 'WPF collapse', 'WPF select', 'valid select']);
  });

test('UIA offers direct invocation only for exposed stateless buttons, menu commands and links',
  { skip: process.platform !== 'win32' }, () => {
    const script = `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
      $cache = [System.Windows.Automation.CacheRequest]::new()
      ${patternProbe}
      $state = @{ FrameworkId = 'Chrome'; IsEnabled = $true; BoundingRectangle = [System.Windows.Rect]::new(0,0,50,20) }
      $element = [pscustomobject]@{ Cached = $state; Current = $state; available = $true; mode = '' }
      $element | Add-Member ScriptMethod GetCachedPropertyValue { $this.available }
      foreach ($item in @(
        @{ enabled = $true; role = 'Button' },
        @{ enabled = $true; role = 'MenuItem'; expansion = 'LeafNode' },
        @{ enabled = $true; role = 'Hyperlink' },
        @{ enabled = $true; role = 'MenuItem'; expansion = 'Collapsed' },
        @{ enabled = $true; role = 'MenuItem'; toggle = 'Off' },
        @{ enabled = $true; role = 'MenuItem'; expansion = 'PartiallyExpanded' },
        @{ enabled = $true; role = 'Hyperlink'; selected = $false },
        @{ enabled = $true; role = 'Custom' },
        @{ enabled = $false; role = 'Hyperlink' },
        @{ enabled = $true; role = 'Button'; unsupported = $true }
      )) {
        $element.available = !$item.unsupported
        Read-Patterns $element $item $null
        if ($item.patterns) { [Console]::WriteLine($item.role + ' ' + $item.patterns[0]) }
      }
      $element | Add-Member ScriptMethod GetRuntimeId { 1,2 }
      $element | Add-Member ScriptMethod GetCurrentPattern { 'ready' }
      $element | Add-Member ScriptMethod GetCurrentPropertyValue {
        param($property)
        if ($property -eq [System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty) {
          if ($this.mode -eq 'branch') { return [System.Windows.Automation.ExpandCollapseState]::Collapsed }
          return [System.Windows.Automation.ExpandCollapseState]::LeafNode
        }
        if ($this.mode -eq 'selectable' -and $property -eq [System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty) {
          return $false
        }
        if ($this.mode -eq 'toggle' -and $property -eq [System.Windows.Automation.TogglePattern]::ToggleStateProperty) {
          return [System.Windows.Automation.ToggleState]::Off
        }
        return [System.Windows.Automation.AutomationElement]::NotSupported
      }
      $armed = @{ command = @{ id = 'x'; key = '1.2'; operation = 'invoke' }; item = @{ patterns = @('invoke') }; element = $element }
      foreach ($mode in 'branch','selectable','toggle','valid') {
        $element.mode = $mode
        try { [Console]::WriteLine($mode + ' ' + (Get-PreparedPattern $armed @{ commit = 'x' })) }
        catch { if ($_.Exception.Message -ne 'stateful') { throw } }
      }`;
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
    assert.deepEqual(output.trim().split(/\r?\n/u), [
      'Button invoke', 'MenuItem invoke', 'Hyperlink invoke', 'MenuItem expand', 'valid ready',
    ]);
  });

test('UIA marks each acknowledged physical target without moving the system cursor', async t => {
  const calls = [], events = [], pointers = [];
  let operation, prepared;
  const { desktop, state, sent, glides } = rig(t, {
    trace: (_, data) => events.push(data),
    onPointer: event => pointers.push(event),
    lookup(hwnd, signal, bounds, point, priority, prepare) {
      const items = rows();
      const target = operation === 'setValue' ? items[4] : items[3];
      Object.assign(target, { patterns: [operation], hit: true });
      if (operation === 'select') Object.assign(target, { role: 'ListItem', selected: false, selectionContainer: 'list' });
      if (operation === 'setValue') Object.assign(target, { selection: '', selectionStart: 0 });
      if (point) {
        assert.equal(priority, true);
        assert.equal(prepare.key, target.key);
        assert.equal(prepare.path, target.path);
        assert.equal(prepare.operation, operation);
        assert.equal(prepare.selectionContainer, target.selectionContainer);
        prepared = prepare;
      }
      return items;
    },
    invoke(id, value, signal, authorize, onDispatch) {
      authorize();
      assert.equal(id, prepared.id);
      assert.equal(value, operation === 'setValue' ? text.text : undefined);
      assert.equal(signal.aborted, false);
      calls.push(operation);
      onDispatch();
      assert.equal(pointers.length, calls.length - 1);
      return 'dispatched';
    },
  });
  state.point = { x: -253, y: -82 };
  const patterns = ['expand', 'collapse', 'select', 'invoke', 'toggle', 'setValue'];
  for (operation of patterns) {
    const { frame } = await desktop.inspect();
    const input = operation === 'setValue' ? { ...text, controlId: 'c5' } : { kind: 'click', controlId: 'c4' };
    const result = await desktop.execute({ ...input, native: operation }, frame.id);
    assert.equal(result.status, 'dispatched');
    assert.equal(result.native, operation);
    assert.equal(result.observation.arrived, undefined);
    assert.deepEqual(pointers.at(-1), { kind: 'target', x: -100, y: operation === 'setValue' ? 40 : 10 });
    assert.equal((await desktop.execute(input, frame.id)).status, 'rejected');
  }
  assert.deepEqual(calls, patterns);
  assert.equal(pointers.length, calls.length);
  assert.equal(sent.length + glides.length, 0);
  assert.deepEqual(desktop.cursor(), { x: -253, y: -82 });
  assert.doesNotMatch(JSON.stringify(events), /临时内容|第二行/u);
});

test('direct expansion marks the verified header, never a button inside the expanded region', async t => {
  const pointers = [];
  let visible = false;
  const { desktop, glides, sent } = rig(t, {
    onPointer: event => pointers.push(event),
    lookup(hwnd, signal, bounds, point, priority, prepare) {
      if (point) {
        assert.deepEqual(point, { x: -100, y: -20 });
        assert.equal(prepare.key, 'group');
      }
      return [
        { ...rows()[1], key: 'group', role: 'Group', expansion: 'Expanded', height: 80, hit: true, patterns: ['collapse'] },
        { ...rows()[1], key: 'header', path: 'doc/group', toggle: 'On', hit: visible },
      ];
    },
    invoke(id, text, signal, authorize, onDispatch) {
      authorize();
      onDispatch();
      return 'dispatched';
    },
  });
  const action = { kind: 'click', native: 'collapse', controlId: 'c1' };
  const first = await desktop.inspect();
  assert.equal((await desktop.execute(action, first.frame.id)).status, 'rejected');
  assert.deepEqual(pointers, []);
  visible = true;
  const second = await desktop.inspect();
  assert.equal((await desktop.execute(action, second.frame.id)).status, 'dispatched');
  assert.deepEqual(pointers, [{ kind: 'target', x: -100, y: -20 }]);
  assert.equal(sent.length + glides.length, 0);
});

test('native input requires a complete unobstructed view at observation, hit test and dispatch', async t => {
  let mode;
  const calls = [];
  const { desktop, screen, sent } = rig(t, {
    lookup(hwnd, signal, bounds, point) {
      const items = rows();
      Object.assign(items[4], { patterns: ['setValue'], hit: true, selection: '', selectionStart: 0 });
      items.modal = mode === (point ? 'modal-at-hit' : 'modal-at-start');
      items.truncated = mode === (point ? 'partial-at-hit' : 'partial-at-start');
      return items;
    },
    invoke(id, value, signal, authorize, onDispatch) {
      if (mode === 'late-menu') screen.menu = true;
      authorize();
      calls.push(mode);
      onDispatch();
      return 'dispatched';
    },
  });
  for (mode of ['menu', 'modal-at-start', 'modal-at-hit', 'partial-at-start', 'partial-at-hit', 'late-menu', 'ready']) {
    screen.menu = mode === 'menu';
    const { frame } = await desktop.inspect();
    const result = await desktop.execute({ ...text, native: 'setValue', controlId: 'c5' }, frame.id);
    assert.equal(result.status, mode === 'ready' ? 'dispatched' : 'rejected', mode);
  }
  assert.deepEqual(calls, ['ready']);
  assert.equal(sent.length, 0);
});

test('UIA never replaces a partial selection or a field whose value was truncated', async t => {
  let edit;
  const { desktop, sent } = rig(t, {
    lookup() {
      const items = rows();
      Object.assign(items[4], { patterns: ['setValue'], hit: true, selection: '', selectionStart: 0 }, edit);
      return items;
    },
    invoke: assert.fail,
  });
  for (edit of [{ selection: '容' }, { selection: undefined }, { selectionStart: undefined }, { selectionStart: 99 },
    { selectionTruncated: true }, { valueTruncated: true },
    { value: undefined }, { role: 'Document' }, { focused: false }]) {
    const { frame } = await desktop.inspect();
    const result = await desktop.execute({ ...text, native: 'setValue', controlId: 'c5' }, frame.id);
    assert.equal(result.status, 'rejected');
  }
  assert.equal(sent.length, 0);
});

test('native control operations honor late revocation, lost replies and preconditions without retry', async t => {
  let mode;
  const calls = [], pointers = [];
  const { desktop, screen, sent, glides } = rig(t, {
    onPointer: event => pointers.push(event),
    lookup(hwnd, signal, bounds, point, priority, prepare) {
      const items = rows();
      Object.assign(items[1], { role: 'ListItem', selected: !(point && mode === 'prior'), selectionContainer: 'list' });
      items[3].patterns = point && mode === 'unsupported' ? [] : ['expand'];
      if (point) assert.deepEqual(prepare.prior,
        [{ key: 'a', path: 'doc', property: 'selected', equals: true, selectionContainer: 'list' }]);
      return items;
    },
    invoke(id, value, signal, authorize, onDispatch) {
      if (mode === 'focus') screen.focus += '2';
      authorize();
      calls.push(mode);
      onDispatch();
      if (mode === 'pause') desktop.pause();
      return mode === 'pause' ? 'dispatched' : 'timeout';
    },
  });
  const action = { kind: 'click', controlId: 'c4', native: 'expand',
    preconditions: [{ controlId: 'c2', property: 'selected', equals: true }] };
  for (mode of ['prior', 'unsupported', 'focus', 'revoked', 'timeout', 'pause']) {
    const { frame } = await desktop.inspect();
    const beforeDispatch = () => { if (mode === 'revoked') throw new Error('revoked'); };
    const result = await desktop.execute(action, frame.id, undefined, undefined, beforeDispatch);
    const possible = mode === 'timeout' || mode === 'pause';
    assert.equal(result.status, possible ? 'unknown' : 'rejected');
    if (possible) assert.equal((await desktop.execute(action, frame.id)).status, 'rejected');
  }
  assert.deepEqual(calls, ['timeout', 'pause']);
  assert.deepEqual(pointers, [{ kind: 'clear' }]);
  assert.equal(sent.length + glides.length, 0);
});

test('landing before the click allows hover only for a freshly confirmed, unchanged control', async t => {
  let change;
  const lookup = (hwnd, signal, bounds, point) => {
    const items = rows();
    if (point) change(items);
    return items;
  };
  const { desktop, native, state, sent, screen } = rig(t, { lookup });
  native.land = point => {
    state.point = point;
    screen.data[(130 * 400 + 200) * 4] ^= 255;
  };
  const action = { kind: 'click', controlId: 'c4' };
  for (change of [
    items => { items[3].key = 'replacement'; },
    items => { items[3].path = 'other'; },
    items => { items[3].y++; },
    items => { items[3].hit = false; },
    items => { items[3].enabled = false; },
    items => { items[2].name = '新行'; },
    () => { state.point = { x: -101, y: 10 }; },
  ]) {
    const { frame } = await desktop.inspect();
    assert.equal((await desktop.execute(action, frame.id)).status, 'rejected');
  }
  assert.equal(sent.length, 0);
  change = () => {};
  const { frame } = await desktop.inspect();
  assert.equal((await desktop.execute(action, frame.id)).status, 'dispatched');
  assert.equal(sent.length, 1);
});

test('pure visual input requires exact physical landing, stable pixels and a valid dispatch lease', async t => {
  const { desktop, native, state, screen, sent } = rig(t);
  const action = { kind: 'click', x: 388, y: 192, unit: 'pixel' };
  const initial = native.land;
  for (const change of [
    () => { state.point = { x: 87, y: 72 }; },
    () => { screen.data[(192 * 400 + 388) * 4] ^= 255; },
    () => { state.revoked = true; },
  ]) {
    native.land = point => { initial(point); change(); };
    assert.equal((await desktop.execute(action, desktop.capture().id)).status, 'rejected');
    state.revoked = false;
  }
  native.land = initial;
  const frame = desktop.capture();
  assert.equal((await desktop.execute(action, frame.id, undefined, undefined, () => {
    throw new Error('expired');
  })).status, 'rejected');
  assert.equal(sent.length, 0);
  const receipt = await desktop.execute(action, frame.id);
  assert.equal(receipt.status, 'dispatched');
  assert.deepEqual(receipt.point, { x: 88, y: 72 });
});

test('an observed effect tolerates repainting but still checks the window and focus', async t => {
  const { desktop, screen, state } = rig(t);
  const { frame } = await desktop.inspect();
  screen.data.fill(255, 400 * 100 * 4, 400 * 101 * 4);
  assert.equal(desktop.current(frame.id), false);
  assert.equal(desktop.current(frame.id, 'effect'), true);
  state.title = 'another conversation';
  assert.equal(desktop.current(frame.id, 'effect'), false);
  state.title = 'title';
  screen.focus = 'another editor';
  assert.equal(desktop.current(frame.id, 'effect'), false);
  screen.focus = '11';
  screen.foreground = 'other';
  assert.equal(desktop.current(frame.id, 'effect'), false);
});

test('a verified app launch tolerates animation but requires the same live foreground application', async t => {
  const { desktop, native, screen, state } = rig(t);
  let application = { name: 'Example', started: 'first' };
  native.application = () => application;
  const view = await desktop.inspect(undefined, true);
  assert.equal(view.application, 'Example');
  assert.ok(!JSON.stringify(view).includes('first'));
  screen.data.fill(255, 400 * 100 * 4, 400 * 101 * 4);
  assert.equal(desktop.current(view.frame.id), false);
  assert.equal(desktop.current(view.frame.id, 'application'), true);
  application = { name: 'Example', started: 'second' };
  assert.equal(desktop.current(view.frame.id, 'application'), false);
  application = { name: 'Example', started: 'first' };
  screen.foreground = '2';
  assert.equal(desktop.current(view.frame.id, 'application'), false);
  screen.foreground = '1';
  state.panel = true;
  assert.equal(desktop.current(view.frame.id, 'application'), false);
});

test('selection changes under the same native focus block typing, stale pages block answers', async t => {
  let selection = '容';
  let selectionStart = 1;
  const { desktop, state, screen, sent } = rig(t, { lookup: () => {
    const items = rows();
    items[4].selection = selection;
    items[4].selectionStart = selectionStart;
    return items;
  } });
  const { frame } = await desktop.inspect();
  assert.ok(desktop.current(frame.id));
  selection = '内';
  assert.equal((await desktop.execute(text, frame.id)).status, 'rejected');
  selection = '容';
  selectionStart = 0;
  assert.equal((await desktop.execute(text, frame.id)).status, 'rejected');
  assert.equal(sent.length, 0);
  for (let y = 90; y < 115; y++) screen.data[(y * 400 + 150) * 4] ^= 255;
  assert.ok(desktop.current(frame.id)); // blinking caret
  screen.data[(90 * 400 + 160) * 4] ^= 255;
  assert.ok(!desktop.current(frame.id));
  const other = desktop.capture();
  state.title = 'next';
  assert.ok(!desktop.current(other.id));
});

test('cancellation while waiting for a hit test never sends the button event', async t => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { desktop, sent } = rig(t, { lookup: (hwnd, signal, bounds, point) => {
    if (!point) return rows();
    entered.resolve();
    return finish.promise;
  } });
  const { frame } = await desktop.inspect();
  const controller = new AbortController();
  const action = { kind: 'click', controlId: 'c4' };
  const pending = desktop.execute(action, frame.id, controller.signal);
  await entered.promise;
  assert.equal((await desktop.execute(action, frame.id)).status, 'rejected');
  controller.abort();
  finish.resolve(rows());
  assert.equal((await pending).status, 'rejected');
  assert.equal(sent.length, 0);
});

test('a replaced document blocks a visual click even at an identical pixel under the same title', async t => {
  const { desktop, sent } = rig(t, { lookup: (hwnd, signal, bounds, point) => [{
    x: -300, y: -120, width: 400, height: 200, role: 'Document', name: 'Report',
    key: point ? 'new-tab' : 'old-tab', path: 'window', enabled: true,
  }] });
  const { frame } = await desktop.inspect();
  const result = await desktop.execute({ kind: 'click', x: 30, y: 30, unit: 'pixel' }, frame.id);
  assert.equal(result.status, 'rejected');
  assert.equal(sent.length, 0);
});

test('beforeInput can reject an action before travel or typing', async t => {
  const { desktop, state, glides, sent } = rig(t);
  const kinds = [];
  const beforeInput = kind => {
    kinds.push(kind);
    throw new Error('目标已撤销');
  };
  const run = action => desktop.execute(action, desktop.capture().id, undefined, beforeInput);
  state.target = '0';
  assert.equal((await run(click)).status, 'rejected');
  assert.deepEqual(kinds, []);
  state.target = '1';
  for (const action of [click, text]) {
    const result = await run(action);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, '目标已撤销');
  }
  assert.deepEqual(kinds, ['click', 'type']);
  assert.equal(glides.length + sent.length, 0);
});

test('the UIA probe reuses its worker and ignores late replies after cancellation and timeout', async t => {
  const workers = [], messages = [];
  const controls = createControlLookup(() => {
    const worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill() { this.killed = true; },
    });
    worker.stdin.on('data', chunk => messages.push(JSON.parse(Buffer.from(chunk.toString(), 'base64').toString())));
    workers.push(worker);
    return worker;
  });
  t.after(controls.close);
  const controller = new AbortController();
  const bounds = { x: -300, y: -120, width: 400, height: 200 };
  const query = (signal = new AbortController().signal) => controls.listControls('77', signal, bounds);
  const reply = items => Buffer.from(JSON.stringify({ items })).toString('base64') + '\n';
  const first = query();
  const hit = controls.listControls('77', controller.signal, bounds, { x: 8, y: 9 }, true);
  assert.equal(messages.length, 1);
  workers[0].stdout.write(reply(rows()));
  assert.deepEqual(await first, rows());
  assert.deepEqual(messages[0], { hwnd: '77', bounds });
  assert.deepEqual(messages[1], { hwnd: '77', bounds, point: { x: 8, y: 9 } });
  assert.equal(await query(), undefined);
  workers[0].stdout.write(reply([]));
  assert.deepEqual(await hit, []);
  const cancelled = query(controller.signal);
  assert.equal(workers.length, 1);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.ok(workers[0].killed);
  const delayed = query();
  workers[0].stdout.write(reply(rows()));
  assert.deepEqual(await delayed, { timeout: true });
  assert.ok(workers[1].killed);
  const next = query();
  workers[1].stdout.write(reply(rows()));
  workers[2].stdout.write(reply([]));
  assert.deepEqual(await next, []);
  controls.close();
  assert.ok(workers[2].killed);
});

test('the UIA helper cannot enter an operation without a live grant and treats a lost reply conservatively', async t => {
  const workers = [], writes = [], dispatches = [];
  const ui = createControlLookup(() => {
    const worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill() { this.killed = true; },
    });
    worker.stdin.on('data', data => writes.push(data.toString().trim()));
    workers.push(worker);
    return worker;
  }, true);
  t.after(ui.close);
  const signal = new AbortController().signal;
  const invoke = (id, authorize) => ui.invokePrepared(id, undefined, signal, authorize, () => dispatches.push(id));
  const first = invoke('first', () => {});
  workers[0].stdout.write('ready\n');
  assert.equal(writes.at(-1), 'first');
  workers[0].stdout.write('calling\ndispatched\n');
  assert.equal(await first, 'dispatched');
  const rejected = invoke('second', () => { throw new Error('cancel'); });
  workers[0].stdout.write('ready\n');
  assert.notEqual(writes.at(-1), 'second');
  assert.equal(await rejected, 'rejected');
  assert.ok(workers[0].killed);
  const query = ui.listControls('1', signal, {});
  workers[1].stdout.write(Buffer.from(JSON.stringify({ items: [], visited: 7, truncated: true })).toString('base64') + '\n');
  assert.equal((await query).visited, 7);
  const lost = invoke('third', () => {});
  workers[1].stdout.write('ready\n');
  assert.equal(writes.at(-1), 'third');
  workers[1].emit('exit');
  assert.equal(await lost, 'unknown');
  assert.deepEqual(dispatches, ['first', 'third']);
});

test('an interruption after dispatch returns unknown and never repeats the original effect', async t => {
  const { desktop, state, sent } = rig(t);
  const frame = desktop.capture();
  state.after = () => desktop.cancel();
  const receipt = await desktop.execute(text, frame.id);
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.verificationPending, true);
  assert.equal((await desktop.execute(text, frame.id)).status, 'rejected');
  assert.equal(sent.length, 1);
});

test('multiline continuations compare UIA offsets before normalizing line breaks', async t => {
  const body = '首行\n' + 'a'.repeat(80);
  for (const newline of ['\r\n', '\n', '\r']) {
    for (const changed of [false, true]) {
      const start = '已有' + newline + '前';
      const editor = { ...rows()[4], value: start + '后', selection: '', selectionStart: start.length };
      const { desktop, native } = rig(t, { lookup: () => [editor] });
      const { frame } = await desktop.inspect();
      native.send = async (input, hwnd, target, options) => {
        options.onDispatch();
        const prefix = input.text.slice(0, 64);
        Object.assign(options.textProgress, { sent: 64, possible: 64, batches: 1 });
        const inserted = prefix.replace('\n', newline).replace('首', changed ? '另' : '首');
        editor.value = start + inserted + '后';
        editor.selectionStart = start.length + inserted.length;
        await options.checkText(prefix);
        Object.assign(options.textProgress, { sent: body.length, possible: body.length, batches: 2 });
      };
      const reply = await desktop.execute({ kind: 'type', text: body }, frame.id);
      assert.equal(reply.status, changed ? 'unknown' : 'dispatched', JSON.stringify({ newline, changed }));
      assert.equal(reply.textProgress.sent, changed ? 64 : body.length);
      if (changed) assert.match(reply.reason, /输入控件或选区已变化/u);
    }
  }
});

test('continuations validate the actual editor, selection and document under a shared window', async t => {
  const body = 'a'.repeat(80);
  for (const change of ['none', 'field', 'selection', 'document', 'modal', 'prefix']) {
    const editor = { ...rows()[4], value: '前后', selection: '', selectionStart: 1 };
    const tab = { ...rows()[1], role: 'TabItem', selected: true };
    const current = Object.assign([editor, tab], { modal: false });
    const { desktop, native } = rig(t, { lookup: () => current });
    const { frame } = await desktop.inspect();
    native.send = async (input, hwnd, target, options) => {
      options.onDispatch();
      Object.assign(options.textProgress, { sent: 64, possible: 64, batches: 1 });
      editor.value = '前' + body.slice(0, 64) + '后';
      editor.selectionStart = 65;
      tab.name = '新标题';
      if (change === 'field') editor.key = 'other';
      if (change === 'selection') editor.selectionStart = 0;
      if (change === 'document') tab.key = 'other';
      if (change === 'modal') current.modal = true;
      if (change === 'prefix') editor.value = '先' + editor.value.slice(1);
      await options.checkText(body.slice(0, 64));
      Object.assign(options.textProgress, { sent: 80, possible: 80, batches: 2 });
    };
    const reply = await desktop.execute({ kind: 'type', text: body }, frame.id);
    assert.equal(reply.status, change === 'none' ? 'dispatched' : 'unknown', change);
    assert.equal(reply.verificationPending, change !== 'none');
    assert.equal(reply.textProgress.total, 80);
    assert.equal(reply.textProgress.sent, change === 'none' ? 80 : 64);
    assert.equal((await desktop.execute(text, frame.id)).status, 'rejected');
  }
});

test('native rejection and partially accepted input are different receipts', async t => {
  const { desktop, native } = rig(t);
  native.send = () => { throw new Error('stale foreground'); };
  const rejected = await desktop.execute(text, desktop.capture().id);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.verificationPending, false);
  native.send = (input, foreground, target, options) => {
    options.onDispatch();
    throw new Error('interrupted');
  };
  const receipt = await desktop.execute(text, desktop.capture().id);
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.verificationPending, true);
  assert.ok(receipt.dispatchedAt);
  assert.equal(receipt.completedAt, undefined);
});

test('separate press, motion and release use a single gesture lifetime and takeover releases in place', async t => {
  const { desktop, state, native, sent, interruptions } = rig(t);
  for (const kind of ['mouse_down', 'move', 'mouse_up', 'mouse_down']) {
    assert.equal((await desktop.execute({ ...click, kind }, desktop.capture().id)).status, 'dispatched');
  }
  assert.ok(sent.every(item => item.signal === sent[0].signal));
  assert.equal(native.holding, true);
  state.callbacks.onTakeover('escape');
  assert.equal(native.holding, false);
  assert.deepEqual(interruptions, ['escape']);
  assert.throws(desktop.capture);
});
