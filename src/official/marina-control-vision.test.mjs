import assert from 'node:assert/strict';
import test from 'node:test';
import { changedWorkspace, earlierImage, previousImage, rememberVisual, visualEvidence } from './marina-control-vision.mjs';

const goal = { id: 'G1', version: 1 };

function frame(id, color, width = 32, height = 24) {
  const bounds = { x: -width, y: 30, width, height };
  return { id, width, height, bounds, foreground: '42', data: Buffer.alloc(width * height * 4, color) };
}

function remember(reference, step, picture, effect = 'navigate', task = goal) {
  const receipt = { goal: task.id, version: task.version, step, effect,
    action: { kind: 'click', x: Math.floor(picture.width / 2), y: Math.floor(picture.height / 2), unit: 'pixel' } };
  return rememberVisual(reference, task, receipt, picture);
}

test('controls outside a visual workspace do not conceal independently verified changes', () => {
  const before = frame(1, 0, 400, 300);
  const current = frame(2, 0, 400, 300);
  const action = { kind: 'click', unit: 'pixel', x: 160, y: 140 };
  const controls = [
    { role: 'Document', x: 0, y: 50, width: 400, height: 250 },
    { role: 'Button', x: 0, y: 0, width: 200, height: 50 },
  ];
  const view = { frame: current, controls };
  current.data.fill(255, 0, 400 * 4 * 40);
  assert.equal(changedWorkspace(view, before, action), undefined);
  current.data.fill(255, 400 * 4 * 260);
  assert.ok(changedWorkspace(view, before, action));
  controls.push({ role: 'Button', x: 150, y: 130, width: 40, height: 40 });
  assert.equal(changedWorkspace(view, before, action), undefined);
});

test('a static screen preserves the latest receipt and does not displace a distinct earlier frame', () => {
  const start = remember(undefined, 1, frame(1, 0));
  const repeated = remember(start, 2, frame(2, 0));
  const opened = remember(repeated, 3, frame(3, 10));
  const unchanged = remember(opened, 4, frame(4, 10));
  const next = frame(5, 20);
  assert.equal(repeated.keyFrame, undefined);
  assert.equal(previousImage(unchanged, unchanged.receipt, next).id, 4);
  assert.equal(earlierImage(unchanged, unchanged.receipt, next).id, 2);
  assert.equal(earlierImage(unchanged, unchanged.receipt, frame(5, 0)), undefined);
  assert.equal(previousImage(unchanged, opened.receipt, next), undefined);
  assert.equal(earlierImage(unchanged, opened.receipt, next), undefined);
  const navigated = remember(unchanged, 5, next);
  assert.equal(navigated.keyFrame.id, 4);
  assert.equal(navigated.keyFrame.keyFrame, undefined);
});

test('consecutive edits keep the first pre-edit screen until navigation or undo', () => {
  const navigation = remember(undefined, 1, frame(1, 0));
  const first = remember(navigation, 2, frame(2, 1), 'edit');
  const second = remember(first, 3, frame(3, 2), 'edit');
  const third = remember(second, 4, frame(4, 3), 'edit');
  assert.equal(third.keyFrame.id, 2);
  assert.equal(remember(third, 5, frame(5, 4)).keyFrame.id, 4);
  assert.equal(remember(third, 5, frame(5, 1), 'edit').keyFrame.id, 4);
});

test('old visual context cannot cross tasks, revisions, receipt gaps or display changes', () => {
  const reference = remember(remember(undefined, 1, frame(1, 0)), 2, frame(2, 1));
  const next = frame(3, 2);
  for (const task of [{ ...goal, id: 'G2' }, { ...goal, version: 2 }]) {
    assert.equal(remember(reference, 3, next, 'navigate', task).keyFrame, undefined);
    assert.equal(rememberVisual(reference, task, reference.receipt, next), undefined);
  }
  assert.equal(remember(reference, 4, next).keyFrame, undefined);
  for (const change of [{ foreground: '43' }, { bounds: { ...next.bounds, x: 0 } },
    { desktopBounds: { ...next.bounds, width: 100 } }, { bounds: undefined }]) {
    const changed = { ...next, ...change };
    assert.equal(remember(reference, 3, changed).keyFrame, undefined);
    assert.equal(previousImage(reference, reference.receipt, changed), undefined);
    assert.equal(earlierImage(reference, reference.receipt, changed), undefined);
  }
});

test('the 64 MiB history budget prioritizes the immediate comparison', () => {
  const width = 4096, height = 2049;
  const one = remember(undefined, 1, frame(1, 0, width, height));
  const second = frame(2, 0, width, height);
  second.data[0] = 100;
  const two = remember(one, 2, second);
  assert.equal(two.frame.id, 2);
  assert.equal(two.keyFrame, undefined);
  assert.equal(remember(two, 3, frame(3, 0, width, 4097)), undefined);
});

test('a key frame uses the same desktop crop and disappears when only the margin outside it changed', () => {
  const keyFrame = frame(1, 10, 800, 600);
  const before = frame(2, 20, 800, 600);
  const current = frame(3, 30, 800, 600);
  const view = { frame: current, controls: [{ role: 'Image', x: 200, y: 100, width: 400, height: 300 }] };
  const { receipt } = remember(undefined, 1, before);
  const detail = visualEvidence(view, receipt, before, { keyFrame });
  assert.deepEqual(detail.keyFrame.bounds, detail.frame.bounds);
  assert.deepEqual(detail.keyFrame.bounds, detail.beforeFrame.bounds);
  assert.equal(detail.keyFrame.data[0], 10);
  assert.ok(detail.keyFrame.width < current.width);
  assert.equal(visualEvidence(view, receipt, before, { keyFrame, full: true }).keyFrame, keyFrame);
  assert.equal(visualEvidence(view, receipt, before, { keyFrame, refresh: true }).keyFrame, undefined);
  for (const other of [before, current]) {
    const duplicate = { ...keyFrame, data: Buffer.from(other.data) };
    duplicate.data[0] = 50;
    assert.equal(visualEvidence(view, receipt, before, { keyFrame: duplicate }).keyFrame, undefined);
  }
});

test('recovery shows distinct full screens even if their landing details match', () => {
  const before = frame(1, 20, 800, 600);
  const { receipt } = remember(undefined, 1, before);
  receipt.action.x = 780;
  receipt.action.y = 565;
  const current = frame(2, 30, 800, 600);
  const changed = frame(3, 30, 800, 600);
  changed.data[0] = 200;
  const inspect = picture => visualEvidence({ frame: picture, controls: [] }, receipt, before,
    { recovering: true, full: true, refresh: true, keyFrame: before });
  const first = inspect(current);
  const second = inspect(changed);
  assert.equal(first.frame, current);
  assert.equal(second.frame, changed);
  assert.equal(first.detail.id, current.id);
  assert.equal(second.detail.id, changed.id);
  assert.equal(first.beforeFrame, before);
  assert.equal(first.keyFrame, undefined);
  assert.deepEqual(first.inset, { x: 320, y: 240, width: 480, height: 360, scale: 2 });
  assert.deepEqual(first.detail.data, second.detail.data);
  const other = { ...current, foreground: 'another' };
  assert.deepEqual(inspect(other), { frame: other });
});
