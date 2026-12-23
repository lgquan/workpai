import assert from 'node:assert/strict';
import test from 'node:test';
import { cropFrame, frameHistory, physicalPoint, stableLanding, zoomBounds } from './marina-desktop-frames.mjs';
import { createMarinaDesktop } from './marina-desktop.mjs';

const bounds = { x: -3200, y: -160, width: 6000, height: 1800 };

test('the model grid maps into an unpadded negative-origin desktop and nested physical crops', () => {
  const view = { bounds };
  assert.deepEqual(physicalPoint(view, { x: 0, y: 0 }), { x: -3200, y: -160 });
  assert.deepEqual(physicalPoint(view, { x: 999, y: 999 }), { x: 2799, y: 1639 });
  for (const x of [-1, 1000, NaN, 0.5, '1', undefined]) {
    assert.equal(physicalPoint(view, { x, y: 0 }), undefined);
  }
  const first = zoomBounds(view, { x: 250, y: 0, width: 750, height: 500 });
  assert.deepEqual(first, { x: -1700, y: -160, width: 4500, height: 900 });
  const second = zoomBounds({ bounds: first }, { x: 0, y: 500, width: 500, height: 500 });
  assert.deepEqual(second, { x: -1700, y: 290, width: 2250, height: 450 });
  assert.deepEqual(physicalPoint({ bounds: second }, { x: 999, y: 999 }), { x: 549, y: 739 });
  assert.equal(zoomBounds(view, { x: 50, y: 0, width: 951, height: 1 }), undefined);
});

test('original pixels map exactly at both edges without a normalized-grid round trip', () => {
  assert.deepEqual(physicalPoint({ bounds }, { x: 3457, y: 1706 }, 'pixel'), { x: 257, y: 1546 });
  const point = { x: 5999, y: 1799 };
  assert.deepEqual(physicalPoint({ bounds }, point, 'pixel'), { x: 2799, y: 1639 });
  for (const x of [6000, -1, 0.1, '1']) assert.equal(physicalPoint({ bounds }, { ...point, x }, 'pixel'), undefined);
  assert.equal(physicalPoint({ bounds }, { x: 500, y: 100 }, 'unsupported'), undefined);
});

test('the local crop copies native BGRA rows and rejects out-of-bounds regions', () => {
  const frame = { width: 5, height: 3, data: Buffer.from(Array.from({ length: 60 }, (_, i) => i)),
    bounds: { x: -3, y: -1, width: 5, height: 3 } };
  const crop = { x: -2, y: 0, width: 2, height: 2 };
  const detail = cropFrame(frame, crop);
  assert.deepEqual(detail.data, Buffer.concat([frame.data.subarray(24, 32), frame.data.subarray(44, 52)]));
  assert.throws(() => cropFrame(frame, { ...crop, x: -4 }));
  assert.throws(() => cropFrame(frame, { ...crop, height: 3 }));
});

test('the frame index shares static pixels and expires old references by count and age', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const history = frameHistory();
  const first = history.add({ data: Buffer.alloc(4), at: now });
  const second = history.add({ data: Buffer.alloc(4), at: ++now });
  assert.notEqual(first.id, second.id);
  assert.equal(first.data, second.data);
  for (let i = 0; i < 127; i++) history.add({ data: Buffer.alloc(4, i), at: ++now });
  assert.equal(history.get(first.id), undefined);
  assert.equal(history.get(second.id).frame, second);
  now += 30_000;
  assert.equal(history.get(second.id).frame, second);
  now += 15_001;
  assert.equal(history.get(second.id), undefined);
});

test('landing comparison tolerates rendering noise but protects the central pixel and label', () => {
  const width = 180, height = 80;
  const before = { width, height, bounds: { x: -10, y: 0, width, height }, data: Buffer.alloc(width * height * 4) };
  const after = { ...before, data: Buffer.from(before.data) };
  const point = { x: 40, y: 40 };
  const index = (point.y * width + point.x) * 4;
  after.data[0] = 255;
  after.data[index] = 3;
  assert.ok(stableLanding(before, after, point));
  after.data[index] = 255;
  assert.equal(stableLanding(before, after, point), false);
  after.data[index] = 0;
  after.data.fill(255, index + 40, index + 80);
  assert.equal(stableLanding(before, after, point), false);
});

