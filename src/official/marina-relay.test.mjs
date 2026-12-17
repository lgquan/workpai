import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { relayWorkerReport, sendMarinaRelay } from './marina-relay.mjs';

function fixture() {
  const events = new EventEmitter();
  const session = { events: [], snapshotEvents() { return this.events; } };
  const inbox = { nextTurn: [], nextStep: [], sent: [],
    remove(id) {
      this.nextTurn = this.nextTurn.filter(message => message.id !== id);
      this.nextStep = this.nextStep.filter(message => message.id !== id);
    } };
  const agent = { session, inbox, followup(message) { inbox.sent.push(message); inbox.nextTurn.push(message); } };
  const ctx = { on(name, listener) { events.on(name, listener); return () => events.off(name, listener); } };
  return { events, session, inbox, agent, ctx };
}

function userEvent(message) {
  return { type: 'user/message', data: { id: message.id, message: { content: message.content } } };
}

function turnResult(session, id, turn, reply) {
  session.events.push({ type: 'turn/start', data: { turn } }, userEvent({ id, content: [{ type: 'text', text: 'relay' }] }),
    { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: '工具过程' }] } } },
    { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: reply }] } } },
    { type: 'turn/end', data: { turn } });
}

test('relay waits for Marina reply and reuses the same stable message id', async () => {
  const state = fixture();
  const result = sendMarinaRelay(state.ctx, state.agent, { id: 'relay-1', senderSessionId: 'worker-1', text: 'report', waitForReply: true });
  const message = state.inbox.sent[0];
  state.inbox.nextTurn = [];
  const turn = 'turn-1';
  state.events.emit('agent/inbox/claimed', { agent: state.agent, message, turn });
  turnResult(state.session, message.id, turn, 'Marina 摘要');
  state.events.emit('session/event', state.session, { type: 'turn/end', data: { turn } });
  assert.equal(await result, 'Marina 摘要');
  assert.equal(state.inbox.sent.length, 1);
  assert.equal(await sendMarinaRelay(state.ctx, state.agent, { id: 'relay-1', senderSessionId: 'worker-1', text: 'report', waitForReply: true }), 'Marina 摘要');
  assert.equal(state.inbox.sent.length, 1);
});

test('a queued relay is not enqueued a second time while waiting for Marina', async () => {
  const state = fixture();
  const message = { id: 'relay-2', role: 'user', content: [{ type: 'text', text: 'report' }] };
  state.inbox.nextTurn.push(message);
  const result = sendMarinaRelay(state.ctx, state.agent, { id: message.id, senderSessionId: 'worker-1', text: 'report', waitForReply: true });
  assert.equal(state.inbox.sent.length, 0);
  state.inbox.nextTurn = [];
  const turn = 'turn-2';
  state.events.emit('agent/inbox/claimed', { agent: state.agent, message, turn });
  turnResult(state.session, message.id, turn, '整理后的回复');
  state.events.emit('session/event', state.session, { type: 'turn/end', data: { turn } });
  assert.equal(await result, '整理后的回复');
});

test('discarding a queued relay releases the waiting sender', async () => {
  const state = fixture();
  const message = { id: 'relay-3', role: 'user', content: [{ type: 'text', text: 'report' }] };
  state.inbox.nextStep.push(message);
  const result = sendMarinaRelay(state.ctx, state.agent, { id: message.id, senderSessionId: 'worker-1', text: 'report', waitForReply: true });
  state.events.emit('agent/inbox/discarded', { message });
  assert.equal(await result, '');
});

const report = { id: 'report', senderSessionId: 'worker-1', text: 'report', waitForReply: true };

test('a desktop steer or second report in the same turn cannot become a WeChat summary, even on retry', async () => {
  for (const kind of ['user', 'agent-message', 'runtime-context']) {
    const { ctx, agent, session, inbox, events } = fixture();
    const pending = sendMarinaRelay(ctx, agent, report);
    events.emit('agent/inbox/claimed', { agent, message: inbox.nextTurn.shift(), turn: 1 });
    turnResult(session, report.id, 1, '本轮最后一条回复');
    session.events.splice(-2, 0, { type: 'user/message', data: { id: 'other', source: { kind } } });
    events.emit('session/event', session, session.events.at(-1));
    const expected = kind === 'runtime-context' ? '本轮最后一条回复' : '';
    assert.equal(await pending, expected);
    assert.equal(await sendMarinaRelay(ctx, agent, report), expected);
    assert.equal(inbox.sent.length, 1);
  }
});

test('a lost end event is recovered from the original turn and all listeners are released', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { ctx, agent, session, inbox, events } = fixture();
  const pending = sendMarinaRelay(ctx, agent, report);
  inbox.nextTurn = [];
  turnResult(session, report.id, 4, '原任务的回复');
  turnResult(session, 'other', 5, '其他回复');
  t.mock.timers.tick(30_000);
  assert.equal(await pending, '原任务的回复');
  assert.deepEqual(events.eventNames(), []);
  assert.equal(inbox.sent.length, 1);
});

