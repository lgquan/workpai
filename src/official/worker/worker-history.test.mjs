import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectMemoryHistory, readWorkerEntries, snapshotHistory } from './worker-history.mjs';
import { interruptedAttempts, resumeSessionId, sessionFields, unsharedSessionIds, workerSessionId } from './worker-session.mjs';

const at = second => new Date(second * 1000).toISOString();

test('the visible session survives rollover and a late update cannot revive the old native segment', () => {
  const model = { routeId: 'primary', provider: 'local', model: 'test', protocol: 'messages' };
  const first = { id: 'first', createdAt: at(1), sessionId: 'old', sessionStartedAt: at(2), updatedAt: at(9), model };
  const next = { id: 'next', createdAt: at(3), sessionId: 'new', attemptCreatedAt: at(4), updatedAt: at(5), model };
  const records = [next, first];
  assert.equal(workerSessionId(records), 'first');
  assert.equal(workerSessionId([{ ...next, workerSessionId: 'stable' }, first]), 'stable');
  assert.equal(resumeSessionId({ model }, records), 'new');
  assert.equal(resumeSessionId({ model: { ...model, routeId: 'other' } }, records), undefined);
  assert.equal(resumeSessionId({ ...first, attemptKind: 'legacy' }, records), 'old');

  const rolled = sessionFields({ ...next, archivedSessionIds: ['old', 'new'] }, 'active');
  assert.deepEqual(rolled.archivedSessionIds, ['old', 'new']);
  assert.deepEqual([...unsharedSessionIds([rolled], [{ archivedSessionIds: ['NEW'], sessionId: 'OLD' }])], ['active']);
});

test('a shared prompt appears once without its retry and tied tool and reply IDs stay local to their segment', async () => {
  const reads = [];
  const task = {
    id: 'input', origin: 'direct', prompt: 'question', sessionId: 'active', archivedSessionIds: ['old', 'old'],
    chatInputs: [{ id: 'input', text: 'question', at: at(1), state: 'queued' }], recovery: { attemptId: 'retry' },
    gatewayReasoning: [{ sessionId: 'active', rows: [{ id: 'assistant:id', reasoning: 'current', at: at(2) }] }],
    activity: [{ id: 'call', tool: 'Read', startedAt: at(2), state: 'running' }],
  };
  const rows = await readWorkerEntries([task], {
    async readTranscript({ sessionId }) {
      reads.push(sessionId);
      return [
        { id: 'user:input', type: 'user', at: at(1), text: 'SDK prompt' },
        { id: 'user:retry', type: 'user', at: at(1), text: 'internal retry' },
        { id: 'tool:call', type: 'tool', tool: 'Read', at: at(2), state: 'completed', finishedAt: at(3) },
        { id: 'assistant:id', type: 'assistant', at: at(2), text: sessionId },
      ];
    },
  });
  assert.deepEqual(reads, ['old', 'active']);
  assert.deepEqual(rows.map(row => row.id), ['user:input', 'tool:call:old', 'assistant:id:old', 'tool:call:active', 'assistant:id:active']);
  assert.equal(rows[0].text, 'question');
  assert.equal(rows[0].state, 'accepted');
  assert.equal(rows[2].reasoning, undefined);
  assert.equal(rows[3].state, 'completed');
  assert.equal(rows[4].reasoning, 'current');
});

test('steered inputs keep admission order when only the last one is in the native transcript', async () => {
  const input = { id: 'first', text: 'question', state: 'accepted', at: at(1) };
  const steer = { steered: true, steeredAfter: input.id, admittedAt: at(5), state: 'accepted' };
  const task = { id: input.id, origin: 'direct', sessionId: 's', prompt: input.text, chatInputs: [
    input, { ...steer, id: 'second', text: 'add', at: at(2) }, { ...steer, id: 'third', text: 'change', at: at(3) },
  ] };
  const rows = await readWorkerEntries([task], { readTranscript: async () => [
    { id: 'user:third', type: 'user', text: 'change', at: at(5) },
    { id: 'assistant:id', type: 'assistant', text: 'working', at: at(4) },
  ] });
  assert.deepEqual(rows.map(row => row.id), ['user:first', 'assistant:id:s', 'user:second', 'user:third']);
  assert.deepEqual(rows.slice(-2).map(row => [row.at, row.submittedAt]), [[at(5), at(2)], [at(5), at(3)]]);
});

