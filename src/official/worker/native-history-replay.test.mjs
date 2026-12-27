import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expandAssistantStream } from '@deepseek-ai/dsh-llm';
import { createTestSession } from '../test/session-fixture.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';

const at = second => new Date(second * 1000).toISOString();
const user = { id: 'user:ask', type: 'user', text: 'Check the source', at: at(1), taskId: 'work' };
const reply = { id: 'assistant:answer:native', type: 'assistant', text: 'Checked', at: at(3) };
const events = (session, type) => session.snapshotEvents().filter(event => event.type === type);

test('turn duration uses the resumed input clock and stays unknown without a valid interval', () => {
  const session = createTestSession('history-resume-time');
  const history = createNativeWorkerHistory({ session, projectQueue: true });
  const stopped = { ...user, turnOutcome: { status: 'interrupted' } };
  const resume = { id: 'user:resume', type: 'resume', at: at(60) };
  history.sync({ entries: [stopped, resume], session: { status: 'running' } });
  assert.deepEqual(events(session, 'turn/end').map(event => event.data.reason.kind), ['interrupted']);
  history.sync({
    entries: [stopped, resume, { ...reply, at: at(70) }, { ...user, id: 'user:old', at: at(90) }],
    session: { status: 'completed' },
    turnMetrics: [{ inputIds: ['resume'], settledAt: at(72) }, { inputIds: ['old'], settledAt: at(80) }],
  });
  assert.deepEqual(events(session, 'turn/end').map(event => event.data.workPaiTiming), [
    undefined, { startedAt: 60000, finishedAt: 72000 }, null,
  ]);
});

test('a restored project assistant continues turn numbers and records only new usage after its seed', () => {
  const session = createTestSession('history-restored');
  const seed = createNativeWorkerHistory({ session });
  const initialUsage = { inputTokens: 15, outputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 1 };
  seed.sync({ entries: [user, reply], task: { status: 'completed' }, usage: initialUsage });
  seed.close();

  const history = createNativeWorkerHistory({ session, initialTurn: 1, initialUsage, initialUsageStep: 1 });
  // Project assistant updates can contain a single row, omitting all earlier inputs.
  history.sync({ entries: [{ ...user, id: 'user:next', at: at(4) }], session: { status: 'running' } });
  const result = { entries: [{ ...reply, id: 'assistant:next', at: at(5) }], task: { status: 'completed' },
    usage: { inputTokens: 27, outputTokens: 13, cacheReadTokens: 4, cacheWriteTokens: 4, reasoningTokens: 5 } };
  history.sync(result);
  history.sync(result);
  history.sync({ ...result, usage: initialUsage });
  assert.deepEqual(events(session, 'turn/end').map(event => event.data.turn), [1, 2]);
  const samples = events(session, 'assistant/attempt');
  assert.deepEqual(samples.map(({ data }) => [data.turn, data.step]), [[0, 0], [0, 1]]);
  assert.deepEqual(samples[1].data.stream[0].chunk.usage, {
    inputTokens: 9, outputTokens: 7, cacheReadTokens: 1, cacheWriteTokens: 2, reasoningTokens: 4, totalTokens: 19,
  });
});

test('the first cache and reasoning counts after restoring an older usage sample start from zero', () => {
  const session = createTestSession('history-missing-counters');
  const initialUsage = { inputTokens: 15, outputTokens: 6 };
  const history = createNativeWorkerHistory({ session, initialTurn: 1, initialUsage, initialUsageStep: 1 });
  const snapshot = { entries: [user, reply], task: { status: 'completed' },
    usage: { inputTokens: 27, outputTokens: 13, cacheReadTokens: 4, cacheWriteTokens: 4, reasoningTokens: 3 } };
  history.sync(snapshot);
  history.sync(snapshot);
  const samples = events(session, 'assistant/attempt');
  assert.equal(samples.length, 1);
  assert.deepEqual(samples[0].data.stream[0].chunk.usage, {
    inputTokens: 4, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 4, reasoningTokens: 3, totalTokens: 19,
  });
});