test('a stalled relay stops waiting, late history is recovered on retry without requeueing', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { ctx, agent, session, inbox, events } = fixture();
  const pending = sendMarinaRelay(ctx, agent, report);
  events.emit('agent/inbox/claimed', { agent, message: inbox.nextTurn.shift(), turn: 1 });
  t.mock.timers.tick(299_999);
  assert.equal(events.listenerCount('session/event'), 1);
  t.mock.timers.tick(1);
  assert.equal(await pending, '');
  assert.deepEqual(events.eventNames(), []);
  turnResult(session, report.id, 1, '迟到的回复');
  events.emit('session/event', session, session.events.at(-1));
  assert.equal(await sendMarinaRelay(ctx, agent, report), '迟到的回复');
  assert.equal(inbox.sent.length, 1);
});

test('expiration removes only the unclaimed relay, including an already queued desktop report', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const waitForReply of [true, false]) {
    const { ctx, agent, inbox, events } = fixture();
    inbox.nextTurn.push({ id: 'user' });
    if (!waitForReply) inbox.nextStep.push({ id: report.id });
    const pending = sendMarinaRelay(ctx, agent, { ...report, waitForReply });
    assert.equal(inbox.sent.length, waitForReply ? 1 : 0);
    t.mock.timers.tick(300_000);
    assert.equal(await pending, waitForReply ? '' : undefined);
    assert.deepEqual(inbox.nextTurn, [{ id: 'user' }]);
    assert.deepEqual(inbox.nextStep, []);
    assert.deepEqual(events.eventNames(), []);
  }
});

test('desktop waits only for claim and drops superseded queued questions', async () => {
  for (const claimed of [false, true]) {
    const { ctx, agent, inbox, events } = fixture();
    const controller = new AbortController();
    const pending = sendMarinaRelay(ctx, agent, { ...report, signal: controller.signal, waitForReply: false });
    assert.equal(events.listenerCount('agent/inbox/claimed'), 1);
    if (claimed) events.emit('agent/inbox/claimed', { agent, message: inbox.nextTurn.shift(), turn: 1 });
    else controller.abort('invalidated');
    assert.equal(await pending, claimed ? '' : undefined);
    assert.deepEqual(inbox.nextTurn, []);
    assert.deepEqual(events.eventNames(), []);
  }
});

test('progress on the claimed turn extends the idle budget up to the total wait limit', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { ctx, agent, session, inbox, events } = fixture();
  const pending = sendMarinaRelay(ctx, agent, report);
  events.emit('agent/inbox/claimed', { agent, message: inbox.nextTurn.shift(), turn: 2 });
  for (let index = 0; index < 3; index++) {
    t.mock.timers.tick(240_000);
    assert.equal(events.listenerCount('session/event'), 1);
    events.emit('session/event', session, { type: 'step/start', data: { turn: 2 } });
  }
  t.mock.timers.tick(180_000);
  assert.equal(await pending, '');
  assert.deepEqual(events.eventNames(), []);
});

test('failed, interrupted and empty summaries never expose an earlier tool step', async () => {
  for (const reason of ['error', 'cancelled', 'completed', 'interrupted']) {
    const { ctx, agent, session } = fixture();
    turnResult(session, report.id, 1, reason === 'completed' ? '  ' : '部分回复');
    session.events.at(-1).data.reason = { kind: reason === 'interrupted' ? 'completed' : reason };
    if (reason === 'interrupted') session.events.at(-2).data.interrupted = true;
    assert.equal(await sendMarinaRelay(ctx, agent, report), '');
  }
});

test('cancellation removes superseded inbox items while shutdown preserves pending recovery', async () => {
  for (const reason of ['invalidated', 'closing']) {
    const { ctx, agent, inbox, events } = fixture();
    const controller = new AbortController();
    const pending = sendMarinaRelay(ctx, agent, { ...report, signal: controller.signal });
    controller.abort(reason);
    assert.equal(await pending, '');
    assert.equal(inbox.nextTurn.length, reason === 'closing' ? 1 : 0);
    assert.deepEqual(events.eventNames(), []);
  }
});

test('shutdown releases a stalled agent lookup without delivering after resolution', async () => {
  const { ctx, agent, inbox } = fixture();
  const controller = new AbortController();
  const lookup = Promise.withResolvers();
  ctx.sessionController = { resolveAgent: () => lookup.promise };
  const pending = relayWorkerReport(ctx, 'origin', () => true, { ...report, signal: controller.signal });
  controller.abort('closing');
  assert.equal(await pending, undefined);
  lookup.resolve({ agent });
  await lookup.promise;
  assert.equal(inbox.sent.length, 0);
});
