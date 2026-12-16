import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkspaceProjects } from './workspace-projects.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-project-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const paths = [join(root, 'first'), join(root, 'other')];
  await Promise.all(paths.map(path => mkdir(path)));
  const workspaces = new Map();
  const records = new Map();
  const warnings = [];
  const table = {
    entries: () => records.entries(),
    get: key => records.get(key),
    async put(key, record) { records.set(key, record); },
    async delete(key) { records.delete(key); },
  };
  const registry = {
    archivedSessionIds: [],
    delete: id => workspaces.delete(id),
    get: id => workspaces.get(id),
    list: () => [...workspaces.values()],
    async create(path, title) {
      const workspace = { id: randomUUID(), path, title, sessionIds: [], createdAt: 'now', updatedAt: 'now' };
      workspaces.set(workspace.id, workspace);
      return workspace;
    },
  };
  const ctx = {
    workspaceRegistry: registry,
    storageDomain: { async open() { return { table: () => table }; } },
    logger: { warn(...args) { warnings.push(args); } },
  };
  const history = new Set();
  const chatsRoot = join(root, 'Chats');
  const open = () => createWorkspaceProjects(ctx, undefined, undefined, {
    chatsRoot, hasHistory: id => history.has(id),
  });
  let projects = await open();
  return {
    paths, chatsRoot, workspaces, records, table, registry, warnings, history, ctx,
    get projects() { return projects; },
    async restart() {
      await projects.close();
      projects = await open();
    },
    async note(workspaceId, note) {
      const endpoint = new URL('http://localhost/api/workspace/project-notes');
      if (workspaceId !== undefined) endpoint.searchParams.set('workspaceId', workspaceId);
      const request = new Request(endpoint, note === undefined ? {} : {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note }),
      });
      const reply = await projects.handle(request, endpoint.pathname);
      return [reply.status, await reply.json()];
    },
    async rpc(verb, input) {
      const method = `workspace/${verb}`;
      const pathname = `/api/${method}`;
      const request = new Request('http://localhost' + pathname, { method: 'POST', body: JSON.stringify({
        method, rpcId: 'fixture', type: 'client-request', payload: { args: { request: input } },
      }) });
      const reply = await projects.handle(request, pathname, async req => {
        assert.equal(verb, 'delete');
        const { payload: { args: { request: { workspaceId } } } } = await req.json();
        return Response.json({ result: { ok: workspaces.delete(workspaceId) } });
      });
      return (await reply.json()).result;
    },
  };
}

test('delegated temporary chats are isolated, serialized and recoverable after restart', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 23, 59, 59) });
  const draft = await f.projects.createStandalone();
  assert.ok(draft.path.endsWith(join('Chats', '2026', '12', draft.title)));
  t.mock.timers.tick(1000);
  const sessionId = 'session-' + randomUUID();
  const create = () => f.projects.createDelegatedChat(sessionId, () => {});
  let failedPath;
  f.ctx.sessionController = { async create({ workspaceId }) {
    const workspace = f.registry.get(workspaceId);
    if (!failedPath) {
      failedPath = workspace.path;
      throw new Error('interrupted');
    }
    workspace.sessionIds.push(sessionId);
    return { sessionId };
  } };
  await assert.rejects(create(), /interrupted/u);
  assert.deepEqual(f.projects.standaloneIds(), [draft.id]);
  await assert.rejects(readFile(failedPath), { code: 'ENOENT' });
  const [first, retry] = await Promise.all([create(), create()]);
  assert.equal(first.id, retry.id);
  assert.notEqual(first.id, draft.id);
  assert.ok(first.path.endsWith(join('Chats', '2027', '01', first.title)));
  assert.ok(first.title.startsWith('2027-01-01_000000_'));
  assert.deepEqual(first.sessionIds, [sessionId]);
  await f.restart();
  assert.equal((await create()).path, first.path);
  f.registry.archivedSessionIds.push(sessionId);
  await assert.rejects(create(), /已变化/u);
  assert.equal(f.projects.standaloneIds().length, 2);
});

test('requires a note, saves it for the project identity and removes it with the project', async t => {
  const f = await fixture(t);
  const [path, other] = f.paths;
  const marker = join(path, 'keep.txt');
  await writeFile(marker, 'unrelated file');
  assert.equal((await f.rpc('initializeDefault')).ok, true);
  for (const note of [undefined, '   ', 'a'.repeat(4001), 'good']) {
    const target = note === 'good' ? marker : path;
    assert.equal((await f.rpc('create', { path: target, note })).ok, false);
  }
  assert.equal(f.workspaces.size + f.records.size, 0);

  const input = { path, title: ' ', note: '  First line\nSecond line  ' };
  const { value: { workspace } } = await f.rpc('create', input);
  assert.equal(workspace.title, 'first');
  assert.deepEqual([...f.records.values()], [{ path: workspace.path, note: 'First line\nSecond line', workspaceId: workspace.workspaceId }]);
  assert.equal((await f.rpc('create', input)).value.created, false);
  assert.equal((await f.rpc('create', { ...input, note: 'Other text' })).ok, false);
  const second = (await f.rpc('create', { path: other, title: 'Custom name', note: 'Other text' })).value.workspace;

  await f.restart();
  assert.equal(f.records.size, 2);
  assert.equal(second.title, 'Custom name');
  assert.equal((await f.rpc('delete', { workspaceId: workspace.workspaceId })).ok, true);
  assert.deepEqual([...f.records.values()].map(value => value.workspaceId), [second.workspaceId]);
  assert.equal(await readFile(marker, 'utf8'), 'unrelated file');
  const replacement = (await f.rpc('create', { path, note: 'Replacement' })).value.workspace;
  assert.notEqual(replacement.workspaceId, workspace.workspaceId);
  assert.deepEqual([...f.records.values()].map(value => value.note), ['Other text', 'Replacement']);
});