test('a corrected final snapshot and its duplicate fallback settle one stream under its original model', () => {
  const session = createTestSession('history-correction');
  const frames = [];
  const model = { provider: 'fixture', model: 'selected' };
  const history = createNativeWorkerHistory({ session, publishAssistantStream: frame => frames.push(frame) });
  history.sync({ entries: [user, { ...reply, model, partial: true, text: 'Draft' }], session: { status: 'running' } });
  const snapshot = { entries: [user, reply, { ...reply, id: 'result:ask' }],
    model: { provider: 'fixture', model: 'later' }, session: { status: 'completed' } };
  history.sync(snapshot);
  history.sync(snapshot);
  const messages = events(session, 'assistant/message');
  assert.equal(messages.length, 1);
  const [{ data, seq }] = messages;
  assert.deepEqual(data.message.source, { kind: 'model', ...model });
  assert.deepEqual(data.message.content, [{ type: 'text', text: reply.text }]);
  assert.deepEqual(history.turnForMessage(reply.id), { turn: 1, step: 1, seq, messageId: reply.id });
  assert.equal(history.turnForTask(user.taskId).reply.messageId, reply.id);
  assert.equal(frames.filter(frame => frame.type === 'start').length, 1);
  assert.deepEqual(frames.at(-1).outcome, { kind: 'committed', eventType: 'assistant/message', seq });
});

test('replayed interrupted reasoning keeps its aborted finish and cannot become a completed reply anchor', () => {
  const session = createTestSession('history-interrupted-reasoning');
  const history = createNativeWorkerHistory({ session });
  const interrupted = { ...reply, reasoning: 'Still checking', reasoningInterrupted: true };
  const snapshot = { entries: [user, interrupted], task: { status: 'interrupted' } };
  history.sync(snapshot);
  history.sync(snapshot);
  const messages = events(session, 'assistant/message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data.interrupted, true);
  const finish = expandAssistantStream(messages[0].data.stream).at(-1).chunk;
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'aborted');
  assert.equal(history.turnForTask(user.taskId).reply, undefined);
  assert.equal(history.turnForMessage(reply.id), undefined);
});

test('a successful empty Read has a result before the live step closes and is never shown as interrupted', () => {
  const session = createTestSession('history-empty-read');
  const history = createNativeWorkerHistory({ session, projectQueue: true });
  const read = { id: 'tool:read:native', type: 'tool', tool: 'Read', displayArgs: { limit: 58 },
    assistantId: 'assistant:checking:native', state: 'completed', at: at(2), finishedAt: at(3) };
  const next = { id: 'assistant:next:native', type: 'assistant', reasoning: 'Checking the full result', at: at(4) };
  const live = { status: 'running' };
  history.sync({ entries: [user, { ...read, state: 'running', finishedAt: undefined }], session: live });
  history.sync({ entries: [user, read], session: live });
  const entries = [user, read, next];
  history.sync({ entries, session: live });
  const step = events(session, 'step/end')[0];
  assert.ok(step);
  const result = events(session, 'tool/result').find(event => event.data.message.toolCallId === read.id);
  assert.ok(result && result.seq < step.seq, 'closing a step without its Read result shows Interrupted: interrupted');
  assert.equal(result.data.message.isError, false);
  assert.deepEqual(result.data.message.content, []);
  history.sync({ entries, session: { status: 'completed' } });
  assert.equal(events(session, 'tool/result').length, 1);
});

test('steering preserves late tool output, empty failures and parallel calls still running', () => {
  const session = createTestSession('history-steered-results');
  const history = createNativeWorkerHistory({ session, projectQueue: true });
  const read = { id: 'tool:read:native', type: 'tool', tool: 'Read', state: 'completed', at: at(3), finishedAt: at(4) };
  const failure = { ...read, id: 'tool:failed:native', state: 'failed' };
  const parallel = { ...read, id: 'tool:pending:native', state: 'running', finishedAt: undefined };
  const live = { status: 'running' };
  history.sync({ entries: [user, read, failure, parallel], session: live });
  const followup = { ...user, id: 'user:more', steeredAfter: 'ask', at: at(2), text: 'Also check the logs' };
  const entries = [user, followup, { ...read, text: 'Project notes' }, failure];
  history.sync({ entries: [...entries, parallel], session: live });
  const results = () => events(session, 'tool/result').map(({ data: { message } }) =>
    [message.toolCallId, message.isError, message.content[0]?.text]);
  assert.deepEqual(results(), [[read.id, false, 'Project notes'], [failure.id, true, undefined]]);
  history.sync({ entries: [...entries, { ...parallel, state: 'completed', text: 'Done' }], session: live });
  assert.deepEqual(results().at(-1), [parallel.id, false, 'Done']);
});

