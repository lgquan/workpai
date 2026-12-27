import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { sdkMainEvent, sdkToolInputDelta } from '../generated/worker/claude-messages.js';
import { parseWorkerHandoff } from './handoff.mjs';
import { createChatInput } from './chat-input.mjs';
import { ClaudeWorkerError } from './errors.mjs';
import { isClaudeNoResponseMarker } from './transcript.mjs';
import { ClaudeContextWindowError, ClaudeSessionUnavailableError, createSdkChatTranscript, sdkExecutionError, sdkExecutionEvent, sdkInputs, sdkSessionFailure } from './claude.mjs';

test('worker handoffs accept bounded evidence and reject host metadata or invalid references', () => {
  const handoff = { conclusion: 'Read the source', artifacts: [
    { label: 'Local', ref: 'docs/setup.md' }, { label: 'Online', ref: 'https://example.com/setup' },
  ] };
  assert.deepEqual(parseWorkerHandoff(handoff), handoff);
  for (const ref of ['../secret.txt', 'C:\\secret.txt', '/secret.txt', 'file:///secret.txt', 'https://user:pass@example.com/']) {
    assert.equal(parseWorkerHandoff({ ...handoff, artifacts: [{ label: 'Invalid', ref }] }), undefined);
  }
  for (const extra of [{ taskId: 'other' }, { status: 'completed' }, { conclusion: 'X'.repeat(601) },
    { verification: [{ check: 'Tests', outcome: 'unknown' }] }]) {
    assert.equal(parseWorkerHandoff({ ...handoff, ...extra }), undefined);
  }
});

test('a planner can hand off a draft with distinct, checkable acceptance conditions', () => {
  const projectPlan = { summary: '调整任务页搜索。\n保留现有状态筛选。', criteria: ['输入关键词能匹配失败任务。', '可继续按状态筛选。'] };
  assert.deepEqual(parseWorkerHandoff({ projectPlan }), { projectPlan });
  for (const criteria of [[], ['重复', '重复'], ['同一条\n拆成两行']]) {
    assert.equal(parseWorkerHandoff({ projectPlan: { ...projectPlan, criteria } }), undefined);
  }
  assert.equal(parseWorkerHandoff({ projectPlan, draftId: 'other-project' }), undefined);
});

test('Claude records the SDK turn limit even when the error subtype is generic', () => {
  for (const result of [{ subtype: 'error_max_turns' }, { terminal_reason: 'max_turns' },
    { subtype: 'error_during_execution', errors: ['max_turns_reached'] }]) {
    assert.match(sdkExecutionError(undefined, result).message, /执行轮次上限/u);
  }
  assert.match(sdkExecutionError('rate_limit', {}).message, /当前繁忙/u);
  assert.equal(sdkExecutionError('max_output_tokens', {}).diagnosticCode, 'SDK_MAX_OUTPUT_TOKENS');
  assert.match(sdkExecutionError(undefined, { stop_reason: 'max_tokens' }).message, /输出长度上限/u);
});

test('SDK failures keep Worker error identity and map only bounded diagnostics', () => {
  for (const [reason, status] of [
    ['invalid_request', 400], ['authentication_failed', 401], ['billing_error', 402], ['rate_limit', 429],
  ]) {
    const failure = sdkExecutionError(reason, { subtype: 'error_during_execution' });
    assert.ok(failure instanceof ClaudeWorkerError);
    assert.equal(failure.status, status);
    assert.equal(failure.diagnosticCode, 'SDK_' + reason.toUpperCase());
  }
  const failure = sdkExecutionError('secret reason', { subtype: 'secret subtype', errors: ['private details', 'x'.repeat(65)] });
  assert.equal(failure.diagnosticCode, 'SDK_EXECUTION_FAILED');
  assert.equal(failure.sdkSubtype, undefined);
  assert.equal(failure.sdkErrorCode, undefined);
  assert.doesNotMatch(failure.message, /secret|private/u);
});

