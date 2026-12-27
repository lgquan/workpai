import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { serveProjectChanges } from './generated/project-changes-route.js';

function setup() {
  const root = resolve('repo');
  const tree = resolve('worktree');
  const workspace = { id: 'w', path: root, sessionIds: ['s'] };
  const chat = { version: 2 };
  const scope = { workspaceRoot: root };
  const recorded = [];
  const ctx = {
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    typert: { lookups: { get: () => ({ resolve: async () => scope }) } },
    sessions: { get: () => ({ snapshotEvents: () => [{ type: 'plugin:workpai/project-chat', data: chat }] }) },
  };
  const projects = { isStandalone: () => false };
  const trees = { executionDirectory: async () => root, has: () => false };
  const query = async (_request, value) => { recorded.push(value); return Response.json({ available: true }); };
  const request = (params = 'sessionId=s', options, operation = 'summary') => serveProjectChanges(
    new Request('https://localhost/api/workspace/changes/' + operation + '?' + params, options),
    ctx, projects, trees, query);
  return { request, ctx, projects, trees, recorded, root, tree, chat, scope };
}

test('all three Git queries accept only one optional, predefined comparison range', async () => {
  const { request, recorded } = setup();
  for (const [operation, fields] of [['summary', ''], ['files', '&revision=r'], ['diff', '&revision=r&fileId=f']]) {
    const query = extra => request('sessionId=s' + fields + extra, undefined, operation);
    for (const suffix of ['', '&range=all', '&range=uncommitted']) assert.equal((await query(suffix)).status, 200);
    for (const suffix of ['&range=', '&range=HEAD', '&range=all&range=all', '&range=all&base=origin/main']) {
      assert.equal((await query(suffix)).status, 400);
    }
  }
  assert.equal(recorded.length, 9);
});

test('Git reads require a registered, active main chat, never a caller-provided root', async () => {
  const { request, ctx, projects, recorded, root, chat } = setup();
  assert.equal((await request()).status, 200);
  assert.equal(recorded[0].directory, root);
  assert.equal(recorded[0].projectDirectory, undefined);
  assert.equal((await request('sessionId=s&directory=elsewhere')).status, 400);
  assert.equal((await request('sessionId=s&sessionId=other')).status, 400);
  assert.equal((await request(undefined, { method: 'POST' })).status, 405);
  assert.equal((await request(undefined, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await request('sessionId=other')).status, 404);
  ctx.workspaceRegistry.archivedSessionIds.push('s');
  assert.equal((await request()).status, 404);
  ctx.workspaceRegistry.archivedSessionIds.pop();
  projects.isStandalone = () => true;
  assert.equal((await request()).status, 404);
  projects.isStandalone = () => false;
  chat.version = 1;
  assert.equal((await request()).status, 404);
  assert.equal(recorded.length, 1);
});

test('missing, replaced and mismatched worktrees never fall back to the main checkout', async () => {
  const { request, trees, root, tree, recorded, chat, scope } = setup();
  chat.worktree = tree;
  assert.equal((await request()).status, 409);
  trees.has = () => true;
  trees.executionDirectory = async () => tree;
  scope.workspaceRoot = join(tree, '..', 'other');
  assert.equal((await request()).status, 409);
  scope.workspaceRoot = tree;
  assert.equal((await request()).status, 200);
  assert.equal(recorded[0].directory, tree);
  assert.equal(recorded[0].projectName, 'repo');
  assert.equal(recorded[0].projectDirectory, root);
  trees.executionDirectory = async () => { throw new Error('gone'); };
  assert.equal((await request()).status, 409);
  assert.equal(recorded.length, 1);
});
