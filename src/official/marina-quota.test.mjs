import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { openMarinaControl } from './marina-control.mjs';
import { createMarinaModels } from './marina-models.mjs';

const route = {
  model: 'deepseek-v4.1-flash', baseUrl: 'https://api.beatapi.io/v1', protocol: 'openai-responses',
  routeId: 'b'.repeat(64), acceptsImages: true, apiKey: 'fixture',
};
const signal = new AbortController().signal;
const frame = { width: 2, height: 2, data: Buffer.alloc(16) };
const success = (reply = {}) => Response.json({
  object: 'response', status: 'completed', model: route.model,
  output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] }],
});

// Keep the clock monotonic across tests. The quota outlives each individual
// controller, so start each test after all slots from the last one expired.
let origin = 0;
function fixture(t, respond) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: origin });
  t.mock.method(performance, 'now', () => Date.now());
  syncBuiltinESMExports();
  t.after(() => {
    origin = Date.now() + 61_000;
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const starts = [];
  function connect() {
    return createMarinaModels({
      configuredRoute: route, decisionModel: 'configured:' + route.routeId,
      fetchImpl() {
        starts.push(Date.now() - origin);
        return respond(starts.length);
      },
    });
  }
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await flush();
  }
  return { connect, starts, advance };
}

test('BeatAPI shares ten rolling slots across sessions, speech and screen decisions', async t => {
  const visual = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { connect, starts, advance } = fixture(t, count => {
    if (count !== 10) return success();
    entered.resolve();
    return visual.promise;
  });
  const models = connect();
  await models.propose({ signal });
  await advance(1000);
  for (let i = 0; i < 8; i++) await models.propose({ signal });
  const decision = models.decide({ signal, frame, context: {} });
  await entered.promise;
  const reopened = connect();
  assert.equal(reopened.quotaDelay(), 60_000);
  const queued = [models.propose({ signal }), reopened.decide({ signal, context: {} })];
  const controller = new AbortController();
  const cancelled = reopened.propose({ signal: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  visual.resolve(success());
  await decision;
  await advance(59_999);
  assert.equal(starts.length, 10);
  await advance(1);
  assert.equal(starts.length, 11);
  assert.equal(reopened.quotaDelay(), 1000);
  await advance(1000);
  await Promise.all(queued);
  assert.deepEqual(starts.slice(10), [61_000, 62_000]);
});

test('BeatAPI counts HTTP 429 retries, observes Retry-After and stops after two retries', async t => {
  const { connect, starts, advance } = fixture(t, count => {
    if (count <= 7) return success();
    return new Response('', { status: 429, headers: { 'Retry-After': '1.5' } });
  });
  const models = connect();
  for (let i = 0; i < 7; i++) await models.propose({ signal });
  const failure = assert.rejects(models.propose({ signal }), { code: 'DESKTOP_RATE_LIMIT' });
  await flush();
  await advance(1499);
  assert.equal(starts.length, 8);
  await advance(1);
  await advance(1500);
  await failure;
  assert.deepEqual(starts.slice(7), [0, 1500, 3000]);
  assert.equal(models.quotaDelay(), 58_000);
});

test('a paused quota wait cannot inspect the screen until resumed with fresh capacity', async t => {
  const task = '打开面板';
  const { connect, advance, starts } = fixture(t, count => {
    if (count === 10) return success({ changes: [{ op: 'add', kind: 'navigate', requires: [], quote: task, task }] });
    if (count < 10) return success();
    return success({
      kind: 'done', effect: 'read', value: '面板已打开', previous: 'none', evidence: '面板可见',
      retain: '', pending: '', control: '', points: [], dx: 0, dy: 0, expect: '',
    });
  });
  const models = connect();
  for (let i = 0; i < 9; i++) await models.propose({ signal });
  const emitted = [], observations = [];
  const client = openMarinaControl({
    models, signal, valid: () => true, emit: event => emitted.push(event),
    createDesktop: () => ({
      close() {}, pause() {}, resume() {}, current: () => true,
      inspect() {
        observations.push(Date.now() - origin);
        return { frame: { id: 1, width: 100, height: 100 }, controls: [{ id: 'c1', role: 'Text', name: '面板' }] };
      },
    }),
  });
  t.after(() => client.close());
  client.text(task);
  await advance(0);
  assert.ok(emitted.some(event => event.activity === 'waiting' && event.message.includes('额度')));
  await advance(60_999);
  client.pause();
  await advance(1);
  assert.deepEqual(observations, []);
  client.resume();
  await advance(0);
  assert.deepEqual(observations, [61_000]);
  assert.equal(starts.length, 11);
  assert.ok(emitted.some(event => event.type === 'output_text.done' && event.text === '面板已打开'));
});

test('BeatAPI cancels backoff immediately and never retries a long provider delay', async t => {
  const { connect, starts, advance } = fixture(t, count => new Response('', {
    status: 429, headers: { 'Retry-After': count === 1 ? '2' : '60' },
  }));
  const models = connect();
  const controller = new AbortController();
  const cancelled = models.propose({ signal: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await advance(2000);
  await assert.rejects(models.propose({ signal }), { code: 'DESKTOP_RATE_LIMIT' });
  assert.equal(connect().quotaDelay(), 60_000);
  assert.deepEqual(starts, [0, 2000]);
});

test('a competing speech call cannot queue an obsolete visual request during encoding', async t => {
  const { connect, starts } = fixture(t, () => success());
  const models = connect();
  for (let i = 0; i < 9; i++) await models.propose({ signal });
  const captured = models.decide({ signal, frame, context: {} });
  await models.propose({ signal });
  await assert.rejects(captured, { code: 'DESKTOP_QUOTA_PENDING' });
  assert.equal(starts.length, 10);
});

test('one interrupted BeatAPI task snapshot retries without accepting partial output', async t => {
  const { connect, starts, advance } = fixture(t, count => {
    if (count === 2) return success({ changes: [] });
    return Response.json({ type: 'response.failed' });
  });
  const models = connect();
  const first = models.propose({ signal });
  await advance(0);
  await advance(500);
  assert.deepEqual(await first, { changes: [] });
  const second = assert.rejects(models.propose({ signal }), { code: 'DESKTOP_MODEL_ERROR' });
  await advance(0);
  await advance(500);
  await second;
  assert.deepEqual(starts, [0, 500, 500, 1000]);
});

test('a long server cooldown refreshes the desktop and cannot retry indefinitely', async t => {
  const task = '打开面板';
  const { connect, starts, advance } = fixture(t, count => {
    if (count === 1) return success({ changes: [{ op: 'add', kind: 'navigate', requires: [], quote: task, task }] });
    return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
  });
  const events = [], observations = [];
  const client = openMarinaControl({
    models: connect(), signal, valid: () => true, emit: event => events.push(event),
    createDesktop: () => ({
      close() {}, pause() {}, resume() {},
      inspect() {
        observations.push(Date.now() - origin);
        return { frame: { id: observations.length, width: 100, height: 100 },
          controls: [{ id: 'c1', role: 'Button', name: '打开' }] };
      },
    }),
  });
  t.after(() => client.close());
  client.text(task);
  await advance(0);
  await advance(59_999);
  assert.deepEqual(observations, [0]);
  await advance(1);
  assert.deepEqual(observations, [0, 60_000]);
  assert.deepEqual(starts, [0, 0, 60_000]);
  assert.ok(events.some(event => event.mode === 'paused' && event.message.includes('限流')));
});

test('a final audit waiting more than the 45-second frame lease uses one fresh observation', async t => {
  const { advance } = fixture(t, () => assert.fail('unexpected HTTP request'));
  const task = '打开资料';
  const events = [], checks = [], frames = [];
  let due = 0, decisions = 0;
  const client = openMarinaControl({
    signal, valid: () => true, emit: event => events.push(event),
    models: {
      quotaDelay: () => Math.max(0, due - Date.now()),
      propose: () => ({ changes: [{ op: 'add', kind: 'navigate', requires: [], quote: task, task }] }),
      decide() {
        decisions++;
        due = Date.now() + 61_000;
        return { kind: 'done', effect: 'read', value: '资料已打开', previous: 'none', evidence: '资料可见',
          retain: '', pending: '', control: '', points: [], dx: 0, dy: 0, expect: '' };
      },
      auditAction({ frame }) {
        checks.push(frame.id);
        return { result: 'match', evidence: '资料可见' };
      },
    },
    createDesktop: () => ({
      close() {}, pause() {}, resume() {},
      current: id => Date.now() - frames[id] < 45_000,
      inspect() {
        const id = frames.push(Date.now()) - 1;
        return { frame: { ...frame, id, bounds: { x: 0, y: 0, width: 2, height: 2 } }, controls: [] };
      },
    }),
  });
  t.after(() => client.close());
  client.text(task);
  await advance(0);
  await advance(60_999);
  assert.equal(frames.length, 1);
  assert.deepEqual(checks, []);
  await advance(1);
  assert.equal(decisions, 1);
  assert.deepEqual(checks, [1]);
  assert.ok(events.some(event => event.type === 'output_text.done' && event.text === '资料已打开'));
});
