import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { WorkerTaskStatus } from './worker-session.js';

// The store owns the indexed fields and the compressed prompt. Other fields
// round-trip unchanged and are interpreted by the service or history reader.
type Fields = Record<string, unknown>;
export interface StoredTask extends Fields {
  id: string;
  conversationId?: string | null;
  submissionId?: string | null;
  workerId?: string | null;
  workspace?: string | null;
  status?: string | null;
  prompt?: string | null;
  chatInputs?: Fields[] | null;
}
export interface TaskScope {
  id?: string;
  conversationId?: string;
  submissionId?: string;
  workerId?: string;
  workspace?: string;
  needsTitle?: boolean;
  statuses?: readonly WorkerTaskStatus[];
}
type SessionScope = Required<Pick<TaskScope, 'conversationId' | 'workerId' | 'workspace'>>;
type Entry = { position: number; task: StoredTask; payload?: string };
type SavedEntry = Entry & { payload: string };
type Changes = Map<string, SavedEntry | null>;
type Draft = Map<string, Entry | null>;
type UsageTurn = Fields & { requests?: unknown[] | null };

function invalidState() {
  return new Error('Worker 数据格式无效。');
}

function isRecord(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Fields {
  if (!isRecord(value)) throw invalidState();
  return value;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw invalidState();
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw invalidState();
  return value;
}

function position(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalidState();
  return value;
}

function parseRecord(payload: unknown) {
  return record(JSON.parse(text(payload)));
}

function assertTask(value: Fields): asserts value is StoredTask {
  if (typeof value.id !== 'string') throw new Error('Worker 状态包含无效或重复的任务 ID。');
  for (const key of ['conversationId', 'submissionId', 'workerId', 'workspace', 'status', 'prompt']) {
    if (value[key] != null && typeof value[key] !== 'string') throw invalidState();
  }
  if (value.chatInputs != null && !list(value.chatInputs).every(isRecord)) throw invalidState();
}

function usageTurns(metrics: unknown): UsageTurn[] {
  if (!metrics) return [];
  const turns = list(JSON.parse(text(metrics)));
  if (!turns.every((turn): turn is UsageTurn =>
    isRecord(turn) && (turn.requests == null || Array.isArray(turn.requests)))) throw invalidState();
  return turns;
}

function validSkillIds(ids: unknown) {
  return Array.isArray(ids) && ids.every((id: unknown) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id));
}

export async function readLegacyWorkerState(path: string, starterWorkers: readonly Fields[]) {
  try {
    const data = parseRecord(await readFile(path, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.workers ?? data.experts) || !Array.isArray(data.tasks)
        || (data.reports !== undefined && !Array.isArray(data.reports))
        || (data.overrides !== undefined && !Array.isArray(data.overrides))
        || (data.workerGroups !== undefined && !Array.isArray(data.workerGroups))
        || (data.expertGroups !== undefined && !Array.isArray(data.expertGroups))
        || (data.projectExecutions !== undefined && !Array.isArray(data.projectExecutions))
        || (data.projectSkills !== undefined && (!isRecord(data.projectSkills) || !Object.values(data.projectSkills).every(validSkillIds)))
        || (data.projectDrafts !== undefined && !Array.isArray(data.projectDrafts))
        || (data.members !== undefined && !Array.isArray(data.members))) {
      throw invalidState();
    }
    data.reports ??= [];
    data.overrides ??= [];
    return data;
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
    return { version: 1, workers: structuredClone(starterWorkers), tasks: [], reports: [], overrides: [], members: [] };
  }
}

function renameField(record: unknown, previous: string, current: string) {
  if (!isRecord(record) || !Object.hasOwn(record, previous)) return;
  if (Object.hasOwn(record, current)) throw new Error('Worker 数据字段冲突，已停止迁移。');
  record[current] = record[previous];
  delete record[previous];
}

function migrateIdentity(record: unknown) {
  renameField(record, 'expertId', 'workerId');
  renameField(record, 'expertName', 'workerName');
}