test('a transcript read snapshots live output and never shortens cached text or reasoning with stale deltas', async () => {
  const live = { id: 'input', origin: 'direct', sessionId: 's', prompt: 'question', createdAt: at(1), status: 'running',
    chatInputs: [{ id: 'input', text: 'question', at: at(1), state: 'accepted' }] };
  const saved = Object.freeze({ id: 'assistant:a', type: 'assistant', at: at(2), text: 'answer', reasoning: 'details' });
  const partial = { ...saved, at: at(3), text: 'ans', partial: true, reasoning: 'det', reasoningPartial: true };
  const runtime = { entries: new Map([[partial.id, partial]]) };
  const read = view => readWorkerEntries([live], {
    live, runtime, view,
    async readTranscript() {
      runtime.entries.set(partial.id, { ...partial, text: 'answer extended', reasoning: 'details extended' });
      return [saved];
    },
  });
  const [, first] = await read('chat');
  assert.deepEqual(first, { ...saved, id: 'assistant:a:s', partial: false, reasoningPartial: false });
  const [, next] = await read('chat');
  assert.equal(next.text, 'answer extended');
  assert.equal(next.reasoning, 'details extended');
  assert.equal(next.at, saved.at);
  assert.equal(next.partial, true);
  for (const view of ['memory', 'source']) {
    const [, answer] = await read(view);
    assert.deepEqual(answer, { ...saved, id: 'assistant:a:s' });
  }
});

test('successive continuations settle the original input and invalid recovery chains fail closed', () => {
  const original = { id: 'a', origin: 'direct', status: 'interrupted', chatInputs: [{ id: 'a' }] };
  const retry = { id: 'b', origin: 'direct', status: 'failed', chatInputs: [{ id: 'b', resumeFrom: 'a' }] };
  const done = { id: 'c', origin: 'direct', status: 'completed', chatInputs: [{ id: 'c', resumeFrom: 'b' }],
    turnMetrics: [{ inputIds: ['c'], assistantId: 'assistant:final:s', settledAt: at(5) }] };
  assert.deepEqual(interruptedAttempts([retry, original], 'b'), [original, retry]);
  assert.throws(() => interruptedAttempts([retry], 'b'), { status: 409 });
  assert.throws(() => interruptedAttempts([retry, { ...original, chatInputs: [{ resumeFrom: 'b' }] }], 'b'), { status: 409 });

  const question = { id: 'user:a', type: 'user', text: 'question', at: at(1) };
  const answer = { id: 'assistant:final:s', type: 'assistant', text: 'done', at: at(4) };
  const pending = { id: 'next', origin: 'direct', status: 'running', attemptCreatedAt: at(6) };
  const memory = projectMemoryHistory([original, retry, done, pending], [
    question, { ...answer, id: 'assistant:intermediate:s', at: at(3) }, answer,
    { ...question, id: 'user:next', at: at(6) },
  ]);
  assert.equal(memory.complete, false);
  assert.deepEqual(memory.entries, [question, answer]);
  assert.deepEqual(memory.turns.map(turn => [turn.id, turn.settledAt, turn.entries]), [['user:a', at(5), [question, answer]]]);
});

test('branch snapshots strip internal fields and apply the serialized byte limit only through the selected answer', () => {
  const answer = { id: 'assistant:id:s', type: 'assistant', text: 'reply', at: at(1) };
  const first = { ...answer, reasoning: 'internal', partial: false, taskId: 'task' };
  const oversized = { ...answer, id: 'assistant:next:s', text: '界'.repeat(1_400_000), at: at(2) };
  const rows = snapshotHistory([], [first, oversized], answer.id);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [answer]);
  assert.throws(() => snapshotHistory([], [first, oversized]), { status: 409 });
  assert.throws(() => snapshotHistory([], []), { status: 409 });
});
