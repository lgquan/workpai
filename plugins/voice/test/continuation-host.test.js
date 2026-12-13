import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelContinuationRequest } from '../lib/continuation-host.js';

const target = { sessionId: 'session', voiceId: 'call', requestId: 'voice-request' };
const turn = { ...target, expectedTurn: 3 };

test('a queued continuation removes only the exact host message ID', () => {
  const nextTurn = [
    { id: 'other-message', source: { rpcId: 'other-request' } },
    { id: 'voice-message', source: { rpcId: target.requestId } },
  ];
  const agent = {
    id: target.sessionId,
    inbox: {
      nextTurn,
      remove(messageId) {
        assert.equal(messageId, 'voice-message');
        nextTurn.splice(1, 1);
        return true;
      },
    },
    cancel() { assert.fail('removing a queued prompt must not cancel the active turn'); },
  };

  assert.equal(cancelContinuationRequest({ get: () => agent }, target, () => undefined), 'removed');
  assert.deepEqual(nextTurn.map(message => message.id), ['other-message']);
});

test('active continuation cancellation is scoped to the tracked voice request and open host turn', () => {
  const session = { id: target.sessionId };
  const calls = [];
  const agent = {
    id: target.sessionId, status: 'running', session,
    cancel: (...args) => calls.push(args),
  };
  const active = { turn: 3, voiceId: target.voiceId, requestId: target.requestId };
  const agents = {
    get: () => agent,
    turnBoundaryOf(actualSession) {
      assert.equal(actualSession, session);
      return { openTurnStartSeq: 0, lastTurn: 3 };
    },
  };

  assert.equal(cancelContinuationRequest(agents, turn, () => ({ ...active, requestId: 'other' })), 'unavailable');
  assert.equal(cancelContinuationRequest(agents, turn, () => ({ ...active, voiceId: 'other' })), 'unavailable');
  assert.equal(cancelContinuationRequest(agents, { ...turn, expectedTurn: 2 }, () => active), 'unavailable');
  assert.equal(cancelContinuationRequest(agents, target, () => active), 'unavailable');
  assert.equal(cancelContinuationRequest({
    ...agents, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 3 }),
  }, turn, () => active), 'unavailable');
  assert.deepEqual(calls, []);

  assert.equal(cancelContinuationRequest(agents, turn, () => active), 'cancelled');
  assert.deepEqual(calls, [[{ kind: 'user' }, { keepInbox: true }]]);
});

test('a queued removal that loses its target does not fall back to cancelling the turn', () => {
  const agent = {
    id: target.sessionId, session: { id: target.sessionId }, status: 'running',
    inbox: { nextTurn: [{ id: 'voice-message', source: { rpcId: target.requestId } }], remove: () => false },
    cancel() { assert.fail('a failed queue removal must not cancel the active turn'); },
  };
  const agents = { get: () => agent, turnBoundaryOf: () => ({ openTurnStartSeq: 0, lastTurn: 3 }) };
  assert.equal(cancelContinuationRequest(agents, turn, () => ({ ...target, turn: 3 })), 'unavailable');
});
