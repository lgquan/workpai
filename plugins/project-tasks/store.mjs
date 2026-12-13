import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openProjectTaskStore(dataRoot) {
  const directory = join(dataRoot, 'project-tasks');
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'state.sqlite'), { timeout: 5000 });
  try {
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;'
      + 'CREATE TABLE IF NOT EXISTS settings (workspace TEXT PRIMARY KEY, enabled INTEGER NOT NULL, revision INTEGER NOT NULL);'
      + 'CREATE TABLE IF NOT EXISTS changes ('
      + '  seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, entity TEXT NOT NULL, kind TEXT NOT NULL,'
      + '  origin TEXT NOT NULL, sources TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,'
      + '  at TEXT NOT NULL, actor TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE (workspace, origin, request_id)'
      + ');'
      + 'CREATE INDEX IF NOT EXISTS changes_by_workspace ON changes(workspace, seq);'
    );
    const status = db.prepare('SELECT enabled, revision FROM settings WHERE workspace = ?');
    const configure = db.prepare(
      'INSERT INTO settings VALUES (?, ?, 1) ON CONFLICT (workspace) DO UPDATE'
      + ' SET enabled = excluded.enabled, revision = settings.revision + 1 WHERE settings.enabled != excluded.enabled');
    const select = db.prepare('SELECT * FROM changes WHERE workspace = ? ORDER BY seq');
    const selectRequest = db.prepare('SELECT entity, kind, fingerprint FROM changes WHERE workspace = ? AND origin = ? AND request_id = ?');
    const insert = db.prepare(
      'INSERT INTO changes (event_id, workspace, entity, kind, origin, sources, request_id, fingerprint, at, actor, payload)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const forget = db.prepare('DELETE FROM changes WHERE origin = ? OR EXISTS (SELECT 1 FROM json_each(sources) WHERE value = ?)');
    // Group deletion is a workspace change. Keep the marker when its submitting chat is erased.
    const detachGroupDeletion = db.prepare("UPDATE changes SET origin = 'group-deleted:' || event_id WHERE kind = 'group-deleted' AND origin = ?");
    const legacyHandoffs = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'handoffs'").get()
      && db.prepare('DELETE FROM handoffs WHERE origin = ?');
    db.exec('DROP TABLE IF EXISTS pending_review; DROP TABLE IF EXISTS reviewed;');
    function unpack(row) {
      return { id: row.event_id, entity: row.entity, kind: row.kind, origin: row.origin, sources: JSON.parse(row.sources),
        at: row.at, actor: row.actor, ...JSON.parse(row.payload) };
    }
    return {
      status(workspace) {
        const setting = status.get(workspace);
        return { enabled: Boolean(setting?.enabled), revision: setting?.revision ?? 0 };
      },
      configure(workspace, enabled) {
        if (!enabled && !status.get(workspace)) return;
        configure.run(workspace, Number(enabled));
      },
      events(workspace) {
        return select.all(workspace).map(unpack);
      },
      request: (...args) => selectRequest.get(...args),
      append(change) {
        const { id, workspace, entity, kind, origin, sources, requestId, fingerprint, at, actor, payload } = change;
        insert.run(id, workspace, entity, kind, origin, JSON.stringify(sources), requestId, fingerprint, at, actor, JSON.stringify(payload));
      },
      transaction(callback) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = callback();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      forgetConversation(id) {
        this.transaction(() => {
          detachGroupDeletion.run(id);
          forget.run(id, id);
          legacyHandoffs?.run(id);
        });
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