test('only an explicit context rejection of the first unchanged prompt can restart a resumed SDK session', () => {
  const result = { subtype: 'success', is_error: true, terminal_reason: 'prompt_too_long', user_message_uuids: ['initial'] };
  const context = { result, sessionId: 'original', promptId: 'initial', submitted: new Set(['initial']), progressed: false, initialized: true };
  const recovered = sdkSessionFailure(context);
  assert.ok(recovered instanceof ClaudeContextWindowError);
  assert.equal(recovered.code, 'CLAUDE_CONTEXT_WINDOW_EXCEEDED');
  assert.equal(recovered.canRetryFreshSession, true);
  for (const change of [
    { sessionId: undefined }, { progressed: true }, { submitted: new Set(['initial', 'second']) },
    { result: { ...result, user_message_uuids: ['unrelated'] } },
    { result: { ...result, user_message_uuids: [] } },
  ]) assert.equal(sdkSessionFailure({ ...context, ...change }).canRetryFreshSession, false);
  assert.equal(sdkSessionFailure({ ...context, result: { ...result, is_error: false } }), undefined);
  assert.equal(sdkSessionFailure({ ...context, result: { ...result, terminal_reason: 'api_error' } }), undefined);
});

test('only the exact missing native history for the resumed ID permits startup recovery', () => {
  const missing = 'No conversation found with session ID: original';
  const context = { result: { subtype: 'error_during_execution', errors: [missing] }, sessionId: 'original',
    promptId: 'initial', submitted: new Set(['initial']), progressed: false, initialized: false };
  const recovered = sdkSessionFailure(context);
  assert.ok(recovered instanceof ClaudeSessionUnavailableError);
  assert.equal(recovered.code, 'CLAUDE_SESSION_UNAVAILABLE');
  assert.equal(recovered.canRetryFreshSession, true);
  assert.equal(sdkSessionFailure({ ...context, initialized: true }).canRetryFreshSession, false);
  assert.equal(sdkSessionFailure({ ...context, result: undefined, error: { message: `Claude Code returned an error result: ${missing}` } }).canRetryFreshSession, true);
  assert.equal(sdkSessionFailure({ ...context, sessionId: 'different' }), undefined);
  assert.equal(sdkSessionFailure({ ...context, result: undefined, error: { message: `Unrelated: ${missing}` } }), undefined);
});

test('Claude execution status distinguishes a new model request, a retry, and its response', () => {
  const now = Date.parse('2026-12-01T05:14:53.000Z');
  const requesting = { type: 'system', subtype: 'status', status: 'requesting' };
  const retry = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 1, retry_delay_ms: 2500,
    error_status: 500, error: 'private provider data', no_response: { waited_ms: 300_000, retry_wait_ms: 180_000 } };
  const assistant = { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'thinking', thinking: 'private text' }] } };
  assert.deepEqual(sdkExecutionEvent(requesting, null), { type: 'execution', stage: 'waiting-model' });
  assert.equal(sdkExecutionEvent(requesting, 'waiting-model'), undefined);
  assert.deepEqual(sdkExecutionEvent(retry, 'waiting-model', now), {
    type: 'execution', stage: 'retrying-model', retryReason: 'headers-timeout', attempt: 1, maxAttempts: 1, retryAt: '2026-12-01T05:14:55.500Z',
  });
  assert.deepEqual(sdkExecutionEvent(requesting, 'retrying-model'), { type: 'execution', stage: 'waiting-model' });
  assert.deepEqual(sdkExecutionEvent(assistant, 'waiting-model'), { type: 'execution', stage: null });
  assert.equal(sdkExecutionEvent(assistant, null), undefined);
  assert.equal(sdkExecutionEvent({ ...assistant, error: 'overloaded' }, 'retrying-model'), undefined);
  assert.equal(sdkExecutionEvent({ ...assistant, parent_tool_use_id: 'child' }, 'retrying-model'), undefined);
  assert.deepEqual(sdkExecutionEvent({ ...retry, retry_delay_ms: Number.MAX_SAFE_INTEGER, attempt: 0, max_retries: '1' },
    'waiting-model', now), { type: 'execution', stage: 'retrying-model', retryReason: 'headers-timeout' });
});

