import { createHash } from 'node:crypto';

const digestTurn = ({ id, settledAt, outcome, entries }) => createHash('sha256')
  .update(JSON.stringify([id, settledAt, outcome, entries.map(({ id, role, occurredAt, text }) => [id, role, occurredAt, text])]))
  .digest('hex');

export function createGlobalAccessStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_global_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_global_grants_active
      ON memory_global_grants(workspace_id) WHERE ended_at IS NULL;
    CREATE TABLE IF NOT EXISTS memory_enabled_intervals (
      id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_enabled_intervals_active
      ON memory_enabled_intervals(workspace_id, conversation_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS memory_enabled_intervals_dates
      ON memory_enabled_intervals(workspace_id, conversation_id, started_at);
    CREATE TABLE IF NOT EXISTS memory_global_evidence (
      workspace_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
      grant_id INTEGER NOT NULL, sources TEXT NOT NULL,
      PRIMARY KEY (workspace_id, kind, record_id, revision)
    );
  `);
  const grant = db.prepare('SELECT id, started_at AS startedAt FROM memory_global_grants WHERE workspace_id = ? AND ended_at IS NULL');
  const addInterval = db.prepare(`INSERT OR IGNORE INTO memory_enabled_intervals(workspace_id, conversation_id, started_at) VALUES (?, ?, ?)`);
  const closeInterval = db.prepare(`UPDATE memory_enabled_intervals SET ended_at = max(started_at, ?)
    WHERE workspace_id = ? AND conversation_id = ? AND ended_at IS NULL`);
  const covers = db.prepare(`SELECT 1 FROM memory_enabled_intervals
    WHERE workspace_id = ? AND conversation_id = ? AND started_at < ? AND (ended_at IS NULL OR ended_at > ?) LIMIT 1`);
  const insert = db.prepare('INSERT INTO memory_global_evidence VALUES (?, ?, ?, ?, ?, ?)');
  const evidence = db.prepare(`SELECT sources FROM memory_global_evidence
    WHERE workspace_id = ? AND kind = ? AND record_id = ? AND revision = ?`);
  function trace(workspaceId, conversationId, turns) {
    const active = grant.get(workspaceId);
    if (!active || !turns.length) return;
    const sources = [];
    for (const turn of turns) {
      if (turn.outcome !== 'completed' || !turn.entries.length || !turn.entries.some(row => row.role === 'user')) return;
      const dates = turn.entries.map(row => Date.parse(row.occurredAt));
      const begin = Math.min(...dates);
      const end = Date.parse(turn.settledAt);
      if (!Number.isFinite(begin) || !Number.isFinite(end) || begin <= active.startedAt
          || dates.some(date => date > end) || !covers.get(workspaceId, conversationId, begin, end)) return;
      sources.push({ conversationId, turnId: turn.id, digest: digestTurn(turn) });
    }
    return { grantId: active.id, sources };
  }
  return {
    grant: workspaceId => grant.get(workspaceId),
    observePreference(workspaceId, conversationId, enabled, at) {
      if (enabled) addInterval.run(workspaceId, conversationId, at);
      else closeInterval.run(at, workspaceId, conversationId);
    },
    trace,
    save(workspaceId, kind, id, revision, trace) {
      if (trace && grant.get(workspaceId)?.id === trace.grantId) insert.run(workspaceId, kind, id, revision,
        trace.grantId, JSON.stringify(trace));
    },
    get(workspaceId, kind, id, revision) {
      const row = evidence.get(workspaceId, kind, id, revision);
      if (row) return JSON.parse(row.sources);
    },
    forget(conversationId) {
      db.prepare(`DELETE FROM memory_global_evidence WHERE EXISTS (SELECT 1 FROM json_each(sources, '$.sources')
        WHERE json_extract(value, '$.conversationId') = ?)`).run(conversationId);
      db.prepare('DELETE FROM memory_enabled_intervals WHERE conversation_id = ?').run(conversationId);
    },
    remove(workspaceId, kind, id) {
      db.prepare('DELETE FROM memory_global_evidence WHERE workspace_id = ? AND kind = ? AND record_id = ?').run(workspaceId, kind, id);
    },
    reconcile(ids) {
      for (const table of ['memory_global_evidence', 'memory_enabled_intervals', 'memory_global_grants']) {
        db.prepare(`DELETE FROM ${table} WHERE workspace_id NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
      }
    },
  };
}

export function matchingTurn(source, turn) {
  return turn?.id === source.turnId && digestTurn(turn) === source.digest;
}

export function combineEvidence(target, addition) {
  if (!addition || target.grantId !== addition.grantId) return false;
  for (const source of addition.sources) {
    const index = target.sources.findIndex(item => item.conversationId === source.conversationId && item.turnId === source.turnId);
    if (index < 0) target.sources.push(source);
    else if (target.sources[index].digest !== source.digest) return false;
  }
  for (const reference of addition.records ?? []) {
    target.records ??= [];
    if (!target.records.some(item => item.kind === reference.kind && item.id === reference.id && item.revision === reference.revision)) {
      target.records.push(reference);
    }
  }
  return true;
}
