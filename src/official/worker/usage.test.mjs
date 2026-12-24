import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeWorkerUsage, sdkTurnUsage, workerMessageId } from './usage.mjs';

test('message IDs accept only bounded identifiers without trimming or converting them', () => {
  for (const id of ['a', 'msg_A-0.part:2', '1'.repeat(160)]) assert.equal(workerMessageId(id), id);
  for (const id of ['', '1'.repeat(161), ' a', 'a\n', 'x/y', '🐾', 1, null, undefined]) {
    assert.equal(workerMessageId(id), undefined);
  }
});

test('SDK input includes both caches once and reasoning remains a separate breakdown', () => {
  const usage = Object.freeze({
    input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 2,
    output_tokens_details: Object.freeze({ thinking_tokens: 3 }),
  });
  assert.deepEqual(sdkTurnUsage(usage, true), {
    inputTokens: 17, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 3, complete: true,
  });
  assert.equal(sdkTurnUsage(usage, false).complete, false);
});

test('SDK zero counts are complete, missing counters stay undefined even when caches are known', () => {
  const empty = {
    inputTokens: undefined, outputTokens: undefined, cacheReadTokens: undefined,
    cacheWriteTokens: undefined, reasoningTokens: undefined, complete: false,
  };
  for (const usage of [null, undefined, {}]) assert.deepEqual(sdkTurnUsage(usage, true), empty);
  assert.deepEqual(sdkTurnUsage({ cache_read_input_tokens: 2, output_tokens: 0 }, true),
    { ...empty, cacheReadTokens: 2, outputTokens: 0 });
  assert.deepEqual(sdkTurnUsage({ input_tokens: 0 }, true), { ...empty, inputTokens: 0 });
  assert.deepEqual(sdkTurnUsage({ input_tokens: 0, output_tokens: 0 }, true),
    { ...empty, inputTokens: 0, outputTokens: 0, complete: true });
});

test('unsafe and non-numeric counts are discarded without dropping valid siblings', () => {
  for (const bad of [-1, 0.5, '2', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, false, null]) {
    const usage = sdkTurnUsage({ input_tokens: bad, output_tokens: 0, cache_creation_input_tokens: bad,
      output_tokens_details: { thinking_tokens: bad } }, true);
    assert.deepEqual(mergeWorkerUsage({ inputTokens: bad, requests: 1 }, usage),
      { outputTokens: 0, requests: 1, complete: false });
  }
  assert.equal(sdkTurnUsage({ input_tokens: Number.MAX_SAFE_INTEGER }, false).inputTokens, Number.MAX_SAFE_INTEGER);
});

test('merging turns preserves sparse counters and an incomplete turn stays incomplete', () => {
  const first = Object.freeze({ inputTokens: 3, outputTokens: 0, requests: 1, cacheReadTokens: 2, complete: true });
  const second = Object.freeze({ inputTokens: 4, requests: 1, cacheWriteTokens: 0, reasoningTokens: 1 });
  assert.deepEqual(mergeWorkerUsage(undefined, first), first);
  assert.deepEqual(mergeWorkerUsage({}, first), first);
  assert.deepEqual(mergeWorkerUsage(undefined, {}), { complete: false });
  const partial = Object.freeze(mergeWorkerUsage(first, second));
  assert.deepEqual(partial, { inputTokens: 7, outputTokens: 0, cacheReadTokens: 2, cacheWriteTokens: 0,
    reasoningTokens: 1, requests: 2, complete: false });
  assert.deepEqual(mergeWorkerUsage(partial, first),
    { ...partial, inputTokens: 10, cacheReadTokens: 4, requests: 3 });
});
