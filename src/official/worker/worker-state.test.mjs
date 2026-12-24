import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openWorkerState, readLegacyWorkerState } from './worker-state.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-state-sqlite-'));
  t.after(async () => {
    for (const name of ['state.json', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm']) {
      await unlink(join(directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(directory);
  });
  const path = join(directory, 'state.json');
  return { directory, path, open: () => openWorkerState(directory, async file => JSON.parse(await readFile(file, 'utf8'))) };
}

test('missing Worker data receives independent defaults and legacy settings retain extensions', async t => {
  const { directory, path } = await fixture(t);
  const defaults = [{ id: 'starter', tools: ['read'] }];
  const empty = await readLegacyWorkerState(path, defaults);
  empty.workers[0].tools.push('write');
  assert.deepEqual(defaults[0].tools, ['read']);
  assert.deepEqual(await readLegacyWorkerState(path, []),
    { version: 1, workers: [], tasks: [], reports: [], overrides: [], members: [] });
  const legacy = { version: 1, experts: [], tasks: [], projectSkills: { project: ['skill-one', 'skill_2'] }, extension: 1 };
  await writeFile(path, JSON.stringify(legacy));
  const store = await openWorkerState(directory, file => readLegacyWorkerState(file, defaults));
  try {
    assert.deepEqual(store.settings, { version: 1, workers: [], projectSkills: legacy.projectSkills, extension: 1, reports: [], overrides: [] });
  } finally { store.close(); }
});

test('malformed Worker settings and task fields do not mark a legacy import as complete', async t => {
  const { directory, path } = await fixture(t);
  const legacy = { version: 1, workers: [], tasks: [{ id: 'valid' }] };
  const open = () => openWorkerState(directory, file => readLegacyWorkerState(file, []));
  for (const value of [null, { ...legacy, version: 2 }, { ...legacy, members: {} },
    { ...legacy, projectSkills: { project: ['invalid/path'] } }, { ...legacy, projectSkills: { project: [1] } },
    { ...legacy, tasks: [...legacy.tasks, { id: 'invalid', workspace: 12 }] },
    { ...legacy, tasks: [...legacy.tasks, { id: 'invalid', chatInputs: [null] }] }]) {
    const raw = JSON.stringify(value);
    await writeFile(path, raw);
    await assert.rejects(open(), /Worker 数据格式无效/u);
    assert.equal(await readFile(path, 'utf8'), raw);
  }
  await writeFile(path, JSON.stringify(legacy));
  const store = await open();
  try {
    assert.deepEqual(store.tasks.select(), legacy.tasks);
  } finally { store.close(); }
});

test('invalid SQLite rows cannot silently restore a missing prompt or contribute bad usage', async t => {
  const { directory, path, open } = await fixture(t);
  await writeFile(path, JSON.stringify({ tasks: [{ id: 'bad' }, { id: 'good', prompt: 'unrelated' }] }));
  const store = await open();
  const db = new DatabaseSync(join(directory, 'state.sqlite'));
  try {
    const update = db.prepare("UPDATE worker_tasks SET payload = ? WHERE id = 'bad'");
    for (const payload of [Buffer.from('{}'), 'null', '{"task":{"id":"bad"},"promptFromInput":true}',
      '{"task":{"id":"bad","chatInputs":[{"text":1}]},"promptFromInput":true}']) {
      update.run(payload);
      assert.throws(() => store.tasks.get('bad'), /Worker 数据格式无效/u);
      assert.equal(store.tasks.get('good').prompt, 'unrelated');
    }
    update.run(JSON.stringify({ task: { id: 'bad', turnMetrics: [{ requests: {} }] } }));
    assert.throws(() => store.usageHistory(0), /Worker 数据格式无效/u);
  } finally {
    db.close();
    store.close();
  }
});

test('a failed staged write remains visible and a later draft can commit it exactly once', async t => {
  const { directory, path, open } = await fixture(t);
  const scope = { conversationId: 'chat', workspace: directory, workerId: 'worker' };
  const item = { ...scope, id: 'first', status: 'queued', submissionId: 'one' };
  await writeFile(path, JSON.stringify({ version: 1, tasks: [item, { ...item, id: 'second', submissionId: 'two' }] }));
  const store = await open();
  const inspector = new DatabaseSync(join(directory, 'state.sqlite'));
  try {
    const draft = store.editTasks();
    const first = draft.get('first');
    first.status = 'running';
    draft.put(first);
    draft.remove('second');
    const changes = draft.changes();
    store.stage(changes);
    inspector.exec("CREATE TRIGGER hold BEFORE UPDATE ON worker_state BEGIN SELECT RAISE(ABORT, 'write failed'); END;");
    assert.throws(() => store.commit({ ...store.settings, saved: true }, changes), /write failed/u);
    assert.equal(inspector.prepare('SELECT count(*) AS n FROM worker_tasks').get().n, 2);
    assert.deepEqual(store.tasks.select({ statuses: ['queued'] }), []);
    assert.equal(store.tasks.latest(scope).status, 'running');
    assert.equal(store.tasks.get('second'), undefined);
    const edit = store.editTasks();
    edit.get('first').status = 'completed';
    assert.equal(store.tasks.get('first').status, 'running');
    assert.equal(edit.latest(scope).status, 'completed');
    assert.equal(edit.select({ ...scope, submissionId: 'one', needsTitle: true }).length, 1);
    inspector.exec('DROP TRIGGER hold');
    store.commit({ ...store.settings, saved: true }, edit.changes());
  } finally {
    inspector.close();
    store.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.settings.saved, true);
    assert.deepEqual(reopened.tasks.select(), [{ ...item, status: 'completed' }]);
    assert.equal(reopened.tasks.latest(scope).id, 'first');
    assert.equal(reopened.tasks.latest({ ...scope, workerId: 'absent' }), undefined);
    assert.equal(reopened.editTasks().changes().size, 0);
  } finally { reopened.close(); }
});

test('duplicate legacy IDs and conflicting identity fields leave the source available for a clean retry', async t => {
  const { path, open } = await fixture(t);
  for (const [data, error] of [
    [{ tasks: [{ id: 'same' }, { id: 'same' }] }, /重复的任务 ID/u],
    [{ experts: [], tasks: [{ id: 'one', workerId: 'old', workerSessionId: 'conflict' }] }, /字段冲突/u],
  ]) {
    const raw = JSON.stringify(data);
    await writeFile(path, raw);
    await assert.rejects(open(), error);
    assert.equal(await readFile(path, 'utf8'), raw);
  }
  await writeFile(path, JSON.stringify({ tasks: [{ id: 'one', extra: { unrecognized: true } }] }));
  const store = await open();
  try {
    assert.deepEqual(store.tasks.get('one').extra, { unrecognized: true });
  } finally { store.close(); }
});

test('history pagination uses persisted positions, including gaps and tasks without usage', async t => {
  const { path, open } = await fixture(t);
  const tasks = Array.from({ length: 18 }, (_, index) => ({
    id: String(index), ...(index && { turnMetrics: [{ requests: [{ id: 'request-' + index }] }] }),
  }));
  await writeFile(path, JSON.stringify({ tasks }));
  const store = await open();
  try {
    const edit = store.editTasks();
    edit.remove('2');
    store.commit(store.settings, edit.changes());
    const page = store.usageHistory(0);
    assert.equal(page.length, 16);
    assert.deepEqual(page[0], { position: 1, turns: [] });
    assert.equal(page.at(-1).position, 17);
    assert.deepEqual(store.usageHistory(17), [{ position: 18, turns: tasks[17].turnMetrics }]);
    assert.deepEqual(store.usageHistory(18), []);
  } finally { store.close(); }
});

test('legacy import retains ordering and a backup, and a scoped write only changes affected rows', async t => {
  const { directory, path, open } = await fixture(t);
  const workspace = join(directory, 'workspace');
  const completed = { id: 'previous', conversationId: 'first-chat', workspace, origin: 'direct', status: 'completed',
    prompt: 'Existing user text', sessionId: 'previous-native', chatInputs: [{ state: 'accepted', text: 'Existing user text' }] };
  const queued = { id: 'pending', conversationId: 'first-chat', workspace, status: 'queued', title: 'Continue',
    prompt: 'Unsent text', chatInputs: [{ state: 'queued', text: 'Unsent text' }] };
  const unrelated = { ...completed, id: 'unrelated', conversationId: 'other-chat' };
  const legacy = JSON.stringify({ version: 1, projectSkills: { 'first-chat': ['example'] }, tasks: [completed, queued, unrelated] });
  await writeFile(path, legacy);
  let store = await open();
  try {
    assert.deepEqual(store.tasks.select({ conversationId: 'first-chat', workspace }), [completed, queued]);
    assert.deepEqual(store.settings.projectSkills, { 'first-chat': ['example'] });
    const inspector = new DatabaseSync(join(directory, 'state.sqlite'));
    try {
      const readPayload = inspector.prepare('SELECT payload FROM worker_tasks WHERE id = ?');
      assert.equal(Object.hasOwn(JSON.parse(readPayload.get(completed.id).payload).task, 'prompt'), false);
      assert.equal(JSON.parse(readPayload.get(queued.id).payload).task.prompt, queued.prompt);
      inspector.exec(`
        CREATE TRIGGER protect_unrelated BEFORE UPDATE ON worker_tasks
        WHEN old.id = 'unrelated' BEGIN SELECT RAISE(ABORT, 'unrelated row updated'); END;
      `);
    } finally {
      inspector.close();
    }
    const draft = store.editTasks();
    const [task] = draft.select({ statuses: ['queued'] });
    task.status = 'running';
    assert.deepEqual(draft.select({ statuses: ['queued'] }), []);
    assert.equal(draft.get(task.id), task);
    store.commit(store.settings, draft.changes());
    assert.equal(await readFile(path, 'utf8'), legacy);
  } finally {
    store.close();
  }
  store = await openWorkerState(directory, () => { throw new Error('Unexpected second import'); });
  try {
    assert.deepEqual(store.tasks.select().map(task => task.id), ['previous', 'pending', 'unrelated']);
    assert.equal(store.tasks.get(queued.id).status, 'running');
    assert.equal(store.tasks.get(completed.id).sessionId, completed.sessionId);
  } finally {
    store.close();
  }
});

test('a failed import rolls back both task rows and the completion marker', async t => {
  const { directory, path, open } = await fixture(t);
  const task = { id: 'old-record', status: 'queued', title: 'Old title' };
  const legacy = JSON.stringify({ version: 1, tasks: [task] });
  await writeFile(path, legacy);
  await assert.rejects(openWorkerState(directory, () => { throw new Error('interrupted before import'); }), /interrupted before import/u);
  const inspector = new DatabaseSync(join(directory, 'state.sqlite'));
  inspector.exec(`
    CREATE TRIGGER fail_import BEFORE INSERT ON worker_state
    BEGIN SELECT RAISE(ABORT, 'migration interrupted'); END;
  `);
  try {
    await assert.rejects(open(), /migration interrupted/u);
    assert.equal(inspector.prepare('SELECT count(*) AS count FROM worker_tasks').get().count, 0);
    assert.equal(await readFile(path, 'utf8'), legacy);
    inspector.exec('DROP TRIGGER fail_import');
  } finally {
    inspector.close();
  }
  const store = await open();
  try {
    assert.deepEqual(store.tasks.get(task.id), task);
  } finally {
    store.close();
  }
});

test('legacy JSON separates the worker identity from the session and preserves custom content', async t => {
  const { path, open } = await fixture(t);
  const identity = { expertId: 'executor', expertName: 'Worker' };
  const task = { id: 'job', ...identity, workerId: 'session', sessionId: 'sdk-session',
    userQuestions: [{ ...identity, answers: { expertId: 'user input' } }], fileApprovals: [identity] };
  await writeFile(path, JSON.stringify({ experts: [], members: [identity], expertGroups: [{ expertIds: ['executor'] }],
    overrides: [{ ...identity, settings: { access: 'read-only' } }], reports: [identity], tasks: [task] }));
  const store = await open();
  try {
    const worker = { workerId: 'executor', workerName: 'Worker' };
    assert.deepEqual(store.settings, { workers: [], members: [worker], workerGroups: [{ workerIds: ['executor'] }],
      overrides: [{ ...worker, settings: { access: 'read-only' } }], reports: [worker] });
    assert.deepEqual(store.tasks.select({ workerId: 'executor' }), [{ id: 'job', ...worker, workerSessionId: 'session',
      sessionId: 'sdk-session', userQuestions: [{ ...worker, answers: { expertId: 'user input' } }], fileApprovals: [worker] }]);
  } finally {
    store.close();
  }
});

test('SQLite identity migration rolls back on failure and can reopen the same conversation twice', async t => {
  const { directory, open } = await fixture(t);
  const db = new DatabaseSync(join(directory, 'state.sqlite'));
  try {
    db.exec(
      'CREATE TABLE worker_state (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);' +
      'CREATE TABLE worker_tasks (position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversation_id TEXT,' +
      ' submission_id TEXT, expert_id TEXT, workspace TEXT, status TEXT, needs_title INTEGER NOT NULL, payload TEXT NOT NULL);' +
      'CREATE INDEX worker_tasks_expert ON worker_tasks(expert_id, position);');
    const settings = { experts: [], overrides: [{ expertId: 'project', settings: { access: 'workspace-write' } }] };
    db.prepare('INSERT INTO worker_state VALUES (1, ?)').run(JSON.stringify(settings));
    const insert = db.prepare('INSERT INTO worker_tasks (id, expert_id, needs_title, payload) VALUES (?, ?, 0, ?)');
    for (const id of ['first', 'second']) {
      insert.run(id, 'project', JSON.stringify({ task: { id, expertId: 'project', workerId: 'chat',
        chatInputs: [{ text: id }], routerSnapshot: { expertName: 'Worker' } }, promptFromInput: true }));
    }
    db.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON worker_tasks WHEN old.id = 'second' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;");
    await assert.rejects(open(), /interrupted/u);
    assert.deepEqual(JSON.parse(db.prepare('SELECT payload FROM worker_state').get().payload), settings);
    assert.equal(db.prepare('SELECT count(*) AS n FROM worker_tasks WHERE expert_id = ?').get('project').n, 2);
    db.exec('DROP TRIGGER interrupt');
  } finally {
    db.close();
  }
  for (let boot = 0; boot < 2; boot++) {
    const store = await open();
    try {
      assert.deepEqual(store.settings.overrides, [{ workerId: 'project', settings: { access: 'workspace-write' } }]);
      const tasks = store.tasks.select({ workerId: 'project' });
      assert.deepEqual(tasks.map(task => task.prompt), ['first', 'second']);
      for (const task of tasks) {
        assert.equal(task.workerId, 'project');
        assert.equal(task.workerSessionId, 'chat');
        assert.deepEqual(task.routerSnapshot, { workerName: 'Worker' });
      }
    } finally {
      store.close();
    }
  }
});
