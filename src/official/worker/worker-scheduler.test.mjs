import test from 'node:test';
import assert from 'node:assert/strict';
import { conflictsWithRun, pendingRecovery, waitingFollowUp } from '../generated/worker/worker-scheduler.js';
import { projectWorkerId } from './worker-session.mjs';

test('workspace serialization only allows distinct project conversations to overlap in one directory', () => {
  const running = { workspace: 'C:/work', conversationId: 'original', projectChat: true };
  const chat = { workspace: 'C:/work/.', workerId: projectWorkerId, conversationId: 'other' };
  assert.equal(conflictsWithRun(chat, running), false);
  assert.equal(conflictsWithRun({ ...chat, conversationId: 'original' }, running), true);
  assert.equal(conflictsWithRun({ ...chat, workerId: 'expert' }, running), true);
  assert.equal(conflictsWithRun(chat, { ...running, projectChat: false }), true);
  assert.equal(conflictsWithRun({ ...chat, workspace: 'C:/elsewhere', workerId: 'expert' }, running), false);
});

test('restart only claims an untouched first attempt within the inclusive retry window', () => {
  const now = Date.parse('2026-12-24T00:00:00Z');
  const task = { id: 'm', workerId: projectWorkerId, origin: 'direct', chatInputs: [{ id: 'm', fromProjectComposer: true }] };
  const recovery = { attempt: 1, resumeFrom: 'm', retryAt: new Date(now).toISOString() };
  for (const ms of [-120001, -120000, 0, 10000, 10001]) {
    assert.equal(pendingRecovery({ ...task, recovery: { ...recovery, retryAt: new Date(now + ms).toISOString() } }, now),
      ms >= -120000 && ms <= 10000);
  }
  for (const change of [{ retryAt: 'bad' }, { startedAt: recovery.retryAt }, { attempt: 2 }, { resumeFrom: 'other' }]) {
    assert.equal(pendingRecovery({ ...task, recovery: { ...recovery, ...change } }, now), false);
  }
  for (const change of [{ activity: [{}] }, { turnMetrics: [{ fileChanges: {} }] }, { result: 'done' },
    { fileApprovals: [{}] }, { chatInputs: [...task.chatInputs, { id: 'extra' }] }]) {
    assert.equal(pendingRecovery({ ...task, recovery, ...change }, now), false);
  }
});

test('only unsent queued follow-ups are eligible for continuation', () => {
  const input = { state: 'queued', followUpRequestId: 'r' };
  assert.equal(waitingFollowUp(input), true);
  assert.equal(waitingFollowUp({ ...input, sentAt: '2026-12-24T00:00:00Z' }), false);
  assert.equal(waitingFollowUp({ ...input, state: 'not-delivered' }), false);
  assert.equal(waitingFollowUp({ state: 'queued' }), false);
});