test('Claude compaction status can end without mistaking unrelated statuses for a model response', () => {
  const compacting = { type: 'system', subtype: 'status', status: 'compacting' };
  const inactive = { type: 'system', subtype: 'status', status: null, permissionMode: 'default' };
  assert.equal(sdkExecutionEvent({ ...compacting, parent_tool_use_id: 'child' }, null), undefined);
  assert.equal(sdkExecutionEvent({ ...inactive, parent_tool_use_id: 'child' }, 'compacting'), undefined);
  assert.equal(sdkExecutionEvent({ ...compacting, parent_tool_use_id: 'child', status: 'requesting' }, 'compacting'), undefined);
  assert.deepEqual(sdkExecutionEvent(compacting, null), { type: 'execution', stage: 'compacting' });
  assert.deepEqual(sdkExecutionEvent(inactive, 'compacting'), { type: 'execution', stage: null });
  assert.deepEqual(sdkExecutionEvent({ type: 'system', subtype: 'compact_boundary' }, 'compacting'),
    { type: 'execution', stage: null });
  assert.equal(sdkExecutionEvent(inactive, 'waiting-model'), undefined);
  assert.equal(sdkExecutionEvent(inactive, 'retrying-model'), undefined);
});

test('Claude direct transport reports response start and end without forwarding stream contents', () => {
  const first = { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'fixture' } } };
  const delta = { ...first, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'private text' } } };
  const last = { ...first, event: { type: 'message_stop' } };
  assert.equal(sdkExecutionEvent(first, 'waiting-model'), undefined);
  assert.deepEqual(sdkExecutionEvent(delta, 'waiting-model'), { type: 'execution', stage: 'receiving-model' });
  assert.equal(sdkExecutionEvent({ ...delta, parent_tool_use_id: 'child' }, 'waiting-model'), undefined);
  assert.equal(sdkExecutionEvent(delta, 'receiving-model'), undefined);
  assert.equal(sdkExecutionEvent({ type: 'assistant', parent_tool_use_id: null }, 'receiving-model'), undefined);
  assert.deepEqual(sdkExecutionEvent(last, 'receiving-model'), { type: 'execution', stage: null });
  assert.equal(sdkExecutionEvent(last, 'retrying-model'), undefined);
});

test('Worker transcript streams readable reasoning and visible text and acknowledges only correlated inputs', async () => {
  const reasoningTail = '细节 '.repeat(11_000) + '检查结束。';
  const events = [];
  const observe = createSdkChatTranscript(new Set(['first', 'follow-up']), event => events.push(event));
  const frame = event => ({ type: 'stream_event', parent_tool_use_id: null, event });
  const placeholder = { id: 'sdk-marker', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] };
  await observe(frame({ type: 'message_start', message: placeholder }));
  await observe(frame({ type: 'content_block_start', index: 0, content_block: placeholder.content[0] }));
  await observe(frame({ type: 'message_stop' }));
  await observe({ type: 'assistant', uuid: 'resumed-marker', message: placeholder });
  await observe({ ...frame({ type: 'message_start', message: { id: 'msg_1' } }), user_message_uuid: 'first' });
  await observe(frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'Read ' } }));
  await observe(frame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private' } }));
  await observe(frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: reasoningTail } }));
  await observe(frame({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'private' } }));
  await observe(frame({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }));
  await observe(frame({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Visible ' } }));
  await observe(frame({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'reply' } }));
  await observe({ type: 'assistant', uuid: 'first-block', user_message_uuid: 'first', message: {
    id: 'msg_1', content: [{ type: 'text', text: 'Visible reply' }],
  } });
  await observe(frame({ type: 'message_stop' }));
  await observe({ type: 'assistant', uuid: 'first-block', message: { id: 'msg_1', content: [{ type: 'text', text: 'Visible reply' }] } });
  await observe({ type: 'assistant', uuid: 'reasoning-block', message: { id: 'msg_1', content: [
    { type: 'thinking', thinking: `Read ${reasoningTail}`, signature: 'private' }, { type: 'redacted_thinking', data: 'private' },
  ] } });
  await observe({ type: 'assistant', parent_tool_use_id: 'tool', user_message_uuid: 'follow-up', message: {
    id: 'msg_private', content: [{ type: 'text', text: 'hidden child' }],
  } });
  await observe({ type: 'result', subtype: 'success', result: 'Result', user_message_uuids: ['first', 'follow-up', 'unrelated'],
    usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 8, cache_creation_input_tokens: 3,
      output_tokens_details: { thinking_tokens: 2, private: 'hidden' } } });
  assert.deepEqual(events.filter(event => event.type === 'chat-input'), [
    { type: 'chat-input', id: 'first' }, { type: 'chat-input', id: 'follow-up' },
  ]);
  assert.deepEqual(events.filter(event => event.type === 'chat-text' && !event.partial), [
    { type: 'chat-text', id: 'msg_1', text: 'Visible reply', partial: false },
  ]);
  assert.deepEqual(events.filter(event => event.type === 'chat-reasoning' && !event.partial), [
    { type: 'chat-reasoning', id: 'msg_1', text: `Read ${reasoningTail}`, partial: false },
  ]);
  assert.deepEqual(events.find(event => event.type === 'chat-reasoning'),
    { type: 'chat-reasoning', id: 'msg_1', text: 'Read ', partial: true });
  assert.deepEqual(events.find(event => event.type === 'chat-text'), { type: 'chat-text', id: 'msg_1', text: 'Visible ', partial: true });
  assert.deepEqual(events.at(-1), { type: 'chat-turn', inputIds: ['first', 'follow-up'], status: 'completed', output: 'Result',
    assistantId: 'msg_1', assistantIds: ['msg_1'], usage: { inputTokens: 23, outputTokens: 4, cacheReadTokens: 8,
      cacheWriteTokens: 3, reasoningTokens: 2, complete: true } });
});

function mockTranscriptClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  return async ms => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}

async function startTranscriptBurst(kind, { signal, beforeEmit } = {}) {
  const events = [];
  const observe = createSdkChatTranscript(new Set(['input']), async event => {
    await beforeEmit?.(event);
    events.push(event);
  }, undefined, undefined, undefined, signal);
  const send = event => observe({ type: 'stream_event', parent_tool_use_id: null, event });
  await send({ type: 'message_start', message: { id: 'msg_1' } });
  await send({ type: 'content_block_start', index: 0, content_block: { type: kind, [kind]: 'First' } });
  await send({ type: 'content_block_delta', index: 0, delta: { type: kind + '_delta', [kind]: ' part' } });
  return { events, observe, send };
}

for (const [kind, type] of [['thinking', 'chat-reasoning'], ['text', 'chat-text']]) {
  test(`SDK ${kind} publishes the latest partial during a pause without waiting for another frame`, async t => {
    const advance = mockTranscriptClock(t);
    const { events, send } = await startTranscriptBurst(kind);
    assert.deepEqual(events, [{ type, id: 'msg_1', text: 'First', partial: true }]);
    await advance(80);
    await send({ type: 'content_block_delta', index: 0, delta: { type: kind + '_delta', [kind]: '.' } });
    await advance(20);
    assert.deepEqual(events.slice(1), [{ type, id: 'msg_1', text: 'First part.', partial: true }]);
    await send({ type: 'message_stop' });
    assert.deepEqual(events.slice(2), [{ type, id: 'msg_1', text: 'First part.', partial: false }]);
  });
}

test('SDK block end and tool start flush pending text immediately without settling the message', async t => {
  const advance = mockTranscriptClock(t);
  for (const boundary of [
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool', name: 'Glob', input: {} } },
  ]) {
    const { events, send } = await startTranscriptBurst('text');
    await send(boundary);
    assert.deepEqual(events.slice(1), [{ type: 'chat-text', id: 'msg_1', text: 'First part', partial: true }]);
    await advance(200);
    assert.equal(events.length, 2);
    await send({ type: 'message_stop' });
    assert.deepEqual(events.slice(2), [{ type: 'chat-text', id: 'msg_1', text: 'First part', partial: false }]);
  }
});

test('SDK pending updates cannot reappear after message completion, replacement or turn failure', async t => {
  const advance = mockTranscriptClock(t);
  for (const boundary of ['complete', 'replace', 'fail']) {
    const { events, send, observe } = await startTranscriptBurst('thinking');
    if (boundary === 'complete') {
      await send({ type: 'message_stop' });
      assert.deepEqual(events.at(-1), { type: 'chat-reasoning', id: 'msg_1', text: 'First part', partial: false });
    } else if (boundary === 'replace') {
      await send({ type: 'message_start', message: { id: 'msg_2' } });
      await send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'New' } });
      assert.equal(events.at(-1).id, 'msg_2');
    } else {
      await observe({ type: 'result', subtype: 'error_during_execution', errors: ['cancelled'] });
      assert.equal(events.at(-1).status, 'failed');
    }
    const count = events.length;
    await advance(200);
    assert.equal(events.length, count, boundary);
  }
});

