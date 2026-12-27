import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeExecution } from '../generated/worker/claude-execution.js';
import { createClaudeBackground } from './claude-background.mjs';
import { createClaudeProgress } from './claude-progress.mjs';
import { ClaudeContextWindowError, ClaudeWorkerError, createSdkChatTranscript } from './claude.mjs';
import { isClaudeNoResponseMarker } from './transcript.mjs';

const result = { type: 'result', subtype: 'success', session_id: 'session', result: 'Done', user_message_uuid: 'prompt',
  usage: { input_tokens: 12, output_tokens: 3 }, total_cost_usd: 0.01 };
const assistant = id => ({ type: 'assistant', uuid: id, message: { id, content: [{ type: 'text', text: id }] } });
const run = (...messages) => ({ async *[Symbol.asyncIterator]() { yield* messages; }, async stopTask() {} });

function fixture(signal, overrides = {}) {
  const events = [];
  const emit = event => { events.push(event); };
  const submitted = new Set(['prompt']);
  const assistantIds = new Set();
  const execution = createClaudeExecution({
    signal, projectWorker: true, sessionId: 'session', promptId: 'prompt', submitted, assistantIds, nativeSkills: [],
    contextWindow: 4096, manualCompact: false, progress: createClaudeProgress(submitted, emit),
    chat: createSdkChatTranscript(submitted, emit, undefined, assistantIds),
    isClaudeNoResponseMarker, onEvent: emit, async settle(complete) { emit({ type: 'settle', complete }); },
    ...overrides,
  });
  return { events, ...execution };
}

test('only the final background reply settles delivery and consumes the last matching main request', async t => {
  const contexts = new Map([['first', { usedTokens: 50 }], ['last', { usedTokens: 65 }], ['child', { usedTokens: 99 }]]);
  const { consume, outcome, events } = fixture(t.signal, {
    requestContexts: contexts, background: createClaudeBackground(() => {}),
  });
  const task = { task_id: 'job', run_id: 'run2', task_type: 'local_agent', type: 'system' };
  const reply = runId => ({ ...result, origin: { kind: 'task-notification', producer: 'session-task', runId } });
  const done = await consume(run(
    assistant('first'), { ...task, subtype: 'task_started', is_backgrounded: true },
    { ...result, result: 'Started' }, { ...assistant('child'), parent_tool_use_id: 'launch' },
    { ...reply('run1'), is_error: true }, { ...task, subtype: 'task_notification', status: 'completed' },
    assistant('last'), assistant('unmatched'), reply('run2'),
  ));
  assert.equal(done, true);
  const ordered = events.filter(event => ['usage', 'settle', 'chat-turn'].includes(event.type));
  assert.deepEqual(ordered.map(event => event.type), ['usage', 'settle', 'usage', 'chat-turn']);
  assert.equal('contextUsage' in ordered[0], false);
  assert.deepEqual(ordered[2].contextUsage, { usedTokens: 65, contextWindow: 4096 });
  assert.deepEqual(ordered[3].assistantIds, ['first', 'last', 'unmatched']);
  assert.equal(ordered[3].usage.inputTokens, 24);
  assert.equal(ordered[3].output, 'Done');
  assert.deepEqual([...contexts.keys()], ['child']);
  assert.equal(outcome().text, 'Done');
});

test('only an automatic main boundary reports completion before the reply without accepting another input', async t => {
  const { consume, events } = fixture(t.signal);
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'boundary',
    compact_metadata: { trigger: 'auto', post_tokens: 14_926 } };
  await consume(run({ type: 'system', subtype: 'status', status: 'compacting' },
    { ...boundary, parent_tool_use_id: 'agent' }, { type: 'system', subtype: 'status', status: null },
    boundary, assistant('answer'), result));
  assert.deepEqual(events.filter(event => event.type === 'auto-compact'), [
    { type: 'auto-compact', id: 'boundary', usedTokens: 14_926 },
  ]);
  assert.ok(events.findIndex(event => event.type === 'auto-compact') < events.findIndex(event => event.type === 'assistant'));
  assert.equal(events.filter(event => event.type === 'chat-input').length, 1);
});

test('a manual compact requires a main boundary and drops all pre-compaction samples', async t => {
  const boundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 41 } };
  const contexts = new Map([['prior', { usedTokens: 700 }]]);
  const options = { chat: undefined, manualCompact: true, requestContexts: contexts, contextWindow: undefined, previousContextWindow: 8192 };
  const incomplete = fixture(t.signal, options);
  await incomplete.consume(run({ ...boundary, parent_tool_use_id: 'agent' }, result));
  assert.throws(() => incomplete.outcome(), /会话压缩未完成/u);
  assert.equal(contexts.size, 1);
  const compacted = fixture(t.signal, options);
  await compacted.consume(run(boundary, result));
  assert.equal(contexts.size, 0);
  assert.deepEqual(compacted.events.map(event => event.type), ['chat-input', 'settle', 'usage']);
  assert.deepEqual(compacted.events.at(-1).contextUsage, { usedTokens: 41, contextWindow: 8192 });
  assert.equal(compacted.outcome().text, '会话已压缩。');
});

test('a fresh retry is allowed only before progress and before publishing a failed turn', async t => {
  const refusal = { ...result, is_error: true, subtype: 'error_during_execution', terminal_reason: 'prompt_too_long' };
  const initial = fixture(t.signal);
  await assert.rejects(initial.consume(run(refusal)), error => error instanceof ClaudeContextWindowError && error.canRetryFreshSession);
  assert.deepEqual(initial.events.map(event => event.type), ['settle', 'usage']);
  const started = fixture(t.signal);
  started.onProgress();
  assert.equal(await started.consume(run(refusal)), false);
  assert.equal(started.events.at(-1).status, 'failed');
  assert.throws(() => started.outcome(), error => error instanceof ClaudeContextWindowError && !error.canRetryFreshSession);
});

test('a cancellation during sampling takes precedence over a late success or SDK exception', async () => {
  const controller = new AbortController();
  const cancellation = new Error('host cancelled');
  const execution = fixture(controller.signal);
  const late = run(result);
  late.getContextUsage = async () => { controller.abort(cancellation); return { totalTokens: 99 }; };
  assert.equal(await execution.consume(late), false);
  assert.equal(execution.events.find(event => event.type === 'usage').contextUsage, undefined);
  assert.throws(() => execution.outcome(), error => error === cancellation);
  assert.throws(() => execution.executionError(new ClaudeWorkerError('late')), error => error === cancellation);
});