test('reads and edits notes by project identity, including projects created before notes', async t => {
  const f = await fixture(t);
  const [path, other] = f.paths;
  const old = await f.registry.create(await realpath(path), 'Existing project');
  const second = (await f.rpc('create', { path: other, note: 'Original' })).value.workspace;
  assert.deepEqual(await f.note(old.id), [200, { note: '' }]);
  assert.deepEqual(await f.note(), [200, { notes: [{ workspaceId: second.workspaceId, note: 'Original' }] }]);
  assert.equal((await f.note(old.id, '  '))[0], 400);
  assert.equal((await f.note(old.id, 'x'.repeat(4001)))[0], 400);
  assert.deepEqual(await f.note(old.id, '  Added note  '), [200, { note: 'Added note' }]);
  assert.deepEqual(await f.note(second.workspaceId, 'Updated'), [200, { note: 'Updated' }]);
  await f.restart();
  assert.deepEqual(await f.note(old.id), [200, { note: 'Added note' }]);
  assert.equal(f.workspaces.get(old.id).title, 'Existing project');
  await f.rpc('delete', { workspaceId: old.id });
  assert.equal((await f.note(old.id, 'Late save'))[0], 404);
  assert.deepEqual(await f.note(), [200, { notes: [{ workspaceId: second.workspaceId, note: 'Updated' }] }]);
});

test('recovers pending note links and drops records left after an interrupted removal', async t => {
  const f = await fixture(t);
  const [path, other] = f.paths;
  const originalPut = f.table.put;
  f.table.put = async (key, record) => {
    if (record.workspaceId) throw new Error('simulated link write failure');
    return originalPut(key, record);
  };
  const saved = (await f.rpc('create', { path, note: 'Pending' })).value.workspace;
  assert.equal(f.warnings.length, 1);
  assert.equal([...f.records.values()][0].workspaceId, undefined);
  const otherPath = await realpath(other);
  f.records.set(createHash('sha256').update(otherPath).digest('hex'), { path: otherPath, note: 'Leftover', workspaceId: 'removed' });

  f.table.put = originalPut;
  await f.restart();
  assert.deepEqual([...f.records.values()], [{ path: saved.path, note: 'Pending', workspaceId: saved.workspaceId }]);
});

test('a registered chat in the old flat layout keeps its directory after restart', async t => {
  const f = await fixture(t);
  const path = join(f.chatsRoot, '2026-12-01_090000_0123abcd');
  await mkdir(path, { recursive: true });
  const legacy = await f.registry.create(await realpath(path), 'Older chat');
  const key = createHash('sha256').update(legacy.path).digest('hex');
  f.records.set(key, { kind: 'standalone', workspaceId: legacy.id, path: legacy.path });
  await f.restart();
  const result = await f.rpc('create', { kind: 'standalone', reusableIds: [legacy.id] });
  assert.equal(result.value.created, false);
  assert.equal(result.value.workspace.path, legacy.path);
});

test('standalone chats have independent folders, reuse only empty drafts and retain files after deletion', async t => {
  const f = await fixture(t);
  const createChat = async (...reusableIds) => (await f.rpc('create', { kind: 'standalone', reusableIds })).value.workspace;
  const project = await f.registry.create(f.paths[0], 'Existing project');
  const first = await createChat(project.id);
  const id = first.workspaceId;
  assert.notEqual(id, project.id);
  assert.match(first.path, /[\\/]Chats[\\/](\d{4})[\\/](\d{2})[\\/]\1-\2-\d{2}_\d{6}_[0-9a-f]{8}$/u);
  const record = f.registry.get(id);
  const attach = sessionId => f.projects.createChatSession(record, { rpcId: sessionId, payload: { args: { request: {} } } }, async () => {
    await Promise.resolve();
    record.sessionIds.push(sessionId);
    return Response.json({ result: { ok: true } });
  });
  const responses = await Promise.all([attach('session-first'), attach('session-second')]);
  assert.deepEqual(await Promise.all(responses.map(async response => (await response.json()).result.ok)), [true, false]);
  assert.deepEqual(record.sessionIds, ['session-first']);
  assert.equal((await createChat(id)).workspaceId, id);
  assert.equal((await f.note(id, 'Not a project'))[0], 404);
  assert.equal((await f.rpc('delete', { workspaceId: id })).ok, false);
  await f.restart();
  assert.deepEqual(f.projects.standaloneIds(), [id]);
  assert.deepEqual(await f.note(), [200, { notes: [], standaloneIds: [id] }]);
  f.history.add('session-first');
  const second = await createChat(id);
  assert.notEqual(first.path, second.path);
  assert.notEqual(id, second.workspaceId);
  f.history.clear();
  f.registry.archivedSessionIds.push('session-first');
  assert.notEqual((await createChat(id)).workspaceId, id);
  await f.projects.removeEmptyChat(id);
  assert.ok(f.registry.get(id));
  const file = join(record.path, 'report.md');
  await writeFile(file, 'saved work');
  record.sessionIds.length = 0;
  await f.projects.removeEmptyChat(id);
  assert.equal(f.registry.get(id), undefined);
  assert.equal(await readFile(file, 'utf8'), 'saved work');
  const restored = await f.projects.register({ path: record.path, note: 'Reopen as a project' });
  assert.equal(f.projects.isStandalone(restored), false);
});
