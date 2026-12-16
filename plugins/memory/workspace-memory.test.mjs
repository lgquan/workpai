import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isDirectProjectChat, projectChatEvent } from '../../src/official/project-chat.mjs';
import { searchTokens } from '../../src/official/search-text.mjs';
import { handleWorkspaceMemory } from './api.mjs';
import { createWorkspaceMemory } from './index.mjs';
import { openMemoryStore } from './store.mjs';

test('legacy enabled workspace preferences migrate to its existing sessions only', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-memory-migration-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  let store = openMemoryStore(dataRoot, searchTokens, []);
  store.close();
  const db = new DatabaseSync(join(dataRoot, 'memory', 'workspace.sqlite'));
  db.exec("INSERT INTO memory_preferences VALUES ('work', 1); DELETE FROM memory_preference_migrations;");
  db.close();

  store = openMemoryStore(dataRoot, searchTokens, [{ id: 'work', sessionIds: ['main', 'tree'] }]);
  assert.equal(store.enabled('work', 'main'), true);
  assert.equal(store.enabled('work', 'tree'), true);
  assert.equal(store.enabled('work', 'new-session'), false);
  assert.equal(store.shared('work', 'main'), true);
  store.setShared('work', 'tree', false);
  store.close();

  store = openMemoryStore(dataRoot, searchTokens, [{ id: 'work', sessionIds: ['main', 'tree'] }]);
  assert.equal(store.shared('work', 'main'), true);
  assert.equal(store.shared('work', 'tree'), false);
  store.close();
});

test('legacy confirmed decisions migrate with workspace-shared visibility', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-memory-decision-scope-migration-'));
  await mkdir(join(dataRoot, 'memory'));
  const dbPath = join(dataRoot, 'memory', 'workspace.sqlite');
  const oldDb = new DatabaseSync(dbPath);
  oldDb.exec(`CREATE TABLE memory_decisions (
    workspace_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL,
    body TEXT NOT NULL, state TEXT NOT NULL, recorded_at TEXT NOT NULL, source_refs TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id, revision)
  );
  INSERT INTO memory_decisions VALUES ('work', 'decision-a', 1, '决定', '内容', 'active', '2026-12-08T10:00:00Z',
    '[{"conversationId":"main","messageId":"user:1"}]');`);
  oldDb.close();

  const store = openMemoryStore(dataRoot, searchTokens, [{ id: 'work', sessionIds: ['main'] }]);
  t.after(() => { store.close(); return rm(dataRoot, { recursive: true, force: true }); });
  const [record] = store.decisionVersions('work');
  assert.equal(record.scopeConversationId, null);
  assert.equal(store.shared('work', 'main'), true);
});