function migrateTask(task: Fields) {
  // Older tasks used workerId for the conversation, independent of the executor.
  renameField(task, 'workerId', 'workerSessionId');
  migrateIdentity(task);
  migrateIdentity(task.routerSnapshot);
  renameField(task.sourceEvidence, 'expert', 'worker');
  for (const approval of list(task.fileApprovals ?? [])) migrateIdentity(approval);
  for (const question of list(task.userQuestions ?? [])) migrateIdentity(question);
}

function migrateWorkerSettings(settings: Fields) {
  renameField(settings, 'experts', 'workers');
  renameField(settings, 'expertGroups', 'workerGroups');
  for (const group of list(settings.workerGroups ?? [])) renameField(group, 'expertIds', 'workerIds');
  for (const member of list(settings.members ?? [])) migrateIdentity(member);
  for (const override of list(settings.overrides ?? [])) migrateIdentity(override);
  for (const report of list(settings.reports ?? [])) migrateIdentity(report);
}

function migrateWorkerDatabase(db: DatabaseSync) {
  // Check the schema under the same write lock as the migration, including on a retry.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA table_info(worker_tasks)').all().some(column => column.name === 'expert_id')) {
      db.exec('ALTER TABLE worker_tasks RENAME COLUMN expert_id TO worker_id');
      db.exec('DROP INDEX IF EXISTS worker_tasks_expert');
      const settings = db.prepare('SELECT payload FROM worker_state WHERE id = 1').get();
      if (settings) {
        const data = parseRecord(settings.payload);
        migrateWorkerSettings(data);
        db.prepare('UPDATE worker_state SET payload = ? WHERE id = 1').run(JSON.stringify(data));
      }
      const update = db.prepare('UPDATE worker_tasks SET payload = ? WHERE position = ?');
      const tasks = db.prepare('SELECT position, payload FROM worker_tasks ORDER BY position');
      for (const row of tasks.iterate()) {
        const data = parseRecord(row.payload);
        const task = record(data.task);
        migrateTask(task);
        assertTask(task);
        update.run(JSON.stringify(data), position(row.position));
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function workspaceKey(path: unknown) {
  if (typeof path !== 'string') return null;
  const absolute = resolve(path);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function taskFields(task: StoredTask) {
  return {
    id: task.id,
    conversation_id: task.conversationId ?? null,
    submission_id: task.submissionId ?? null,
    worker_id: task.workerId ?? null,
    workspace: workspaceKey(task.workspace),
    status: task.status ?? null,
    needs_title: Number(task.origin !== 'direct' && !task.title),
  };
}

function encodeTask(task: StoredTask) {
  const first = task.chatInputs?.[0];
  if (task.origin === 'direct' && task.status === 'completed' && first?.state === 'accepted'
      && typeof task.prompt === 'string' && first.text === task.prompt) {
    const { prompt, ...fields } = task;
    return JSON.stringify({ task: fields, promptFromInput: true });
  }
  return JSON.stringify({ task });
}

function decodeTask(payload: unknown) {
  const data = parseRecord(payload);
  const task = record(data.task);
  assertTask(task);
  if (data.promptFromInput) task.prompt = text(task.chatInputs?.[0]?.text);
  return task;
}

// Keep the SQL lookup and the filter for rows changed in the current transaction in sync.
function taskFilter(scope: TaskScope) {
  const filters: string[] = [];
  const values: SQLInputValue[] = [];
  function add(field: string, value: SQLInputValue) {
    filters.push(field + ' = ?');
    values.push(value);
  }
  if (scope.id !== undefined) add('id', scope.id);
  if (scope.conversationId !== undefined) add('conversation_id', scope.conversationId);
  if (scope.submissionId !== undefined) add('submission_id', scope.submissionId);
  if (scope.workerId !== undefined) add('worker_id', scope.workerId);
  if (scope.workspace !== undefined) add('workspace', workspaceKey(scope.workspace));
  if (scope.needsTitle) add('needs_title', 1);
  if (scope.statuses) {
    filters.push('status IN (' + scope.statuses.map(() => '?').join(', ') + ')');
    values.push(...scope.statuses);
  }
  return { sql: filters.length ? ' WHERE ' + filters.join(' AND ') : '', values, matches(task: StoredTask) {
    return (scope.id === undefined || task.id === scope.id)
      && (scope.conversationId === undefined || task.conversationId === scope.conversationId)
      && (scope.submissionId === undefined || task.submissionId === scope.submissionId)
      && (scope.workerId === undefined || task.workerId === scope.workerId)
      && (scope.workspace === undefined || workspaceKey(task.workspace) === workspaceKey(scope.workspace))
      && (!scope.needsTitle || (task.origin !== 'direct' && !task.title))
      && (!scope.statuses || scope.statuses.some(status => status === task.status));
  } };
}

export async function openWorkerState(directory: string, readLegacy: (path: string) => unknown) {
  const backup = join(directory, 'state.json');
  const db = new DatabaseSync(join(directory, 'state.sqlite'), { timeout: 5000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS worker_tasks (
        position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversation_id TEXT, submission_id TEXT, worker_id TEXT,
        workspace TEXT, status TEXT, needs_title INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS worker_tasks_conversation ON worker_tasks(conversation_id, position);
      CREATE INDEX IF NOT EXISTS worker_tasks_conversation_workspace ON worker_tasks(conversation_id, workspace, position);
      CREATE INDEX IF NOT EXISTS worker_tasks_submission ON worker_tasks(conversation_id, submission_id);
      CREATE INDEX IF NOT EXISTS worker_tasks_workspace ON worker_tasks(workspace, position);
      CREATE INDEX IF NOT EXISTS worker_tasks_status ON worker_tasks(status, position);
      CREATE INDEX IF NOT EXISTS worker_tasks_missing_title ON worker_tasks(position) WHERE needs_title = 1;
      CREATE TABLE IF NOT EXISTS worker_state (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL);
    `);
    migrateWorkerDatabase(db);
    db.exec('CREATE INDEX IF NOT EXISTS worker_tasks_by_worker ON worker_tasks(worker_id, position)');
    const setSettings = db.prepare(`
      INSERT INTO worker_state (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
    `);
    const put = db.prepare(`
      INSERT INTO worker_tasks (position, id, conversation_id, submission_id, worker_id, workspace, status, needs_title, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET position = excluded.position, conversation_id = excluded.conversation_id,
        submission_id = excluded.submission_id, worker_id = excluded.worker_id, workspace = excluded.workspace, status = excluded.status,
        needs_title = excluded.needs_title, payload = excluded.payload
    `);
    const remove = db.prepare('DELETE FROM worker_tasks WHERE id = ?');
    const selectStatements = new Map<string, StatementSync>();
    const pending: Changes = new Map();
    let nextPosition = position(db.prepare('SELECT coalesce(max(position), 0) + 1 AS position FROM worker_tasks').get()?.position);
    const current = db.prepare('SELECT payload FROM worker_state WHERE id = 1').get();
    let savedSettings = current && text(current.payload);

    function persist(settings: Fields, changes: Changes) {
      const payload = JSON.stringify(settings);
      if (payload === savedSettings && !changes.size) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [id, entry] of changes) {
          if (!entry) {
            remove.run(id);
            continue;
          }
          const fields = taskFields(entry.task);
          put.run(entry.position, fields.id, fields.conversation_id, fields.submission_id, fields.worker_id, fields.workspace,
            fields.status, fields.needs_title, entry.payload);
        }
        if (payload !== savedSettings) setSettings.run(payload);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      savedSettings = payload;
      pending.clear();
    }

    if (savedSettings === undefined) {
      const legacy = record(await readLegacy(backup));
      if (Object.hasOwn(legacy, 'experts')) {
        migrateWorkerSettings(legacy);
        for (const task of list(legacy.tasks)) migrateTask(record(task));
      }
      const { tasks, ...settings } = legacy;
      // The settings row marks a complete import. A failed transaction leaves the JSON available for retry.
      const entries: Changes = new Map();
      for (const value of list(tasks)) {
        const task = record(value);
        assertTask(task);
        if (entries.has(task.id)) throw new Error('Worker 状态包含无效或重复的任务 ID。');
        entries.set(task.id, { task, position: nextPosition++, payload: encodeTask(task) });
      }
      persist(settings, entries);
    }

    const newest = db.prepare('SELECT payload FROM worker_tasks WHERE conversation_id = ? AND worker_id = ? AND workspace = ? ORDER BY position DESC LIMIT 1');

    function records(draft?: Draft) {
      function select(scope: TaskScope = {}) {
        const filter = taskFilter(scope);
        let statement = selectStatements.get(filter.sql);
        if (!statement) {
          statement = db.prepare('SELECT id, position, payload FROM worker_tasks' + filter.sql + ' ORDER BY position');
          selectStatements.set(filter.sql, statement);
        }
        const result: Entry[] = [];
        for (const row of statement.iterate(...filter.values)) {
          const id = text(row.id);
          if (draft?.has(id) || pending.has(id)) continue;
          const entry = { ...row, id, position: position(row.position), payload: text(row.payload), task: decodeTask(row.payload) };
          draft?.set(id, entry);
          result.push(entry);
        }
        if (pending.size || draft?.size) {
          for (const [id, entry] of pending) {
            if (draft?.has(id) || !entry || !filter.matches(entry.task)) continue;
            const copy = draft ? { ...entry, task: decodeTask(entry.payload) } : entry;
            draft?.set(id, copy);
            result.push(copy);
          }
          if (draft) {
            // Collect changed rows even if their new fields fall outside the persisted query.
            const included = new Set(result.map(entry => entry.task.id));
            for (const [id, entry] of draft) {
              if (entry && !included.has(id) && filter.matches(entry.task)) result.push(entry);
            }
          }
          result.sort((left, right) => left.position - right.position);
        }
        return result.map(entry => entry.task);
      }
      function latest(scope: SessionScope) {
        if (draft || pending.size) return select(scope).at(-1);
        const row = newest.get(scope.conversationId, scope.workerId, workspaceKey(scope.workspace));
        return row && decodeTask(row.payload);
      }
      return { select, latest, get: (id: string | undefined): StoredTask | undefined => id === undefined ? undefined : select({ id })[0] };
    }

    function editTasks() {
      const rows: Draft = new Map();
      const tasks = records(rows);
      return {
        ...tasks,
        put(task: StoredTask) {
          // Re-enqueuing an existing record moves it behind earlier submissions.
          rows.set(task.id, { task, position: nextPosition++ });
        },
        remove(id: string) { rows.set(id, null); },
        changes() {
          const changes: Changes = new Map();
          for (const [id, entry] of rows) {
            if (!entry) changes.set(id, null);
            else {
              const payload = encodeTask(entry.task);
              if (payload !== entry.payload) changes.set(id, { ...entry, payload });
            }
          }
          return changes;
        },
      };
    }

    return {
      settings: parseRecord(savedSettings),
      // The old settings had no change timestamps. For the one-time migration use
      // input times, without loading transcripts or staging tasks in the edit set.
      latestInputConversation(workerId: string, conversations: ReadonlyMap<string, string>) {
        const rows = db.prepare(`SELECT t.conversation_id, t.workspace, MAX(julianday(i.value ->> '$.at')) AS activity
          FROM worker_tasks t, json_each(t.payload, '$.task.chatInputs') i
          WHERE t.worker_id = ? AND t.payload ->> '$.task.origin' = 'direct'
            AND i.value ->> '$.state' IS NOT 'cancelled'
          GROUP BY t.conversation_id, t.workspace HAVING activity IS NOT NULL
          ORDER BY activity DESC, MAX(t.position) DESC`);
        for (const row of rows.iterate(workerId)) {
          const id = row.conversation_id;
          if (typeof id === 'string' && conversations.has(id) && workspaceKey(conversations.get(id)) === row.workspace) return id;
        }
      },
      usageHistory(after: number) {
        const rows = db.prepare(`SELECT position, json_extract(payload, '$.task.turnMetrics') AS metrics
          FROM worker_tasks WHERE position > ? ORDER BY position LIMIT 16`).all(after);
        return rows.map(row => ({ position: position(row.position), turns: usageTurns(row.metrics) }));
      },
      tasks: records(),
      editTasks,
      stage(changes: Changes) {
        for (const [id, entry] of changes) pending.set(id, entry);
      },
      commit(settings: Fields, changes: Changes) {
        persist(settings, pending.size ? new Map([...pending, ...changes]) : changes);
      },
      discardBackup: () => rm(backup, { force: true }),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
