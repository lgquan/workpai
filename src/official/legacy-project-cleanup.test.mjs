import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { globalRouterId } from '../../plugins/global-router/index.mjs';
import { retireLegacyProjectChats } from './legacy-project-cleanup.mjs';

test('project retirement removes the old roots and stale state once and preserves current and unrelated chats', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-retired-projects-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const marker = version => [{ type: 'plugin:workpai/project-chat', data: { version } }];
  const headers = ['old', 'old-v1', 'current', 'unrelated', globalRouterId].map(id => ({ id }));
  headers.push({ id: 'current-child', origin: 'subagent', parentSession: 'current' });
  const events = new Map([['old-v1', marker(1)], ['current', marker(2)]]);
  const ctx = {
    sessionPersistence: { list: async () => headers.map(header => ({ header })) },
    workspaceRegistry: { list: () => [{ sessionIds: ['old', 'current'], path: '/example' }] },
    sessionQuery: { readSession: async id => ({ events: events.get(id) ?? [] }) },
  };
  const expected = ['missing-old-log', 'old', 'old-v1'];
  const deleted = [];
  let cleared = 0;
  const workers = {
    legacyConversationIds: () => new Set(['missing-old-log', 'current', 'current-child', globalRouterId]),
    async stopLegacyWork(ids) { assert.deepEqual([...ids], expected); },
    async retireLegacyWork(ids) { assert.deepEqual([...ids], expected); },
  };
  const archive = { async deleteConfirmed(id) { deleted.push(id); } };
  const taskChats = { clearLegacyConversations() { cleared++; } };
  await retireLegacyProjectChats(ctx, workers, archive, taskChats, dataRoot);
  await retireLegacyProjectChats(ctx, workers, archive, taskChats, dataRoot);
  assert.deepEqual(deleted, expected);
  assert.equal(cleared, 1);
  assert.equal((await readFile(join(dataRoot, 'startup', 'legacy-project-chat-retired'), 'utf8')).trim(), '3');
});

test('an existing root completion marker moves without scanning legacy projects', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-startup-markers-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const legacy = join(dataRoot, 'legacy-project-chat-retired');
  await writeFile(legacy, '0\n');
  await retireLegacyProjectChats({}, undefined, undefined, undefined, dataRoot);
  await assert.rejects(access(legacy), { code: 'ENOENT' });
  assert.equal(await readFile(join(dataRoot, 'startup', 'legacy-project-chat-retired'), 'utf8'), '0\n');
});