test('memory settings persist the organizer model and only preset sessions initialized afterward', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-memory-settings-'));
  const work = join(dataRoot, 'work');
  const workspace = { id: 'work', path: work, sessionIds: ['existing'] };
  const model = { provider: 'provider-a', model: 'memory-model' };
  const options = {
    tokenize: searchTokens,
    workspaceRegistry: { get: id => id === 'work' ? workspace : undefined, list: () => [workspace] },
    sessionQuery: { async observeSession() { return { header: { cwd: work }, events: [], inheritedEventCount: 0, [Symbol.dispose]() {} }; } },
    isProjectSession: () => true,
    readHistory: () => ({ entries: [], complete: true }),
    validateOrganizerModel: async selection => assert.deepEqual(selection, model),
    listOrganizerModels: async () => [{ provider: model.provider, providerLabel: '供应商 A', model: model.model, label: '记忆模型' }],
  };
  let memory = createWorkspaceMemory(dataRoot, options);
  t.after(async () => { memory.close(); await rm(dataRoot, { recursive: true, force: true }); });
  assert.deepEqual(memory.settings(), { organizerModel: null, defaultEnabled: false, defaultShared: true });
  assert.equal(memory.status('work', 'existing').enabled, false);
  assert.equal(memory.status('work', 'existing').shared, true);
  const settingsPath = '/api/workpai-memory/settings';
  const read = await handleWorkspaceMemory(memory, new Request(`dsh-app://app${settingsPath}`, {
    method: 'POST', headers: { 'x-workpai-memory': '1' }, body: JSON.stringify({ operation: 'read' }),
  }), settingsPath, () => { throw new Error('global settings must not require a project session'); }, { warn: assert.fail }, () => {});
  assert.deepEqual(await read.json(), { organizerModel: null, defaultEnabled: false, defaultShared: true,
    models: [{ provider: model.provider, providerLabel: '供应商 A', model: model.model, label: '记忆模型' }] });
  const update = await handleWorkspaceMemory(memory, new Request(`dsh-app://app${settingsPath}`, {
    method: 'POST', headers: { 'x-workpai-memory': '1' },
    body: JSON.stringify({ operation: 'update', organizerModel: model, defaultEnabled: true, defaultShared: false }),
  }), settingsPath, () => true, { warn: assert.fail }, () => {});
  assert.equal(update.status, 200);
  assert.deepEqual(await update.json(), { organizerModel: model, defaultEnabled: true, defaultShared: false });

  workspace.sessionIds.push('new-session');
  assert.equal(memory.initializeSession('new-session'), true);
  assert.equal(memory.status('work', 'new-session').enabled, true);
  assert.equal(memory.status('work', 'new-session').shared, false);
  assert.equal(memory.status('work', 'existing').enabled, false);
  assert.equal(memory.status('work', 'existing').shared, true);
  memory.close();

  memory = createWorkspaceMemory(dataRoot, options);
  assert.deepEqual(memory.settings(), { organizerModel: model, defaultEnabled: true, defaultShared: false });
  assert.equal(memory.status('work', 'new-session').enabled, true);
  assert.equal(memory.status('work', 'new-session').shared, false);
  assert.equal(memory.status('work', 'existing').shared, true);
  assert.deepEqual(await memory.settingsModels(), [{ provider: model.provider, providerLabel: '供应商 A', model: model.model, label: '记忆模型' }]);
});

