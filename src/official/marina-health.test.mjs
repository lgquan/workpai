import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTestSession } from './test/session-fixture.mjs';
import { observeMarinaHealth } from './marina-health.mjs';
import { healthEvent, runHealthProjection } from './worker/native-conversation.mjs';
import { reviewInterval } from './worker/run-health.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const listeners = new Map();
  const ctx = { on(key, handler) { listeners.set(key, handler); return () => listeners.delete(key); } };
  const session = createTestSession('marina');
  const agent = { session, id: session.id };
  const log = [];
  const close = observeMarinaHealth(ctx, id => id === session.id, { write: (...args) => log.push(args) });
  t.after(close);
  const event = (type, data) => listeners.get('session/event')(session, { type, data });
  const stream = (type, extra) => listeners.get('agent/assistant-stream')({ agent, frame: { type, attemptId: 'a', ...extra } });
  const codes = () => session.snapshotEvents().filter(row => row.type === healthEvent).map(row => row.data.code);
  function tick(count) {
    for (let i = 0; i < count; i++) t.mock.timers.tick(reviewInterval);
  }
  event('turn/start', { turn: 1 });
  event('step/start', { turn: 1, step: 1 });
  return { session, event, stream, listeners, codes, tick, log };
}

test('Marina coalesces real silence, ignores empty/late frames and clears the local status on valid progress', async t => {
  const { event, stream, codes, tick, log } = fixture(t);
  stream('start', { turn: 1, step: 1 });
  for (let index = 0; index < 60; index++) {
    tick(1);
    stream('chunk', { chunk: { type: 'reasoning-delta', text: 'private content' } });
  }
  await Promise.resolve();
  assert.deepEqual(codes(), []);
  for (let index = 0; index < 50; index++) {
    tick(1);
    stream('chunk', { chunk: { type: 'text-delta', text: '' } });
    stream('chunk', { attemptId: 'stale', chunk: { type: 'text-delta', text: 'late' } });
  }
  await Promise.resolve();
  assert.deepEqual(codes(), ['model']);
  stream('chunk', { chunk: { type: 'tool-call-delta', argumentsDelta: 'private content' } });
  await Promise.resolve();
  assert.deepEqual(codes(), ['model', null]);
  assert.doesNotMatch(JSON.stringify(log), /private content/);
  event('turn/end', { turn: 1 });
  tick(60);
  await Promise.resolve();
  assert.deepEqual(codes(), ['model', null]);
  assert.equal(runHealthProjection.apply('model', { type: 'turn/end' }), null);
  assert.equal(runHealthProjection.apply('model', { type: 'turn/start' }), null);
});

test('questions, approvals and retry waits stay quiet; tool peers and active turns are isolated', async t => {
  const { session, event, listeners, codes, tick } = fixture(t);
  const step = { turn: 1, step: 1 };
  event('tool/call', { ...step, callId: 'question', name: 'ask_user_question' });
  tick(80);
  event('tool/result', { ...step, message: { toolCallId: 'question' } });
  event('tool/call', { ...step, callId: 'script', name: 'run_code' });
  const nested = { rootCallId: 'script', subCallId: 'nested', name: 'request_user_input' };
  event('tool/ptc-dispatch-start', nested);
  tick(80);
  await Promise.resolve();
  assert.deepEqual(codes(), []);
  event('tool/ptc-dispatch', nested);
  event('tool/result', { ...step, message: { toolCallId: 'script' } });
  event('approval/asked', { id: 'permission' });
  tick(80);
  event('approval/decided', { id: 'permission' });
  event('llm/retry', { ...step, retryId: 'retry', delayMs: 1_800_000 });
  event('llm/retry-started', { ...step, retryId: 'old' });
  tick(80);
  await Promise.resolve();
  assert.deepEqual(codes(), []);
  event('llm/retry-started', { ...step, retryId: 'retry' });
  for (const callId of ['one', 'two']) event('tool/call', { ...step, name: 'run_code', callId });
  for (let i = 0; i < 50; i++) {
    tick(1);
    event('tool/ptc-dispatch', { rootCallId: 'one' });
  }
  await Promise.resolve();
  assert.deepEqual(codes(), ['tool']);
  event('tool/result', { ...step, message: { toolCallId: 'two' } });
  await Promise.resolve();
  assert.deepEqual(codes(), ['tool', null]);
  event('turn/start', { turn: 2 });
  event('turn/end', { turn: 1 });
  listeners.get('session/event')({ id: 'other' }, { type: 'turn/start', data: { turn: 1 } });
  event('compaction/start', { turn: 2, compactionId: 'compact' });
  tick(42);
  await Promise.resolve();
  assert.deepEqual(codes(), ['tool', null, 'compacting']);
  listeners.get('session/disposed')(session);
  tick(80);
  await Promise.resolve();
  assert.deepEqual(codes(), ['tool', null, 'compacting']);
});
