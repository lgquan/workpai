import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextForRecord, measureRequestContext, sampleClaudeContext, sampleCompactedContext } from './context-usage.mjs';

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

test('a reported input needs only a window from the model or SDK', async () => {
  const request = measureRequestContext({ messages: [{ role: 'user', content: 'Hi' }] }, 28_016);
  const signal = new AbortController().signal;
  let calls = 0;
  const query = { async getContextUsage() {
    calls++;
    return { totalTokens: 30_697, rawMaxTokens: 200_000 };
  } };
  assert.deepEqual(await sampleClaudeContext(query, 1_048_576, signal, request), { ...request, contextWindow: 1_048_576 });
  assert.equal(calls, 0);
  assert.deepEqual(await sampleClaudeContext(query, undefined, signal, request), { ...request, contextWindow: 200_000 });
  assert.equal(calls, 1);
});

test('a missing SDK message category is unavailable even when other categories sum to the total', async () => {
  const query = { getContextUsage: async () => ({ totalTokens: 30_697, categories: [
    { id: 'system_prompt', kind: 'used', tokens: 3253 }, { id: 'system_tools', kind: 'used', tokens: 25377 },
    { id: 'skills', kind: 'used', tokens: 2067 },
  ] }) };
  assert.deepEqual(await sampleClaudeContext(query, 1_048_576, new AbortController().signal),
    { usedTokens: 30_697, contextWindow: 1_048_576 });
});

test('request categories share the provider input total even with large tool schemas and short messages', () => {
  const body = { system: [{ type: 'text', text: 'Instructions' }], tools: [{ name: 'Read', description: 'x'.repeat(120_000) }],
    messages: [{ role: 'user', content: 'Hi' }] };
  for (const total of [1, 27_961, 28_003, 28_016]) {
    const { usedTokens, breakdown } = measureRequestContext(body, total);
    assert.equal(usedTokens, total);
    assert.equal(breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens, total);
    assert.ok(breakdown.messageTokens > 0 && breakdown.systemTokens >= 0 && breakdown.toolsTokens >= 0);
  }
  const before = measureRequestContext(body, 28_016);
  body.messages.push({ role: 'assistant', content: 'y'.repeat(4000) });
  assert.ok(measureRequestContext(body, 28_016).breakdown.messageTokens > before.breakdown.messageTokens);
  for (const invalid of [undefined, 0, -1, NaN]) assert.equal(measureRequestContext(body, invalid), undefined);
});

test('inline media bytes are not counted as dialogue text in either protocol', () => {
  for (const block of [data => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } }),
    data => ({ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data } }] })]) {
    const measure = data => measureRequestContext({ system: 'instructions', messages: [{ role: 'user', content: [block(data)] }] }, 5000);
    assert.deepEqual(measure('abc'), measure('abc'.repeat(30_000)));
  }
});

