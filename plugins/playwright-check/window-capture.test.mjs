import assert from 'node:assert/strict';
import test from 'node:test';
import { captureOpenWindow } from './window-capture.mjs';

const signal = new AbortController().signal;
const region = { x: 5, y: 2, width: 170, height: 36, anchor: 'top-right' };
const title = 'Fixture';
const window = { name: title, id: 'window:1:0' };

test('window capture passes the approved source and region to the frame capture', async () => {
  const calls = [];
  const result = await captureOpenWindow(async ({ thumbnailSize }) => {
    calls.push(thumbnailSize.width);
    return [window];
  }, (source, clip, captureSignal) => {
    calls.push('capture');
    assert.equal(source, window);
    assert.deepEqual(clip, region);
    assert.equal(captureSignal, signal);
    return { width: 170, height: 36, png: 'PNG' };
  }, { title, region }, signal, async details => {
    calls.push('approve');
    assert.deepEqual(details, { title, region });
    return true;
  });
  assert.deepEqual(calls, [0, 'approve', 0, 'capture']);
  assert.deepEqual(result, { status: 'completed', title, width: 170, height: 36, png: 'PNG' });
});

test('window capture refuses denied, ambiguous, and replaced windows', async () => {
  const unexpected = () => assert.fail('unexpected capture');
  const denied = await captureOpenWindow(async ({ thumbnailSize }) => {
    assert.equal(thumbnailSize.width, 0);
    return [window];
  }, unexpected, { title }, signal, async () => false);
  assert.equal(denied.status, 'skipped');
  const other = { ...window, id: 'window:2:0' };
  await assert.rejects(captureOpenWindow(async () => [window, other], unexpected, { title }, signal, unexpected), /多个同名/);
  let enumerations = 0;
  await assert.rejects(captureOpenWindow(async () => [enumerations++ ? other : window],
    unexpected, { title }, signal, async () => true), /窗口已变更/);
});