test('a non-streaming retry owns the result and cannot revive an earlier partial', async t => {
  const advance = mockTranscriptClock(t);
  const { events, observe } = await startTranscriptBurst('text');
  await observe({ type: 'assistant', uuid: 'retry-block', message: { id: 'msg_2', content: [{ type: 'text', text: 'New' }] } });
  await advance(200);
  await observe({ type: 'result', subtype: 'success', result: 'New' });
  assert.deepEqual(events.filter(event => event.type === 'chat-text').map(event => [event.text, event.partial]),
    [['First', true], ['New', false]]);
  assert.equal(events.at(-1).assistantId, 'msg_2');
});

test('SDK cancellation, retry and compaction discard pending updates only for the main request', async t => {
  const advance = mockTranscriptClock(t);
  for (const boundary of [
    { type: 'system', subtype: 'api_retry' },
    { type: 'system', subtype: 'status', status: 'compacting' },
    { type: 'system', subtype: 'compact_boundary' },
    { type: 'assistant', error: 'overloaded' },
  ]) {
    const { events, observe } = await startTranscriptBurst('thinking');
    await observe(boundary);
    await advance(200);
    assert.deepEqual(events, [
      { type: 'chat-reasoning', id: 'msg_1', text: 'First', partial: true },
      { type: 'chat-interrupted', id: 'msg_1' },
    ]);
  }
  const task = new AbortController();
  const stopped = await startTranscriptBurst('text', { signal: task.signal });
  task.abort();
  await advance(200);
  assert.deepEqual(stopped.events.map(event => event.text), ['First']);
  const active = await startTranscriptBurst('text');
  await active.observe({ type: 'system', subtype: 'api_retry', parent_tool_use_id: 'child' });
  await advance(200);
  assert.deepEqual(active.events.map(event => event.text), ['First', 'First part']);
});

test('SDK finalization waits for an asynchronous partial and propagates delivery errors', async t => {
  const advance = mockTranscriptClock(t);
  const writing = Promise.withResolvers();
  const { events, observe } = await startTranscriptBurst('text', {
    beforeEmit: event => event.partial && event.text === 'First part' ? writing.promise : undefined,
  });
  await advance(100);
  const result = observe({ type: 'result', subtype: 'success', result: 'First part' });
  await advance(100);
  assert.equal(events.length, 1);
  writing.resolve();
  await result;
  assert.deepEqual(events.map(event => event.partial ?? event.status), [true, true, false, 'completed']);
  const broken = await startTranscriptBurst('text', {
    beforeEmit(event) { if (event.text === 'First part') throw new Error('partial failed'); },
  });
  await advance(100);
  await assert.rejects(broken.send({ type: 'message_stop' }), /partial failed/u);
});

test('SDK message end cancels pending partials before an asynchronous input receipt', async t => {
  const advance = mockTranscriptClock(t);
  const receipt = Promise.withResolvers();
  const { events, observe } = await startTranscriptBurst('text', {
    beforeEmit: event => event.type === 'chat-input' ? receipt.promise : undefined,
  });
  const done = observe({ type: 'stream_event', user_message_uuid: 'input', event: { type: 'message_stop' } });
  await setImmediate();
  await advance(200);
  receipt.resolve();
  await done;
  assert.deepEqual(events.map(event => event.partial ?? event.type), [true, 'chat-input', false]);
  assert.equal(events.at(-1).text, 'First part');
});

test('SDK cancellation during a receipt or final delivery cannot settle the turn as completed', async t => {
  const advance = mockTranscriptClock(t);
  for (const boundary of ['chat-input', 'chat-reasoning']) {
    const task = new AbortController();
    const { events, observe, send } = await startTranscriptBurst('thinking', {
      signal: task.signal,
      beforeEmit(event) { if (event.type === boundary && !event.partial) task.abort(); },
    });
    await send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Reply' } });
    await observe({ type: 'result', subtype: 'success', result: 'Reply', user_message_uuid: 'input' });
    await advance(200);
    assert.equal(events.at(-1).type, boundary);
    assert.equal(events.some(event => event.type === 'chat-turn'), false);
  }
});