test('sampling coalesces concurrent requests and invalidates stale in-flight frames on cancellation', async t => {
  const sample = { width: 1, height: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, foreground: '2',
    data: Buffer.alloc(4), at: performance.now() };
  let count = 0, closed = 0;
  const pending = Promise.withResolvers();
  const driver = {
    createDesktopNative: () => ({
      check: () => '2', capture: () => ({ ...sample, data: Buffer.alloc(4, 255) }),
      close() {}, status() {}, releaseHeld() {},
    }),
    sampleInBackground: () => ({
      read: () => { count++; return pending.promise; },
      close: () => { closed++; },
    }),
  };
  const desktop = createMarinaDesktop({ driver });
  t.after(desktop.close);
  const a = desktop.sample(), b = desktop.sample();
  assert.equal(count, 1);
  desktop.cancel();
  pending.resolve(sample);
  assert.equal((await a).id, (await b).id);
  assert.equal((await a).data[0], 255);
  desktop.pause();
  assert.equal(closed, 1);
  await assert.rejects(desktop.sample());
  desktop.resume();
  assert.equal((await desktop.sample()).data[0], 0);
  desktop.close();
  assert.equal(closed, 2);
  desktop.resume();
  await assert.rejects(desktop.sample());
});

test('a window switching during capture drops transient mismatches and samples the new foreground', async t => {
  const current = { width: 1, height: 1, bounds: { x: 0, y: 0, width: 1, height: 1 }, foreground: '2',
    data: Buffer.alloc(4), at: performance.now() };
  const samples = [null, { ...current, foreground: '1' }, current];
  const driver = {
    createDesktopNative: () => ({ check: () => '2', capture: assert.fail, close() {}, status() {}, releaseHeld() {} }),
    sampleInBackground: () => ({ read() { return samples.shift(); }, close() {} }),
  };
  const desktop = createMarinaDesktop({ driver });
  t.after(desktop.close);
  assert.equal((await desktop.sample()).foreground, '2');
  assert.equal(samples.length, 0);
});

test('a cancelled watcher cannot publish an old worker frame or reuse it after input', { timeout: 4000 }, async t => {
  const initial = { width: 8, height: 8, bounds: { x: 0, y: 0, width: 8, height: 8 },
    foreground: '1', focus: '3', data: Buffer.alloc(8 * 8 * 4) };
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let reads = 0, notices = 0;
  const driver = {
    createDesktopNative: () => ({
      check: () => '1', status: () => ({ owner: 'app' }), capture: () => initial,
      close() {}, releaseHeld() {}, send() {},
    }),
    sampleInBackground: () => ({
      read() {
        started.resolve();
        if (++reads <= 2) return pending.promise;
        return { ...initial, at: performance.now() };
      },
      close() {},
    }),
  };
  const desktop = createMarinaDesktop({ driver });
  t.after(desktop.close);
  const { frame } = await desktop.inspect();
  const flight = new AbortController();
  const stop = desktop.watch(frame.id, flight.signal, () => notices++);
  await started.promise;
  const old = { ...initial, focus: '9', at: performance.now() };
  flight.abort();
  const result = await desktop.execute({ kind: 'key', key: 'Enter' }, frame.id);
  assert.equal(result.status, 'dispatched');
  const after = desktop.sample();
  pending.resolve(old);
  assert.equal((await after).focus, '3');
  assert.equal(reads, 3);
  assert.deepEqual(stop(), { samples: 0 });
  assert.equal(notices, 0);
});

test('a late sample and a duplicate sample cannot confirm a planning change', { timeout: 4000 }, async t => {
  const initial = { width: 80, height: 80, bounds: { x: 0, y: 0, width: 80, height: 80 },
    foreground: '1', focus: '3', data: Buffer.alloc(80 * 80 * 4) };
  const replacement = { ...initial, data: Buffer.alloc(initial.data.length, 255) };
  const frames = [];
  const driver = {
    createDesktopNative: () => ({
      check: () => '1', status: () => ({ owner: 'app' }), capture: () => initial,
      close() {}, releaseHeld() {},
    }),
    sampleInBackground: () => ({ read: () => frames.shift(), close() {} }),
  };
  const desktop = createMarinaDesktop({ driver });
  t.after(desktop.close);
  const { frame } = await desktop.inspect();
  frames.push(
    { ...replacement, at: frame.at + 2 },
    { ...replacement, at: frame.at + 2 },
    { ...replacement, at: frame.at + 1, focus: '7' },
    { ...replacement, at: frame.at + 3 },
  );
  const done = Promise.withResolvers();
  const stop = desktop.watch(frame.id, undefined, done.resolve);
  assert.equal(await done.promise, 'overlay');
  assert.equal(frames.length, 0);
  assert.deepEqual(stop(), { samples: 2, reason: 'overlay' });
});