test('legacy zero breakdowns recover only the corresponding input without inventing categories', () => {
  const contextUsage = { sessionId: 'session', sampledAt: '2026-12-14T17:45:00.498Z', usedTokens: 30_697, contextWindow: 1_048_576,
    breakdown: { systemTokens: 3253, toolsTokens: 25377, messageTokens: 0 } };
  const record = { contextUsage, sessionId: 'session', turnMetrics: [{ outcome: 'completed', assistantId: 'assistant:last:session',
    requests: [{ assistantId: 'last', finishedAt: '2026-12-14T17:45:00.477Z', usage: { inputTokens: 28_016, complete: true } }] }] };
  const original = structuredClone(record);
  assert.equal(contextForRecord(record).usedTokens, 28_016);
  assert.equal(contextForRecord(record).breakdown, undefined);
  assert.deepEqual(record, original);
  assert.equal(contextForRecord({ ...record, chatInputs: [{ manualCompact: true }] }).usedTokens, 30_697);
  assert.equal(contextForRecord({ ...record, sessionId: 'other' }).usedTokens, 30_697);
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

test('request estimates tolerate unknown provider fields and retain the total on unreadable input', () => {
  const data = { tools: [{ type: 'function', function: { name: 'read' } }], messages: [
    { role: 'developer', content: 'Instructions' },
    { role: 'assistant', content: null, reasoning_content: 'Reason', tool_calls: [{ id: 'tool' }] },
    { role: 'tool', tool_call_id: 'tool', content: [{ type: 'extension', value: 123 }] },
  ] };
  const { breakdown } = measureRequestContext(data, 10_000);
  assert.ok(breakdown.systemTokens > 0 && breakdown.toolsTokens > 0 && breakdown.messageTokens > 0);
  assert.equal(breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens, 10_000);
  for (const invalid of [undefined, null, {}, { messages: [null] }, { messages: [{ content: [1n] }] }]) {
    assert.deepEqual(measureRequestContext(invalid, 123), { usedTokens: 123 });
  }
});

test('cancelled compaction never recovers a stale context sample from metadata', async () => {
  const signal = AbortSignal.abort();
  const query = { getContextUsage: assert.fail };
  assert.equal(await sampleClaudeContext(query, 200_000, signal, { usedTokens: 500 }), undefined);
  assert.equal(await sampleCompactedContext(query, 200_000, signal, { post_tokens: 123 }), null);
});

test('Responses context distributes real provider inputs across instructions, functions and dialogue', () => {
  const request = {
    instructions: '固定系统说明',
    tools: [{ type: 'function', name: 'read', description: '读取文件', parameters: { type: 'object' }, strict: false }],
    input: [
      { role: 'user', content: [{ type: 'input_text', text: '阅读' }] },
      { type: 'function_call', name: 'read', call_id: 'a', arguments: '{}' },
      { type: 'function_call_output', call_id: 'a', output: '文件正文' },
      { role: 'system', content: '提醒' },
      { role: 'assistant', content: '读完了' },
    ],
  };
  const measure = (options = {}) => measureRequestContext({ ...request, ...options }, 1_200).breakdown;
  const { messageTokens, toolsTokens, systemTokens } = measure();
  assert.ok(messageTokens > 0 && toolsTokens > 0 && systemTokens > 0);
  assert.equal(messageTokens + toolsTokens + systemTokens, 1_200);
  assert.ok(measure({ instructions: '规则'.repeat(1_000) }).systemTokens > systemTokens);
  assert.ok(measure({ input: [...request.input, { role: 'developer', content: '规则'.repeat(1_000) }] }).systemTokens > systemTokens);
  assert.ok(measure({ input: [...request.input, { type: 'function_call_output', call_id: 'b', output: '正文'.repeat(1_000) }] }).messageTokens > messageTokens);
  assert.equal(measure({ tools: [] }).toolsTokens, 0);
  assert.deepEqual(measureRequestContext({ input: '你好' }, 1), { usedTokens: 1,
    breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 1 } });
  for (const invalid of [{ input: [null] }, { input: [{}] }, { input: [{ type: 'remote_extension' }] },
    { input: [], instructions: '仅系统说明' }, { input: [123] }]) {
    assert.deepEqual(measureRequestContext(invalid, 1_200), { usedTokens: 1_200 });
  }
});

test('Responses image bytes and opaque reasoning do not bias user or tool-result context weights', () => {
  const measure = (image, screenshot, opaque) => measureRequestContext({
    instructions: '系统说明',
    input: [
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + image }] },
      { type: 'reasoning', id: 'rs', encrypted_content: opaque, summary: [] },
      { type: 'function_call', call_id: 'a', name: 'capture', arguments: '{}' },
      { type: 'function_call_output', call_id: 'a', output: [
        { type: 'input_text', text: '截图' }, { type: 'input_image', image_url: 'data:image/png;base64,' + screenshot },
      ] },
    ],
  }, 20_000);
  const reference = measure('abc', 'abc', undefined);
  const large = 'abc'.repeat(40_000);
  assert.ok(reference.breakdown.systemTokens > 0);
  assert.deepEqual(measure(large, 'abc', undefined), reference);
  assert.deepEqual(measure('abc', large, undefined), reference);
  assert.deepEqual(measure('abc', 'abc', large), reference);
});
