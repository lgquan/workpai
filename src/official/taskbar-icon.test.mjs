import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskbarIconBitmap } from './generated/taskbar-icon.js';

test('one unseen conversation has a white number on a dark round Windows overlay', () => {
  const icon = taskbarIconBitmap(1);
  assert.equal(icon.length, 16 * 16 * 4);
  const pixel = (x, y) => icon.subarray((y * 16 + x) * 4, (y * 16 + x + 1) * 4);
  assert.equal(pixel(0, 0)[3], 0);
  assert.equal(pixel(15, 15)[3], 0);
  assert.ok(pixel(8, 8).every(channel => channel > 230));
  assert.ok(pixel(3, 8)[2] < 60 && pixel(3, 8)[3] === 255);
  for (let i = 0; i < icon.length; i += 4) {
    const [b, g, r, a] = icon.subarray(i, i + 4);
    assert.ok(b <= a && g <= a && r <= a, 'native bitmaps use premultiplied alpha');
  }
});

test('one to 99 unseen conversations remain distinguishable, larger counts share an overflow mark', () => {
  const icons = Array.from({ length: 100 }, (_, i) => taskbarIconBitmap(i + 1).toString('hex'));
  assert.equal(new Set(icons).size, 100);
  assert.deepEqual(taskbarIconBitmap(1000), taskbarIconBitmap(100));
});

test('a zero or invalid conversation count leaves the app icon unobscured', () => {
  for (const count of [0, -1, NaN, 1.5]) assert.ok(taskbarIconBitmap(count).every(channel => channel === 0));
});
