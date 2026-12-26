import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSpeechTags } from 'voice/call-text';
import { createWorkerCompletions } from './generated/worker-completion.js';

function fixture(projectRun = () => undefined) {
  const notices = [];
  const ctx = {
    workspaceRegistry: {
      list: () => [{ sessionIds: ['session-main', 'session-chat'] }],
      archivedSessionIds: [],
    },
    sessions: { get: id => id === 'session-main' ? { snapshotEvents: () => [
      { type: 'session/title', data: { title: '旧标题' } },
      { type: 'session/title', data: { title: '整理月报' } },
    ] } : { snapshotEvents: () => [] } },
  };
  return { ...createWorkerCompletions(ctx, notice => notices.push(notice), { projectRun, parseSpeechTags }), ctx, notices };
}

const submit = (runId, desktop = true) => ({ type: 'submitted', runId, desktop, directory: 'work' });
const done = runId => ({ type: 'completed', runId, messageId: 'reply-' + runId });

test('no alerts for delegated, failed, cancelled, archived, deleted or replayed turns', () => {
  const { changed, notices, ctx } = fixture();
  changed('session-chat', false, done('replay'));
  changed('session-chat', true, submit('delegated', false));
  changed('session-chat', false, done('delegated'));
  for (const id of ['failed', 'cancelled']) {
    changed('session-chat', true, submit(id));
    changed('session-chat', false);
    changed('session-chat', false, done(id));
  }
  ctx.workspaceRegistry.archivedSessionIds.push('session-main');
  for (const id of ['session-main', 'session-deleted']) {
    changed(id, true, submit(id));
    changed(id, false, done(id));
  }
  assert.deepEqual(notices, []);
  changed('session-chat', true, submit('temporary'));
  changed('session-chat', false, done('temporary'));
  assert.deepEqual(notices, [{ conversationId: 'session-chat' }]);
});

test('a completed desktop turn produces one notice for its original conversation, including when queued', () => {
  const { changed, notices } = fixture();
  changed('session-main', true, submit('a'));
  changed('session-main', true, submit('b'));
  changed('session-main', true);
  assert.deepEqual(notices, []);
  changed('session-main', true, done('a'));
  changed('session-main', true, done('a'));
  changed('session-main', false, done('b'));
  assert.deepEqual(notices, [
    { conversationId: 'session-main', title: '整理月报' },
    { conversationId: 'session-main', title: '整理月报' },
  ]);
});

test('an unloaded conversation still shows its saved title and preview, unless archived during lookup', async () => {
  const { changed, notices, ctx, handled } = fixture(() => ({ status: 'completed', reply: '更新成功。' }));
  ctx.sessions.get = () => undefined;
  ctx.sessionQuery = { async observeSession() {
    return { events: [{ type: 'session/title', data: { title: '操作指南' } }], [Symbol.dispose]() {} };
  } };
  changed('session-chat', true, submit('a'));
  await changed('session-chat', false, done('a'));
  assert.deepEqual(notices, [{ conversationId: 'session-chat', title: '操作指南', preview: '更新成功。' }]);
  changed('session-chat', true, submit('b'));
  const delivery = changed('session-chat', false, done('b'));
  assert.equal(handled('b'), true);
  ctx.workspaceRegistry.archivedSessionIds.push('session-chat');
  await delivery;
  assert.equal(notices.length, 1);
});

test('notification details are bounded without splitting Unicode and use no other fields when a reply is missing', async () => {
  const { changed, notices, ctx } = fixture((_directory, _id, runId) => {
    if (runId === 'gone') throw new Error('removed');
    if (runId === 'empty') return { status: 'completed', reply: '  [excited]\n\n', prompt: 'private' };
    return { status: 'completed', reply: '😀'.repeat(200) };
  });
  ctx.sessions.get = () => ({ snapshotEvents: () => [
    { type: 'session/title', data: { title: '📁'.repeat(80) } },
  ] });
  for (const id of ['long', 'empty', 'gone']) {
    await changed('session-main', true, submit(id));
    await changed('session-main', false, done(id));
  }
  const title = '📁'.repeat(64);
  assert.deepEqual(notices, [
    { conversationId: 'session-main', title, preview: '😀'.repeat(159) + '…' },
    { conversationId: 'session-main', title },
    { conversationId: 'session-main', title },
  ]);
});

test('only the matching successful turn suppresses an extra desktop toast from Marina', () => {
  const { changed, notices, handled } = fixture();
  changed('session-main', true, submit('a'));
  changed('session-chat', true, submit('b'));
  assert.equal(handled('a'), false);
  changed('session-main', false, done('a'));
  changed('session-chat', false);
  assert.equal(handled('a'), true);
  assert.equal(handled('b'), false);
  assert.equal(handled('delegated'), false);
  assert.deepEqual(notices, [{ conversationId: 'session-main', title: '整理月报' }]);
});

test('malformed receipts do not consume pending turns and a single sidebar title is eligible for display', () => {
  const { changed, notices, ctx } = fixture();
  ctx.sessions.get = () => ({ snapshotEvents: () => [
    { type: 'session/title', data: { title: '  审核\n报价单  ' } },
    { type: 'user/message', data: { text: 'private prompt' } },
  ] });
  changed('session-main', true, submit(''));
  changed('session-main', true, done(''));
  changed('session-main', true, submit('a'));
  changed('session-main', false, { type: 'completed', runId: 'a' });
  assert.deepEqual(notices, []);
  changed('session-main', false, done('a'));
  assert.deepEqual(notices, [{ conversationId: 'session-main', title: '审核 报价单' }]);
});