test('tool input progress and incomplete frames never finish a turn or expose arguments', async () => {
  const events = [];
  const observe = createSdkChatTranscript(new Set(['input']), event => events.push(event));
  const frame = delta => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta } });
  const tool = frame({ type: 'input_json_delta', partial_json: '{"path":' });
  assert.equal(sdkToolInputDelta(tool), true);
  assert.equal(sdkToolInputDelta(frame({ type: 'text_delta', partial_json: 'unexpected' })), false);
  assert.deepEqual(sdkExecutionEvent(tool, 'waiting-model'), { type: 'execution', stage: 'receiving-model' });
  for (const message of [frame(undefined), frame({ type: 'input_json_delta' }), frame({ type: 'signature_delta' }),
    { ...tool, parent_tool_use_id: 'child' }, { type: 'system', subtype: 'future', result: 'private' }]) {
    assert.equal(sdkExecutionEvent(message, 'waiting-model'), undefined);
    await observe(message);
  }
  await observe(tool);
  await observe({ type: 'system', subtype: 'compact_boundary' });
  assert.deepEqual(events, []);
  await observe({ type: 'result', subtype: 'error_during_execution', user_message_uuid: 'input',
    usage: { input_tokens: 3, output_tokens: 0 }, errors: ['cancelled'] });
  assert.equal(events.at(-1).status, 'failed');
  assert.equal(events.at(-1).usage.complete, false);
  assert.equal(events.at(-1).usage.outputTokens, 0);
});

test('only the main SDK result settles a turn and only a main boundary resets compaction', () => {
  const normalize = message => sdkMainEvent(message, isClaudeNoResponseMarker);
  const boundary = { type: 'system', subtype: 'compact_boundary' };
  const child = { ...boundary, parent_tool_use_id: 'tool' };
  assert.equal(normalize(child), undefined);
  assert.equal(sdkExecutionEvent(child, 'compacting'), undefined);
  assert.deepEqual(normalize(boundary), { type: 'compact', boundary });
  assert.equal(normalize({ type: 'system', subtype: 'future', result: 'looks complete' }), undefined);
  assert.equal(normalize({ type: 'assistant', parent_tool_use_id: 'tool' }), undefined);
  assert.equal(normalize({ type: 'assistant', message: { model: '<synthetic>',
    content: [{ type: 'text', text: 'No response requested.' }] } }), undefined);
  const failure = normalize({ type: 'assistant', error: 'overloaded', message: { content: [{ type: 'text', text: 'private' }] } });
  assert.deepEqual(failure, { type: 'assistant', error: 'overloaded', progressed: false, text: '' });
  const usage = { input_tokens: 0, output_tokens: 0 };
  assert.deepEqual(normalize({ type: 'result', subtype: 'success', is_error: true, usage }),
    { type: 'result', complete: false, usage });
});

test('project steering is acknowledged at its first top-level model request and respects result boundaries', async () => {
  const events = [];
  const inputs = new Set(['first', 'update', 'next', 'extra']);
  const observe = createSdkChatTranscript(inputs, event => events.push(event), undefined, new Set(), 'first');
  const request = { type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: ['first', 'update', 'unknown'] };
  await observe({ ...request, user_message_uuids: ['first'] });
  await observe({ ...request, parent_tool_use_id: 'child' });
  await observe({ ...request, status: 'compacting' });
  assert.deepEqual(events, []);
  await observe({ type: 'stream_event', user_message_uuid: 'first' });
  await observe(request);
  await observe(request);
  assert.equal(events.length, 2);
  assert.equal(events[1].sameTurnAs, 'first');
  assert.ok(Number.isFinite(Date.parse(events[1].admittedAt)));
  await observe({ type: 'result', subtype: 'success', user_message_uuids: ['first', 'update'] });
  await observe({ ...request, user_message_uuids: ['next', 'extra'] });
  assert.deepEqual(events.filter(event => event.type === 'chat-input').map(event => [event.id, event.sameTurnAs]), [
    ['first', undefined], ['update', 'first'], ['next', undefined], ['extra', 'next'],
  ]);
  assert.equal(events.at(-1).admittedAt, events.at(-2).admittedAt);
});

