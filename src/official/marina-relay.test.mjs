import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { sendMarinaRelay } from './marina-relay.mjs';

function fixture() {
  const events = new EventEmitter();
  const session = { events: [], snapshotEvents() { return this.events; } };
  const inbox = { nextTurn: [], nextStep: [], sent: [] };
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
