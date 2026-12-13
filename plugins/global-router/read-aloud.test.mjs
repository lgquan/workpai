import assert from 'node:assert/strict';
import test from 'node:test';
import { globalReplyText, observeGlobalReadAloud } from './read-aloud.mjs';

test('Marina read-aloud follows native reply attempts and binds the saved message', () => {
  const listeners = new Map();
  const ctx = { on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name); } };
  const session = { id: 'flower' };
  const agent = { id: session.id, session };
  const updates = [];
  const stop = observeGlobalReadAloud(ctx, { update(id, event) { updates.push({ sessionId: id, ...event }); } }, id => id === session.id);
  const claim = (turn, rpcId, kind = 'user') => listeners.get('agent/inbox/claimed')({ agent, message: { source: { kind, rpcId } }, turn });
  const stream = (type, attemptId, data = {}) => listeners.get('agent/assistant-stream')({ agent, frame: { type, attemptId, ...data } });
  const event = (type, data) => listeners.get('session/event')(session, { type, data });
  claim(1, 'screen-voice-committed-queued');
  claim(1, 'steered-text');
  stream('start', 'voice', { turn: 1, step: 1 });
  stream('chunk', 'voice', { chunk: { type: 'text-delta', text: '语音转写的回复。' } });
  event('turn/end', { turn: 1, reason: { kind: 'completed' } });
  claim(2, 'system', 'injected');
  stream('start', 'background', { turn: 2, step: 1 });
  assert.deepEqual(updates, []);

  claim(3, 'workpai-wechat-' + 'a'.repeat(64));
  claim(3, 'steered-desktop-text');
  stream('start', 'wechat', { turn: 3, step: 1 });
  stream('chunk', 'wechat', { chunk: { type: 'text-delta', text: '从微信发起的回复。' } });
  event('assistant/message', { turn: 3, step: 1, message: { id: 'wechat-reply', content: [{ type: 'text', text: '从微信发起的回复。' }] } });
  stream('end', 'wechat', { outcome: { kind: 'committed', eventType: 'assistant/message' } });
  event('turn/end', { turn: 3, reason: { kind: 'completed' } });
  assert.deepEqual(updates, []);

  claim(4, 'text');
  stream('start', 'retry', { turn: 4, step: 1 });
  stream('end', 'retry', { outcome: { kind: 'committed', eventType: 'assistant/attempt' } });
  stream('start', 'current', { turn: 4, step: 1 });
  stream('chunk', 'retry', { chunk: { type: 'text-delta', text: '迟到的数据。' } });
  stream('chunk', 'current', { chunk: { type: 'reasoning-delta', text: '内部思考。' } });
  stream('chunk', 'current', { chunk: { type: 'text-delta', text: '第一句。' } });
  event('assistant/message', { turn: 4, step: 1, message: { id: 'durable', content: [{ type: 'text', text: '第一句。最后半句' }] } });
  stream('end', 'current', { outcome: { kind: 'committed', eventType: 'assistant/message' } });
  event('turn/end', { turn: 4, reason: { kind: 'completed' } });
  const location = { turn: 4, step: 1 };
  assert.deepEqual(updates, [
    { type: 'start' }, { type: 'cancel' }, { type: 'start' },
    { type: 'text', id: 'current', location, partial: true, text: '第一句。' },
    { type: 'text', id: 'current', location, partial: false, text: '第一句。最后半句' },
    { type: 'bind', id: 'current', messageId: 'durable' }, { type: 'finish' },
  ].map(event => ({ sessionId: session.id, requestId: 'text', ...event })));
  stop();
  assert.equal(listeners.size, 0);
});

test('manual replay pages backward and reads only the selected saved reply', () => {
  const rows = Array.from({ length: 520 }, () => ({ type: 'turn/end' }));
  rows[4] = { type: 'assistant/message', data: { message: { id: 'reply', content: [
    { type: 'reasoning', text: '内部思考' }, { type: 'text', text: '可以重听的文字。' },
  ] } } };
  rows[500] = { type: 'assistant/message', data: { interrupted: true, message: { id: 'interrupted', content: [{ type: 'text', text: '中断。' }] } } };
  const session = { seq: rows.length, snapshotEvents(start, end) { assert.ok(end - start <= 256); return rows.slice(start, end); } };
  const signal = new AbortController().signal;
  assert.equal(globalReplyText(session, 'reply', signal), '可以重听的文字。');
  assert.equal(globalReplyText(session, 'interrupted', signal), '');
});
