import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openWorkerState } from './worker-state.mjs';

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
