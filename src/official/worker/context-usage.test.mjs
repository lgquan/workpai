import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sampleClaudeContext, sampleCompactedContext } from './context-usage.mjs';

test('Claude context uses a summary sample and the resolved model capacity when available', async () => {
  const signal = new AbortController().signal;
  const query = {
    async getContextUsage(options) {
      assert.deepEqual(options, { detail: 'summary' });
      return { totalTokens: 10_000, maxTokens: 90_000, rawMaxTokens: 100_000, percentage: 10 };
    },
  };
  assert.deepEqual(await sampleClaudeContext(query, 200_000, signal), { usedTokens: 10_000, contextWindow: 200_000 });
  assert.deepEqual(await sampleClaudeContext(query, undefined, signal), { usedTokens: 10_000, contextWindow: 100_000 });
  assert.equal(await sampleClaudeContext({ getContextUsage: async () => ({ totalTokens: NaN }) }, 200_000, signal), undefined);
  assert.equal(await sampleClaudeContext({}, 200_000, signal), undefined);
});

test('an SDK control failure or interrupted turn leaves context telemetry unavailable', async () => {
  const controller = new AbortController();
  assert.equal(await sampleClaudeContext({
    async getContextUsage() { throw new Error('Context usage unavailable'); },
  }, 200_000, controller.signal), undefined);
  const sample = sampleClaudeContext({ getContextUsage: () => new Promise(() => {}) }, 200_000, controller.signal);
  controller.abort();
  assert.equal(await sample, undefined);
});

test('Claude context details count only categories occupying the context window', async () => {
  const signal = new AbortController().signal;
  const sample = await sampleClaudeContext({
    async getContextUsage() {
      return { totalTokens: 2_000, rawMaxTokens: 100_000, categories: [
        { id: 'system_prompt', kind: 'used', tokens: 400 },
        { id: 'system_tools', kind: 'used', tokens: 300 },
        { id: 'mcp_tools', kind: 'used', tokens: 100 },
        { id: 'messages', kind: 'used', tokens: 900 },
        { id: 'mcp_tools_deferred', kind: 'deferred', tokens: 500 },
        { id: 'compact_buffer', kind: 'buffer', tokens: 700 },
      ] };
    },
  }, undefined, signal);
  assert.deepEqual(sample, { usedTokens: 2_000, contextWindow: 100_000,
    breakdown: { systemTokens: 400, toolsTokens: 400, messageTokens: 900 } });
});

test('confirmed compaction uses a live sample or the boundary count and a known window', async () => {
  const signal = new AbortController().signal;
  const metadata = { pre_tokens: 4_515, post_tokens: 2_294 };
  const live = { getContextUsage: async () => ({ totalTokens: 2_482, rawMaxTokens: 100_000 }) };
  assert.deepEqual(await sampleCompactedContext(live, undefined, signal, metadata, 200_000),
    { usedTokens: 2_482, contextWindow: 100_000 });
  const unavailable = { getContextUsage: async () => { throw new Error('SDK control unavailable'); } };
  assert.deepEqual(await sampleCompactedContext(unavailable, 1_048_576, signal, metadata),
    { usedTokens: 2_294, contextWindow: 1_048_576 });
  assert.deepEqual(await sampleCompactedContext(unavailable, undefined, signal, metadata, 200_000),
    { usedTokens: 2_294, contextWindow: 200_000 });
  assert.equal(await sampleCompactedContext(unavailable, 1_048_576, signal, { pre_tokens: 4_515 }), null);
  assert.equal(await sampleCompactedContext(unavailable, undefined, signal, metadata), null);
});