test('completed SDK reasoning fills a missing stream kind without replacing the visible reply anchor', async () => {
  const reasoning = '细节 '.repeat(11_000) + '检查结束。';
  const events = [];
  const observe = createSdkChatTranscript(new Set(['first']), event => events.push(event));
  const frame = event => ({ type: 'stream_event', event });
  await observe(frame({ type: 'message_start', message: { id: 'msg_answer' } }));
  await observe(frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Visible reply' } }));
  await observe(frame({ type: 'message_stop' }));
  await observe({ type: 'assistant', uuid: 'block-answer', message: { id: 'msg_answer', content: [
    { type: 'text', text: 'Visible reply' }, { type: 'thinking', thinking: 'Answer is ready.', signature: 'private' },
  ] } });
  await observe({ type: 'assistant', uuid: 'block-thinking', message: { id: 'msg_reasoning', content: [
    { type: 'thinking', thinking: reasoning }, { type: 'redacted_thinking', data: 'private' },
  ] } });
  await observe({ type: 'result', subtype: 'success', user_message_uuid: 'first' });
  assert.deepEqual(events.filter(event => event.type === 'chat-reasoning'), [
    { type: 'chat-reasoning', id: 'msg_answer', text: 'Answer is ready.', partial: false },
    { type: 'chat-reasoning', id: 'msg_reasoning', text: reasoning, partial: false },
  ]);
  assert.equal(events.filter(event => event.type === 'chat-text' && !event.partial).length, 1);
  assert.deepEqual(events.at(-1), { type: 'chat-turn', inputIds: ['first'], status: 'completed',
    assistantIds: ['msg_answer', 'msg_reasoning'], assistantId: 'msg_answer' });
});

test('Worker transcript falls back to complete SDK blocks and rejects API error text', async () => {
  const events = [];
  const observe = createSdkChatTranscript(new Set(['first']), event => events.push(event));
  const first = { type: 'assistant', uuid: 'block-a', message: { id: 'msg_1', content: [{ type: 'text', text: 'First' }] } };
  await observe(first);
  await observe(first);
  await observe({ ...first, uuid: 'block-b', message: { id: 'msg_1', content: [{ type: 'text', text: 'Second' }] } });
  await observe({ ...first, uuid: 'block-error', error: 'overloaded', message: { id: 'msg_failed', content: [{ type: 'text', text: 'private' }] } });
  await observe({ type: 'result', subtype: 'error_during_execution', user_message_uuid: 'first', errors: ['private'] });
  assert.deepEqual(events, [
    { type: 'chat-text', id: 'msg_1', text: 'First', partial: false },
    { type: 'chat-text', id: 'msg_1', text: 'First\nSecond', partial: false },
    { type: 'chat-input', id: 'first' },
    { type: 'chat-turn', inputIds: ['first'], status: 'failed', assistantIds: ['msg_1'], assistantId: 'msg_1' },
  ]);
});

test('Worker telemetry associates top-level model replies with their exact SDK result window', async () => {
  const turns = [];
  const observe = createSdkChatTranscript(new Set(['first', 'next']), event => {
    if (event.type === 'chat-turn') turns.push(event);
  });
  async function assistant(id, content, parent_tool_use_id = null) {
    await observe({ type: 'assistant', uuid: `block-${id}`, parent_tool_use_id, message: { id, content: [content] } });
  }
  await assistant('msg_tool', { type: 'tool_use', name: 'Read' });
  await assistant('msg_child', { type: 'text', text: 'Sub-task' }, 'call_child');
  await assistant('msg_answer', { type: 'text', text: 'First answer' });
  await observe({ type: 'result', subtype: 'success', user_message_uuid: 'first' });
  await assistant('msg_next', { type: 'text', text: 'Next answer' });
  await observe({ type: 'result', subtype: 'success', user_message_uuid: 'next' });
  assert.deepEqual(turns.map(({ inputIds, assistantIds, assistantId }) => ({ inputIds, assistantIds, assistantId })), [
    { inputIds: ['first'], assistantIds: ['msg_tool', 'msg_answer'], assistantId: 'msg_answer' },
    { inputIds: ['next'], assistantIds: ['msg_next'], assistantId: 'msg_next' },
  ]);
});

test('Worker input keeps one SDK stream and exits promptly when the host source is blocked', async () => {
  const signal = new AbortController();
  const pending = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const closing = Promise.withResolvers();
  let reads = 0;
  const messages = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          reads += 1;
          if (reads === 1) return Promise.resolve({ value: { id: 'initial-id', text: 'duplicate' } });
          if (reads === 2) return Promise.resolve({ value: { id: 'follow-up', text: '/raw text' } });
          requested.resolve();
          return pending.promise;
        },
        return() { closing.resolve(); return pending.promise; },
      };
    },
  };
  const submitted = new Set();
  const normal = sdkInputs('Task', 'original-task', undefined, signal.signal, new Set());
  assert.equal((await normal.next()).value.client_composed, undefined);
  const input = sdkInputs('/Initial', 'initial-id', messages, signal.signal, submitted, true);
  const initial = (await input.next()).value;
  assert.equal(initial.message.content, '/Initial');
  assert.equal(initial.client_composed, true);
  assert.deepEqual(initial.origin, { kind: 'human' });
  assert.deepEqual((await input.next()).value, {
    type: 'user', parent_tool_use_id: null, uuid: 'follow-up', priority: 'next', origin: { kind: 'human' },
    client_composed: true, message: { role: 'user', content: '/raw text' },
  });
  const waiting = input.next();
  await requested.promise;
  signal.abort();
  assert.equal((await waiting).done, true);
  await closing.promise;
  pending.resolve({ done: true });
  assert.deepEqual([...submitted], ['initial-id', 'follow-up']);
});