test('workspace memory keeps stable source references and version history under the registered workspace', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-memory-'));
  const work = join(dataRoot, 'work');
  const other = join(dataRoot, 'other');
  const worktree = join(dataRoot, 'trees', 'separate');
  const workspaces = new Map([
    ['work', { id: 'work', path: work, sessionIds: ['main', 'tree', 'legacy', 'subagent', 'wrong'] }],
    ['other', { id: 'other', path: other, sessionIds: ['elsewhere'] }],
  ]);
  const archived = [];
  const directChat = { type: projectChatEvent, data: { version: 2 } };
  const rows = new Map([
    ['main', [{ id: 'user:first', type: 'user', text: '按 360px 做移动端验收。', at: '2026-12-07T22:00:00Z' }]],
    ['tree', [
      { id: 'user:inherited', type: 'user', inherited: true, text: '按 360px 做移动端验收。', at: '2026-12-07T22:00:00Z' },
      { id: 'user:next', type: 'user', text: '标准改为 390px，修复 src/mobile.css 的 E_LAYOUT-42。', at: '2026-12-07T22:01:00Z' },
      { id: 'assistant:partial', type: 'assistant', partial: true, text: 'PARTIAL_ONLY', at: '2026-12-07T22:01:01Z' },
    ]],
    ['elsewhere', [{ id: 'user:first', type: 'user', text: '390px OTHER_PROJECT', at: '2026-12-07T22:00:00Z' }]],
  ]);
  const options = {
    tokenize: searchTokens, isProjectSession: isDirectProjectChat,
    workspaceRegistry: { get: id => workspaces.get(id), list: () => [...workspaces.values()], archivedSessionIds: archived },
    sessionQuery: { async observeSession(id) {
      return { header: { cwd: ['elsewhere', 'wrong'].includes(id) ? other : work,
        ...(id === 'subagent' && { origin: 'subagent' }) },
      events: [directChat], inheritedEventCount: id === 'legacy' ? 1 : 0, [Symbol.dispose]() {} };
    } },
    async readHistory(id, cwd) {
      assert.equal(cwd, id === 'elsewhere' ? other : work);
      if (id === 'tree') assert.notEqual(cwd, worktree);
      assert.ok(rows.has(id));
      return { entries: rows.get(id), complete: true };
    },
  };
  let memory = createWorkspaceMemory(dataRoot, options);
  t.after(async () => { memory.close(); await rm(dataRoot, { recursive: true, force: true }); });
  await memory.refresh('work');
  await memory.refresh('other');
  assert.equal((await memory.refresh('work')).changed, 0);
  assert.deepEqual(memory.search('work', '360px').map(row => row.conversationId), ['main']);
  assert.deepEqual(memory.search('work', '390px').map(row => row.conversationId), ['tree']);
  assert.equal(memory.search('work', 'src/mobile.css')[0].messageId, 'user:next');
  assert.equal(memory.search('work', '移动验收')[0].messageId, 'user:first');
  assert.equal(memory.search('work', 'PARTIAL_ONLY').length, 0);

  const original = { conversationId: 'main', messageId: 'user:first' };
  const newer = { conversationId: 'tree', messageId: 'user:next' };
  function request(action, body, headers = {}) {
    const path = `/api/workpai-memory/${action}`;
    return handleWorkspaceMemory(memory, new Request(`dsh-app://app${path}`, {
      method: 'POST', headers: { 'x-workpai-memory': '1', ...headers }, body: JSON.stringify(body),
    }), path, id => rows.has(id), { warn: assert.fail }, (workspace, source) => ({ workspaceId: workspace.id, source }));
  }
  assert.equal((await request('status', { sessionId: 'main' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await request('status', { sessionId: 'legacy' })).status, 404);
  assert.equal((await request('preferences', { sessionId: 'main', enabled: true, workspaceId: 'other' })).status, 400);
  assert.equal((await (await request('status', { sessionId: 'main' })).json()).enabled, false);
  assert.equal((await request('preferences', { sessionId: 'main', enabled: true })).status, 200);
  assert.equal((await (await request('status', { sessionId: 'tree' })).json()).enabled, false);
  assert.equal((await request('preferences', { sessionId: 'tree', enabled: true })).status, 200);
  assert.equal((await (await request('status', { sessionId: 'main' })).json()).enabled, true);
  assert.equal((await (await request('status', { sessionId: 'elsewhere' })).json()).enabled, false);
  assert.equal((await (await request('original', { sessionId: 'elsewhere', source: newer })).json()).original, null);
  assert.equal((await request('locate', { sessionId: 'elsewhere', source: newer })).status, 404);
  assert.equal((await request('locate', { sessionId: 'main', source: newer })).status, 404);
  const first = await memory.writeDecision('work', { title: '移动端验收', body: '360px', sourceRefs: [original] });
  const update = { id: first.id, expectedRevision: 1, title: first.title, body: '390px', sourceRefs: [newer] };
  await assert.rejects(memory.writeDecision('other', update), { status: 409 });
  await memory.writeDecision('work', update);
  await assert.rejects(memory.writeDecision('work', update), { status: 409 });
  assert.deepEqual(memory.decisions('work').map(row => row.body), ['390px']);
  memory.close();

  const db = new DatabaseSync(join(dataRoot, 'memory', 'workspace.sqlite'));
  db.exec('DELETE FROM memory_chunks; DELETE FROM memory_sources; DELETE FROM memory_index_progress;');
  db.close();
  memory = createWorkspaceMemory(dataRoot, options);
  assert.equal((await (await request('status', { sessionId: 'tree' })).json()).enabled, true);
  assert.equal((await (await request('status', { sessionId: 'main' })).json()).enabled, true);
  await memory.refresh('work');
  assert.equal(memory.search('work', '390px')[0].messageId, 'user:next');
  assert.equal((await memory.readOriginal('work', newer)).id, 'user:next');
  assert.deepEqual(memory.decisionHistory('work', first.id).map(row => row.body), ['390px', '360px']);
  assert.deepEqual((await (await request('search', { sessionId: 'tree', query: '移动端验收' })).json()).decisions.map(row => row.body), ['390px']);
  assert.deepEqual((await (await request('search', { sessionId: 'elsewhere', query: '移动端验收' })).json()).decisions, []);
  assert.equal((await request('delete', { sessionId: 'tree', id: first.id, revision: 1 })).status, 409);
  assert.equal((await request('delete', { sessionId: 'elsewhere', id: first.id, revision: 2 })).status, 404);
  assert.equal((await request('preferences', { sessionId: 'tree', enabled: false })).status, 200);
  assert.deepEqual((await (await request('list', { sessionId: 'main' })).json()).decisions, []);
  const disposable = (await (await request('save', { sessionId: 'tree', decision: {
    title: '删除测试', body: '清理历史版本', sourceRefs: [newer],
  } })).json()).record;
  assert.equal((await request('delete', { sessionId: 'main', id: disposable.id, revision: 1 })).status, 404);
  assert.equal((await request('delete', { sessionId: 'tree', id: disposable.id, revision: 1 })).status, 200);
  assert.deepEqual((await (await request('history', { sessionId: 'tree', id: disposable.id })).json()).versions, []);

  archived.push('tree');
  assert.equal(memory.search('work', '390px').length, 1);
  assert.match((await memory.readOriginal('work', newer)).text, /390px/u);
  assert.equal((await request('locate', { sessionId: 'tree', source: newer })).status, 200);
  archived.pop();
  assert.equal(memory.search('work', '390px').length, 1);
  workspaces.get('work').sessionIds = ['main'];
  memory.forgetConversation('tree');
  workspaces.get('work').sessionIds.push('tree');
  assert.equal(memory.search('work', '390px').length, 0);
  workspaces.get('work').sessionIds.pop();
  await memory.writeDecision('work', { id: first.id, expectedRevision: 2, state: 'revoked', sourceRefs: [original] });
  assert.deepEqual(memory.decisions('work'), []);
  workspaces.delete('work');
  memory.reconcileWorkspaces();
  workspaces.set('work', { id: 'work', path: work, sessionIds: ['main'] });
  assert.deepEqual(memory.decisionHistory('work', first.id), []);
  assert.equal(memory.search('work', '360px').length, 0);
});

test('private conversation memory stays usable in its chat and is hidden from workspace readers', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-memory-sharing-'));
  const work = join(dataRoot, 'work');
  const workspaces = new Map([['work', { id: 'work', path: work, sessionIds: ['main', 'private'] }]]);
  const directChat = { type: projectChatEvent, data: { version: 2 } };
  const rows = new Map([
    ['main', [{ id: 'user:main', type: 'user', text: '共享会话内容', at: '2026-12-08T10:00:00Z' }]],
    ['private', [{ id: 'user:private', type: 'user', text: 'PRIVATE_SIGNAL 不共享的个人内容', at: '2026-12-08T10:01:00Z' }]],
  ]);
  const options = {
    tokenize: searchTokens, isProjectSession: async id => rows.has(id),
    workspaceRegistry: { get: id => workspaces.get(id), list: () => [...workspaces.values()] },
    sessionQuery: { async observeSession(id) {
      return { header: { cwd: work }, events: [directChat], inheritedEventCount: 0, [Symbol.dispose]() {} };
    } },
    async readHistory(id) { return { entries: rows.get(id), complete: true }; },
  };
  const memory = createWorkspaceMemory(dataRoot, options);
  t.after(async () => { memory.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const request = (action, body) => {
    const path = `/api/workpai-memory/${action}`;
    return handleWorkspaceMemory(memory, new Request(`dsh-app://app${path}`, {
      method: 'POST', headers: { 'x-workpai-memory': '1' }, body: JSON.stringify(body),
    }), path, id => rows.has(id), { warn: assert.fail }, (workspace, source) => ({ workspaceId: workspace.id, source }));
  };
  await memory.refresh('work');
  assert.equal(memory.status('work', 'private').shared, true);
  const source = { conversationId: 'private', messageId: 'user:private' };
  const sharedSource = { conversationId: 'main', messageId: 'user:main' };
  const sharedRecord = await memory.writeDecision('work', { title: '工作区决定', body: 'SHARED_VALUE', sourceRefs: [sharedSource] }, undefined, 'main');
  const privateRecord = await memory.writeDecision('work', {
    title: '私有决定', body: 'PRIVATE_SIGNAL', sourceRefs: [sharedSource],
  }, undefined, 'private');
  await memory.writeDecision('work', { id: sharedRecord.id, expectedRevision: 1, title: sharedRecord.title,
    body: 'PRIVATE_OVERRIDE', sourceRefs: [sharedSource] }, undefined, 'private');

  const turnedOff = await request('sharing', { sessionId: 'private', shared: false });
  assert.equal(turnedOff.status, 200);
  assert.equal((await turnedOff.json()).shared, false);
  assert.equal((await request('original', { sessionId: 'main', source }).then(response => response.json())).original, null);
  assert.equal((await request('locate', { sessionId: 'main', source })).status, 404);
  assert.equal((await memory.lookup('work', 'PRIVATE_SIGNAL', undefined, 'main')).messages.length, 0);
  assert.equal((await memory.lookup('work', 'PRIVATE_SIGNAL', undefined, 'main')).decisions.length, 0);
  assert.deepEqual((await memory.lookup('work', 'PRIVATE_OVERRIDE', undefined, 'main')).decisions, []);
  assert.deepEqual((await memory.lookup('work', 'SHARED_VALUE', undefined, 'main')).decisions.map(item => [item.id, item.revision, item.body]), [[sharedRecord.id, 1, 'SHARED_VALUE']]);
  assert.deepEqual((await request('list', { sessionId: 'main' }).then(response => response.json())).decisions.map(item => item.id), [sharedRecord.id]);
  const privateSearch = await request('search', { sessionId: 'main', query: 'PRIVATE_SIGNAL' });
  assert.equal(privateSearch.status, 200, await privateSearch.clone().text());
  assert.deepEqual((await privateSearch.json()).decisions, []);
  assert.equal((await request('original', { sessionId: 'main', source }).then(response => response.json())).original, null);
  assert.equal((await memory.lookup('work', 'PRIVATE_SIGNAL', undefined, 'private')).messages.length, 1);
  assert.deepEqual((await memory.lookup('work', 'PRIVATE_SIGNAL', undefined, 'private')).decisions.map(item => item.id), [privateRecord.id]);
  assert.deepEqual((await memory.lookup('work', 'PRIVATE_OVERRIDE', undefined, 'private')).decisions.map(item => [item.id, item.revision]), [[sharedRecord.id, 2]]);
  assert.deepEqual((await request('history', { sessionId: 'main', id: privateRecord.id }).then(response => response.json())).versions, []);
  assert.deepEqual((await request('list', { sessionId: 'private' }).then(response => response.json())).decisions.map(item => item.id).sort(), [privateRecord.id, sharedRecord.id].sort());
  assert.deepEqual((await request('history', { sessionId: 'private', id: sharedRecord.id }).then(response => response.json())).versions.map(item => item.revision), [2]);
  await assert.rejects(memory.writeDecision('work', { title: '越权引用', body: '不应保存', sourceRefs: [source] }, undefined, 'main'), { status: 403 });

  const turnedOn = await request('sharing', { sessionId: 'private', shared: true });
  assert.equal(turnedOn.status, 200);
  assert.equal((await memory.lookup('work', 'PRIVATE_SIGNAL', undefined, 'main')).messages.length, 1);
  assert.deepEqual((await memory.lookup('work', 'PRIVATE_SIGNAL', undefined, 'main')).decisions.map(item => item.id), [privateRecord.id]);
  assert.deepEqual((await memory.lookup('work', 'PRIVATE_OVERRIDE', undefined, 'main')).decisions.map(item => [item.id, item.revision]), [[sharedRecord.id, 2]]);

  await memory.setShared('work', 'private', false);
  workspaces.get('work').sessionIds = ['main'];
  memory.forgetConversation('private');
  assert.deepEqual(memory.decisions('work').map(item => [item.id, item.revision, item.body]), [[sharedRecord.id, 1, 'SHARED_VALUE']],
    JSON.stringify({ versions: memory.decisionHistory('work', sharedRecord.id), decisions: memory.decisions('work') }));
});