test('a tool interruption is final when explicitly reported or when the turn stops without a result', () => {
  const session = createTestSession('history-tool-stop');
  const history = createNativeWorkerHistory({ session });
  const pending = { id: 'tool:pending:native', type: 'tool', tool: 'Bash', state: 'interrupted', at: at(2) };
  const stopped = { ...pending, id: 'tool:stopped:native', finishedAt: at(3) };
  const entries = [user, pending, stopped];
  const outcomes = () => events(session, 'tool/result').map(({ data }) => [data.message.toolCallId, data.error?.code]);
  history.sync({ entries, task: { status: 'running', attemptCreatedAt: user.at } });
  assert.deepEqual(outcomes(), [[stopped.id, 'ABORTED']]);
  history.sync({ entries, task: { status: 'cancelled' } });
  history.close();
  assert.deepEqual(outcomes(), [[stopped.id, 'ABORTED'], [pending.id, 'ABORTED']]);
});

test('project clarification distinguishes user cancellation from interruption during shutdown', () => {
  const questions = [{ question: 'Which file?', header: 'Files', options: [], multiSelect: false }];
  const call = { id: 'tool:ask:native', type: 'tool', tool: 'AskUserQuestion', state: 'interrupted', at: at(2), questions };
  for (const cancel of [true, false]) {
    const session = createTestSession('history-questions-' + cancel);
    const history = createNativeWorkerHistory({ session, projectQueue: true });
    history.sync({ entries: [user, call], session: { status: 'running' } });
    assert.equal(events(session, 'tool/result').length, 0);
    if (cancel) {
      const cancelled = { ...call, state: 'failed', finishedAt: at(3), questionStatus: 'cancelled' };
      history.sync({ entries: [user, cancelled], task: { status: 'completed' } });
    }
    history.close();
    history.close();
    const length = session.seq;
    history.sync({ entries: [user, { ...call, state: 'completed', text: 'Late answer' }, reply], task: { status: 'completed' } });
    assert.equal(session.seq, length);
    const results = events(session, 'tool/result');
    assert.equal(results.length, 1);
    assert.equal(results[0].data.message.toolCallId, call.id);
    assert.equal(results[0].data.message.isError, true);
    assert.equal(results[0].data.error.code, cancel ? 'ASK_CANCELLED' : 'ASK_ABORTED');
    assert.deepEqual(events(session, 'turn/end').map(event => event.data.reason.kind), [cancel ? 'completed' : 'interrupted']);
  }
});

test('legacy single-image tools retain saved-only metadata and measured duration during replay', () => {
  const session = createTestSession('history-legacy-image');
  const history = createNativeWorkerHistory({ session });
  const image = { attachmentId: 'a'.repeat(64), mediaType: 'image/png', bytes: 420, width: 40, height: 20, name: 'preview.png' };
  const call = { id: 'tool:image:native', type: 'tool', tool: 'Read', state: 'completed', at: at(1), finishedAt: at(2),
    resultImage: image, resultImagesOnlySaved: true, durationMs: 250 };
  const snapshot = { entries: [user, call, reply], session: { status: 'completed' } };
  history.sync(snapshot);
  history.sync(snapshot);
  const results = events(session, 'tool/result');
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].data.message.content, [{ type: 'image', attachment: image }]);
  assert.equal(results[0].data.meta.workPaiImagesOnlySaved, true);
  assert.deepEqual(results[0].data.meta.workPaiTiming, { startedAt: 1750, finishedAt: 2000 });
});
