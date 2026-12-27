import assert from 'node:assert/strict';
import test from 'node:test';
import { outputLimitMessage } from './errors.mjs';
import { createExecutionStatus } from './execution-status.mjs';

const at = second => new Date(Date.UTC(2026, 11, 24, 0, 0, second)).toISOString();

function fixture() {
  const controller = new AbortController();
  const snapshots = [];
  let heartbeats = 0;
  const runtime = { health: { activity() { heartbeats++; } } };
  const status = createExecutionStatus({
    runtime, signal: controller.signal, publish() { snapshots.push(runtime.execution); },
  });
  const model = (type, second, fields = {}) => status.onModelActivity({ type, requestId: 'main', at: at(second), ...fields });
  const sdk = (stage, second, fields = {}) => status.onExecution({ type: 'execution', stage, at: at(second), ...fields });
  return { runtime, status, controller, model, sdk, snapshots, heartbeats: () => heartbeats };
}

test('gateway output owns the active request clock across repeated SDK waits and compaction', () => {
  const { runtime, model, sdk, snapshots, heartbeats } = fixture();
  sdk('waiting-model', 0);
  model('start', 1);
  assert.deepEqual(runtime.execution, { stage: 'waiting-model', since: at(0), updatedAt: at(1), requestStartedAt: at(1) });
  model('output', 2, { outputKind: 'reasoning' });
  sdk('waiting-model', 3);
  sdk(null, 4);
  model('output', 5, { outputKind: 'reasoning' });
  assert.deepEqual(runtime.execution, { stage: 'receiving-reasoning', since: at(2), updatedAt: at(5), requestStartedAt: at(1) });
  sdk('compacting', 6);
  model('output', 7, { outputKind: 'tool' });
  assert.equal(runtime.lastActivityAt, at(7));
  assert.equal(runtime.execution.stage, 'compacting');
  assert.equal(heartbeats(), snapshots.length + 1);
  sdk(null, 8);
  assert.deepEqual(runtime.execution, { stage: 'receiving-tool', since: at(8), updatedAt: at(8), requestStartedAt: at(1) });
  model('output', 9);
  model('output', 10, { outputKind: 'text' });
  model('end', 11);
  assert.deepEqual(snapshots.map(row => row?.stage), [
    'waiting-model', 'waiting-model', 'receiving-reasoning', 'receiving-reasoning',
    'compacting', 'receiving-tool', 'receiving-model', 'receiving-text', undefined,
  ]);
});

test('a write wait masks output until release, while stopping ignores late gateway and SDK events', () => {
  const { runtime, model, sdk, status, controller, snapshots } = fixture();
  model('start', 0);
  runtime.waitingForWrite = true;
  status.setExecution('waiting-workspace-write', { at: at(1) });
  model('output', 2, { outputKind: 'text' });
  assert.equal(runtime.execution.stage, 'waiting-workspace-write');
  assert.equal(runtime.execution.since, at(1));
  runtime.waitingForWrite = false;
  status.resumeAfterWrite();
  assert.equal(runtime.execution.stage, 'receiving-text');
  assert.equal(runtime.execution.requestStartedAt, at(0));
  runtime.waitingForWrite = true;
  controller.abort();
  status.setExecution('stopping', { at: at(3) });
  const count = snapshots.length;
  model('end', 4, { httpStatus: 503 });
  sdk('retrying-model', 5);
  status.resumeAfterWrite();
  assert.equal(snapshots.length, count);
  assert.equal(runtime.execution.stage, 'stopping');
  assert.equal(status.retryCandidate(), undefined);
});

test('SDK retries detach the prior request and preserve the original error on rejected fallback', () => {
  const { status, runtime, model, sdk } = fixture();
  model('start', 0);
  model('end', 1, { diagnostic: 'headers-timeout' });
  sdk('retrying-model', 2, { attempt: 1, maxAttempts: 2, retryAt: at(6) });
  assert.deepEqual(runtime.execution, { stage: 'retrying-model', since: at(2), updatedAt: at(2),
    attempt: 1, maxAttempts: 2, retryAt: at(6), retryReason: 'headers-timeout' });
  model('start', 6, { requestId: 'fallback', nonStreaming: true });
  assert.equal(status.retryCandidate(), undefined);
  model('end', 7, { httpStatus: 402 });
  assert.equal(runtime.execution.requestStartedAt, at(6));
  assert.equal(status.failure(new Error()), undefined);
  model('end', 8, { requestId: 'fallback', httpStatus: 400 });
  assert.equal(status.failure(new Error()).errorCode, 'MODEL_HEADERS_TIMEOUT');
  assert.equal(status.retryCandidate(), undefined);
  model('start', 9, { requestId: 'next' });
  model('end', 10, { requestId: 'next', httpStatus: 503 });
  assert.deepEqual(status.retryCandidate(), { reason: 'HTTP_503', requests: 3, sdkRetries: 1, fallbacks: 1 });
  status.onReasoningRejection('Unsupported reasoning');
  assert.equal(status.retryCandidate(), undefined);
  assert.deepEqual(status.failure(new Error()), { error: 'Unsupported reasoning' });
});

