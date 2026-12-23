import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { createTestSession } from './test/session-fixture.mjs';
import {
  enableProjectChat, isDirectProjectChat, isProjectChat, projectChatEvent, reconcileProjectChatActivity, rememberProjectModel,
} from './project-chat.mjs';

function fixture({ events = [], origin, archived = false, registered = true, defaultModel } = {}) {
  const id = 'session-test';
  const session = createTestSession(id, events, { version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false,
    cwd: '/workspace', ...(origin && { origin, parentSession: 'session-parent' }) });
  const model = {
    current: () => session.snapshotEvents().findLast(event => event.type === 'model/selection')?.data ?? defaultModel,
    select: selection => session.append('model/selection', selection),
  };
  const agent = { session, model };
  const ctx = {
    sessionController: { resolveAgent: async () => ({ agent }) },
    workspaceRegistry: { archivedSessionIds: archived ? [id] : [] },
    sessions: { flush: async () => true },
  };
  return { ctx, id, session, agent, workers: { projectWorkerWorkspace: () => registered } };
}

test('only a new registered project session is enabled for Claude and its marker is written once', async () => {
  const { ctx, workers, id, session } = fixture();
  assert.equal(await enableProjectChat(ctx, workers, id), true);
  assert.equal(await enableProjectChat(ctx, workers, id), true);
  assert.equal(isDirectProjectChat(session), true);
  assert.equal(session.snapshotEvents().filter(event => event.type === projectChatEvent).length, 1);
  for (const options of [{ archived: true }, { registered: false }, { origin: 'subagent' }]) {
    const rejected = fixture(options);
    assert.equal(await enableProjectChat(rejected.ctx, rejected.workers, rejected.id), false);
    assert.equal(isProjectChat(rejected.session), false);
  }
});

test('a retired project marker cannot be promoted to the Claude conversation format', async () => {
  const { ctx, workers, id, session } = fixture({ events: [{ seq: 0, time: 0, type: projectChatEvent, ignorable: true, data: { version: 1 } }] });
  assert.equal(isProjectChat(session), true);
  assert.equal(await enableProjectChat(ctx, workers, id), false);
  assert.equal(isDirectProjectChat(session), false);
});

test('a new worktree chat publishes its execution root once and retains the original project identity', async () => {
  const { ctx, workers, id, session } = fixture();
  await enableProjectChat(ctx, workers, id, '/branch');
  await enableProjectChat(ctx, workers, id, '/branch');
  assert.equal(session.header.cwd, '/workspace');
  const moves = session.snapshotEvents().filter(event => event.type === 'workspace-root/change');
  assert.deepEqual(moves.map(event => event.data.cwd), ['/branch']);
});

test('an inherited project model is saved at creation and existing project chats recover their own last model once', async () => {
  const global = { provider: 'example', model: 'new-default' };
  const older = { provider: 'example', model: 'existing-worker', reasoningEffort: 'high' };
  const created = fixture({ defaultModel: global });
  await enableProjectChat(created.ctx, created.workers, created.id);
  assert.deepEqual(created.session.snapshotEvents().find(event => event.type === 'model/selection')?.data, global);
  const existing = fixture({ defaultModel: global });
  assert.equal(rememberProjectModel(existing.agent, () => older), true);
  assert.deepEqual(existing.agent.model.current(), older);
  existing.agent.model.select(global);
  assert.equal(rememberProjectModel(existing.agent, () => assert.fail('Do not restore over an explicit selection')), false);
  assert.deepEqual(existing.agent.model.current(), global);
  assert.equal(rememberProjectModel(fixture().agent), false);
});

test('session-list reconciliation refreshes and reorders registered project chats', () => {
  const items = [
    { sessionId: 'older', updatedAt: 10 },
    { sessionId: 'newer', updatedAt: 10 },
    { sessionId: 'unrelated', updatedAt: 50 },
    { sessionId: 'archived', updatedAt: 10 },
  ];
  const workspaces = [{ path: '/work', sessionIds: ['older', 'newer', 'archived'] }];
  const activity = new Map([['older', 300], ['newer', 700], ['archived', 900]]);

  const changed = reconcileProjectChatActivity(items, workspaces, ['archived'], id => activity.get(id));

  assert.equal(changed, true);
  assert.deepEqual(items.map(item => [item.sessionId, item.updatedAt]), [
    ['newer', 700], ['older', 300], ['unrelated', 50], ['archived', 10],
  ]);
});

test('session-list reconciliation leaves current timestamps alone', () => {
  const items = [{ sessionId: 'current', updatedAt: 700 }];
  const workspaces = [{ path: '/work', sessionIds: ['current'] }];

  const changed = reconcileProjectChatActivity(items, workspaces, [], () => 300);

  assert.equal(changed, false);
  assert.deepEqual(items, [{ sessionId: 'current', updatedAt: 700 }]);
});
