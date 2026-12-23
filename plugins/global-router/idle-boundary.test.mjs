import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idleBoundaryEligible, segmentBoundary } from './history.mjs';

const day = 86_400_000;
const ended = Date.UTC(2026, 11, 16, 5, 9, 47);
const config = { provider: 'local', model: 'demo', reasoningEffort: 'high' };
const text = value => ({ type: 'text', text: value });

function turn(inputTokens, number = 1) {
  return [
    { type: 'turn/start', data: { turn: number } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [text('question ' + number)] } },
    { type: 'request/header', data: { header: { config } } },
    { type: 'assistant/message', data: { turn: number, message: { content: [text('answer ' + number)] },
      usage: { inputTokens, outputTokens: 100 } } },
    { type: 'turn/end', time: ended, data: { turn: number, reason: { kind: 'completed' } } },
  ];
}

test('Marina idle cuts require an explicit check time and the last completed request input', () => {
  const large = turn(32_001);
  const medium = turn(16_001);
  assert.equal(segmentBoundary(large), undefined);
  assert.equal(segmentBoundary(large, ended + day - 1), undefined);
  assert.deepEqual(segmentBoundary(large, ended + day).model, config);
  assert.equal(segmentBoundary(turn(32_000), ended + day), undefined);
  assert.equal(segmentBoundary(medium, ended + 3 * day - 1), undefined);
  assert.ok(segmentBoundary(medium, ended + 3 * day));
  assert.equal(segmentBoundary(turn(16_000), ended + 30 * day), undefined);
  assert.equal(segmentBoundary([...large, ...turn(300, 2)], ended + 3 * day), undefined);
  for (const time of [0, undefined, NaN, ended + 2 * day]) {
    large.at(-1).time = time;
    assert.equal(segmentBoundary(large, ended + day), undefined);
  }
});

test('cache reads and writes count once, including legacy usage recorded in the stream', () => {
  const events = turn(278);
  const data = events.at(-2).data;
  data.usage = { inputTokens: 278, cacheReadTokens: 46_080, outputTokens: 61, totalTokens: 46_419 };
  events.push({ type: 'session/end-seed', time: ended + day });
  assert.equal(idleBoundaryEligible(events.slice(-3), ended + day), true);
  data.stream = [{ chunk: { type: 'usage', usage: data.usage } }];
  data.usage = { inputTokens: 100, cacheReadTokens: 15_800, cacheWriteTokens: 101, outputTokens: 16_000, totalTokens: 32_001 };
  assert.equal(segmentBoundary(events, ended + day), undefined);
  assert.ok(segmentBoundary(events, ended + 3 * day));
  delete data.usage;
  assert.ok(segmentBoundary(events, ended + day));
  data.stream.push({ chunk: { type: 'usage', usage: { inputTokens: 500 } } });
  assert.equal(segmentBoundary(events, ended + day), undefined);
  delete data.stream;
  assert.equal(segmentBoundary(events, ended + 10 * day), undefined);
});

test('idle cuts wait for a settled turn and a fresh request after compaction', () => {
  const events = turn(90_000);
  const now = ended + day;
  assert.equal(segmentBoundary(events.slice(0, -1), now), undefined);
  for (const event of [
    { type: 'turn/start' },
    { type: 'agent/inbox/spliced', data: { inserted: [{}] } },
    { type: 'compaction/start' },
    { type: 'compaction/prune' },
  ]) assert.equal(segmentBoundary([...events, event], now), undefined);
  events.at(-1).data.reason.kind = 'interrupted';
  assert.equal(segmentBoundary(events, now), undefined);
  events.at(-1).data.reason.kind = 'completed';
  events.push({ type: 'compaction/start' }, { type: 'compaction/summary', data: { summary: [text('summary')] } },
    { type: 'compaction/end' });
  assert.equal(segmentBoundary(events, now), undefined);
  const next = segmentBoundary([...events, ...turn(32_001, 2)], now);
  assert.equal(JSON.parse(next.context).summary, 'summary');
});

test('idle continuation caps JSON size and carries only visible text and a bounded summary', () => {
  const events = Array.from({ length: 10 }, (_, index) => turn(32_001, index + 1)).flat();
  const now = ended + day;
  const recent = JSON.parse(segmentBoundary(events, now).context);
  assert.equal(recent.messages.length, 16);
  assert.equal(recent.messages[0].text, 'question 3');
  const long = '⛵🌊中文"\\'.repeat(3000);
  events.unshift({ type: 'compaction/summary', data: { summary: [text(long + '摘要')] } });
  events.at(-2).data.message.content = [
    { type: 'reasoning', text: 'private' }, { type: 'tool-call', arguments: 'private' }, text(long + '答复'),
  ];
  events.splice(-2, 0, { type: 'tool/result', data: { content: [text('private')] } },
    { type: 'user/message', data: { source: { kind: 'agent-message' }, content: [text('private')] } });
  const { context } = segmentBoundary(events, now);
  assert.ok(Buffer.byteLength(context) <= 10 * 1024 + 32);
  assert.doesNotMatch(context, /private/);
  const { summary, messages } = JSON.parse(context);
  assert.ok(summary.endsWith('摘要') && summary.isWellFormed());
  assert.ok(messages.at(-1).text.endsWith('答复') && messages.at(-1).text.isWellFormed());
  assert.equal(messages.at(-2).text, 'question 10');
});