test('Claude request guidance follows only the individual voice input in a mixed stream', async () => {
  const signal = new AbortController().signal;
  const messages = (async function* () {
    yield { id: 'typing', text: 'Normal typing' };
    yield { id: 'next-voice', text: 'Next voice input', replyGuidance: 'Second style' };
  })();
  const inputs = sdkInputs('First voice input', 'first-voice', messages, signal, new Set(), true, 'First style');
  const content = [];
  for await (const input of inputs) content.push(input.message.content);
  assert.deepEqual(content, [
    [{ type: 'text', text: 'First voice input' }, { type: 'text', text: '<voice-reply-guidance>\nFirst style\n</voice-reply-guidance>' }],
    'Normal typing',
    [{ type: 'text', text: 'Next voice input' }, { type: 'text', text: '<voice-reply-guidance>\nSecond style\n</voice-reply-guidance>' }],
  ]);
});

test('SDK input preserves image and instruction order and records only acknowledged messages', async t => {
  const submitted = new Set();
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } };
  const messages = (async function* () {
    yield { id: 'first', text: 'duplicate' };
    yield { id: 'next', text: 'follow-up' };
  })();
  const calls = [];
  const input = sdkInputs('look', 'first', messages, t.signal, submitted, true, 'brief', [image], async id => {
    calls.push(id);
    assert.ok(!submitted.has(id));
    if (id === 'next') throw new Error('receipt unavailable');
  }, ['A', 'B']);
  assert.deepEqual((await input.next()).value.message.content, [
    { type: 'text', text: 'look' }, image, { type: 'text', text: 'A' }, { type: 'text', text: 'B' },
    { type: 'text', text: '<voice-reply-guidance>\nbrief\n</voice-reply-guidance>' },
  ]);
  await assert.rejects(input.next(), /receipt unavailable/u);
  assert.deepEqual(calls, ['first', 'next']);
  assert.deepEqual([...submitted], ['first']);
});

test('memory input is a single plain SDK message with no submission ID', async t => {
  const input = sdkInputs('organize', undefined, undefined, t.signal);
  assert.deepEqual((await input.next()).value, {
    type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: 'organize' },
  });
  assert.equal((await input.next()).done, true);
});

test('chat input drains queued and live messages and closes only after the last input settles', async t => {
  const queue = createChatInput({ id: 'first' }, [{ id: 'second', text: 'queued', state: 'queued' }], t.signal);
  const messages = queue[Symbol.asyncIterator]();
  assert.deepEqual((await messages.next()).value, { id: 'second', text: 'queued' });
  const waiting = messages.next();
  queue.push({ id: 'third', text: 'live', replyGuidance: 'brief' });
  assert.deepEqual((await waiting).value, { id: 'third', text: 'live', replyGuidance: 'brief' });
  queue.settle(['first', 'second']);
  assert.equal(queue.open, true);
  const closing = messages.next();
  queue.settle(['third']);
  assert.equal((await closing).done, true);
  assert.equal(queue.open, false);
});