test('retry labels distinguish a silent request from an interrupted reply within the same turn', () => {
  const { runtime, model, sdk, status } = fixture();
  model('start', 0);
  model('end', 1, { httpStatus: 502, diagnostic: 'stream-interrupted' });
  sdk('retrying-model', 2, { attempt: 1 });
  assert.equal(runtime.execution.retryReason, 'retry');
  assert.equal(status.failure(new Error()).diagnostic, 'stream-interrupted');
  model('start', 3, { requestId: 'second' });
  assert.equal(runtime.execution.retryReason, 'retry');
  model('output', 4, { requestId: 'second', outputKind: 'text' });
  assert.equal(runtime.execution.retryReason, undefined);
  model('end', 5, { requestId: 'second', diagnostic: 'stream-interrupted' });
  sdk('retrying-model', 6, { attempt: 2 });
  assert.equal(runtime.execution.retryReason, 'stream-interrupted');
  model('start', 7, { requestId: 'third' });
  assert.equal(runtime.execution.retryReason, 'stream-interrupted');
  model('end', 8, { requestId: 'third', diagnostic: 'stream-interrupted' });
  model('start', 9, { requestId: 'fourth' });
  assert.equal(runtime.execution.retryReason, 'retry');
  model('output', 10, { requestId: 'fourth', outputKind: 'reasoning' });
  assert.equal(runtime.execution.stage, 'receiving-reasoning');
  assert.equal(status.retryCandidate(), undefined);
});

test('only transient failures before the first output can be retried', () => {
  for (const httpStatus of [408, 429, 500, 502, 503, 504, 529]) {
    const { status, model } = fixture();
    model('start', 0);
    model('end', 1, { httpStatus });
    assert.equal(status.retryCandidate().reason, 'HTTP_' + httpStatus);
  }
  for (const [diagnostic, code] of [
    ['connection-failed', 'MODEL_CONNECTION_FAILED'], ['headers-timeout', 'MODEL_HEADERS_TIMEOUT'],
    ['idle-timeout', 'MODEL_IDLE_TIMEOUT'], ['stream-interrupted', 'MODEL_STREAM_INTERRUPTED'],
  ]) {
    const { status, model } = fixture();
    model('start', 0);
    model('end', 1, { diagnostic });
    assert.equal(status.retryCandidate().reason, code);
    assert.equal(status.failure(new Error()).diagnostic, diagnostic);
  }
  for (const event of [{ type: 'output', outputKind: 'text' }, { type: 'tool-call', toolUseId: 'call' }]) {
    const { status, model } = fixture();
    model('start', 0);
    model(event.type, 1, event);
    model('end', 2, { httpStatus: 503 });
    assert.equal(status.retryCandidate(), undefined);
  }
});

test('quota and output limits remain terminal, unknown diagnostics do not acquire a failure code', () => {
  const { status, model } = fixture();
  const sdkLimit = { diagnosticCode: 'SDK_MAX_OUTPUT_TOKENS' };
  assert.deepEqual(status.failure(sdkLimit), { errorCode: 'MAX_OUTPUT_TOKENS', error: outputLimitMessage });
  model('start', 0);
  model('end', 1, { diagnostic: 'output-limit' });
  assert.equal(status.failure(new Error()).errorCode, 'MAX_OUTPUT_TOKENS');
  assert.equal(status.retryCandidate(), undefined);
  model('start', 2, { nonStreaming: true });
  model('end', 3, { httpStatus: 402 });
  assert.equal(status.failure(sdkLimit).errorCode, 'QUOTA');
  assert.equal(status.retryCandidate(), undefined);
  model('start', 4);
  model('end', 5, { diagnostic: 'constructor' });
  assert.equal(status.failure(new Error()), undefined);
  assert.equal(status.retryCandidate(), undefined);
});

test('tool ownership is bounded, follows the current session and resets on continuation', () => {
  const { status, runtime, model } = fixture();
  const events = [];
  const unsubscribe = status.subscribeModelActivity(() => assert.fail('superseded listener'));
  const unsubscribeNext = status.subscribeModelActivity(event => { events.push(event.type); });
  unsubscribe();
  model('start', 0);
  model('tool-call', 1, { toolUseId: 't0', assistantId: 'a0' });
  unsubscribeNext();
  assert.deepEqual(events, ['start', 'tool-call']);
  assert.equal(status.toolAssistantId('t0'), undefined);
  runtime.sessionId = 'session-1';
  assert.equal(status.toolAssistantId('t0'), 'assistant:a0:session-1');
  for (let n = 1; n <= 512; n++) model('tool-call', 2, { toolUseId: 't' + n, assistantId: 'a' + n });
  assert.equal(status.toolAssistantId('t0'), undefined);
  assert.equal(status.toolAssistantId('t1'), 'assistant:a1:session-1');
  status.continueInNewSession();
  assert.equal(runtime.execution.stage, 'continuing');
  assert.equal(status.toolAssistantId('t512'), undefined);
  assert.deepEqual(events, ['start', 'tool-call']);
});
