import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDreamStore } from './dream-store.mjs';
import { createProfileStore } from './profile.mjs';

export function openGlobalMemoryStore(dataRoot, tokenize) {
  const directory = join(dataRoot, 'memory');
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'global.sqlite'), { timeout: 5000 });
  let reviews;
  let profile;
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO settings VALUES (1, 1);
      CREATE TABLE IF NOT EXISTS progress (
        session_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0,
        batch_end INTEGER, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER, failure TEXT,
        explicit_floor INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pending_turns (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, source_id TEXT NOT NULL,
        started_at INTEGER NOT NULL, messages TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS summaries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL, organized_at INTEGER NOT NULL, turn_count INTEGER NOT NULL,
        title TEXT NOT NULL, summary TEXT NOT NULL, tags TEXT NOT NULL, sources TEXT NOT NULL, usage TEXT
      );
      CREATE INDEX IF NOT EXISTS summaries_timeline ON summaries(ended_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS project_context_uses (
        session_id TEXT NOT NULL, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL,
        revision INTEGER NOT NULL, grant_id INTEGER NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY (session_id, workspace_id, kind, record_id, revision, grant_id)
      );
      CREATE TABLE IF NOT EXISTS explicit_sources (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, summary_id INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS summary_terms USING fts5(terms);
      INSERT INTO summary_terms(summary_terms, rank)
        SELECT 'secure-delete', 1 WHERE NOT EXISTS (SELECT 1 FROM summary_terms_config WHERE k = 'secure-delete');
    `);
    const columns = db.prepare('PRAGMA table_info(progress)').all();
    if (!columns.some(column => column.name === 'explicit_floor')) {
      db.exec('ALTER TABLE progress ADD COLUMN explicit_floor INTEGER NOT NULL DEFAULT 0');
    }
    reviews = createDreamStore(db, transaction, tokenize);
    profile = createProfileStore(db, transaction);
  } catch (error) {
    db.close();
    throw error;
  }
  function transaction(write) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const progress = db.prepare(`SELECT cursor, retired, batch_end AS batchEnd, attempts, due, failure, explicit_floor AS explicitFloor
    FROM progress WHERE session_id = ?`);
  const clearPending = db.prepare(`UPDATE progress SET cursor = max(cursor, ?), batch_end = NULL, attempts = 0,
    due = NULL, failure = NULL WHERE session_id = ?`);
  const pending = db.prepare(`SELECT source_id AS sessionId, started_at AS startedAt, messages
    FROM pending_turns WHERE session_id = ? ORDER BY id`);
  const discardCarry = db.prepare('DELETE FROM pending_turns WHERE session_id = ?');
  const fields = `s.id, s.session_id AS sessionId, s.started_at AS startedAt, s.ended_at AS endedAt,
    s.organized_at AS organizedAt, s.turn_count AS turnCount, s.title, s.summary, s.tags, s.sources, s.usage,
    coalesce(p.retired, 0) AS retired`;
  const timeline = db.prepare(`SELECT ${fields} FROM summaries s JOIN progress p ON p.session_id = s.session_id
    WHERE (s.ended_at, s.id) < (?, ?) ORDER BY s.ended_at DESC, s.id DESC LIMIT ?`);
  const byId = db.prepare(`SELECT ${fields} FROM summaries s JOIN progress p ON p.session_id = s.session_id WHERE s.id = ?`);
  const search = db.prepare(`SELECT ${fields} FROM summary_terms JOIN summaries s ON s.id = summary_terms.rowid
    JOIN progress p ON p.session_id = s.session_id
    WHERE summary_terms MATCH ? AND s.ended_at >= ? AND s.started_at <= ?
    ORDER BY bm25(summary_terms), s.ended_at DESC, s.id DESC LIMIT ?`);
  function record({ tags, sources, usage, retired, ...row }) {
    const references = JSON.parse(sources);
    const segments = new Set(references.map(ref => ref.sessionId).filter(id => id && id !== row.sessionId));
    const sourceDeleted = Boolean(retired) || [...segments].some(id => progress.get(id)?.retired !== 0);
    return { ...row, tags: JSON.parse(tags), sources: references, usage: usage ? JSON.parse(usage) : undefined,
      kind: row.turnCount ? 'batch' : 'explicit', sourceDeleted };
  }
  function insertSummary(id, entry) {
    const { lastInsertRowid } = db.prepare(`INSERT INTO summaries
      (session_id, started_at, ended_at, organized_at, turn_count, title, summary, tags, sources, usage)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, entry.startedAt, entry.endedAt, entry.organizedAt, entry.turnCount,
      entry.title, entry.summary, JSON.stringify(entry.tags), JSON.stringify(entry.sources),
      entry.usage ? JSON.stringify(entry.usage) : null);
    db.prepare('INSERT INTO summary_terms(rowid, terms) VALUES (?, ?)')
      .run(lastInsertRowid, tokenize([entry.title, entry.summary, ...entry.tags].join(' ')));
    return Number(lastInsertRowid);
  }
  return {
    reviews,
    profile,
    close: () => db.close(),
    enabled: () => Boolean(db.prepare('SELECT enabled FROM settings WHERE id = 1').get().enabled),
    progress: id => progress.get(id),
    projectUses(id) {
      return db.prepare(`SELECT workspace_id AS workspaceId, kind, record_id AS id, revision, grant_id AS grantId
        FROM project_context_uses WHERE session_id = ?`).all(id);
    },
    hasProjectUses(id) {
      return Boolean(db.prepare('SELECT 1 FROM project_context_uses WHERE session_id = ? LIMIT 1').get(id));
    },
    recordProjectUses(id, seq, records) {
      const insert = db.prepare('INSERT OR IGNORE INTO project_context_uses VALUES (?, ?, ?, ?, ?, ?, ?)');
      transaction(() => {
        for (const record of records) insert.run(id, record.workspaceId, record.kind, record.id, record.revision, record.grantId, seq);
      });
    },
    initialize: (id, cursor) => db.prepare('INSERT OR IGNORE INTO progress(session_id, cursor) VALUES (?, ?)').run(id, cursor),
    resetProgress: (id, cursor) => clearPending.run(cursor, id),
    carried(id) {
      return pending.all(id).map(row => ({ ...row, messages: JSON.parse(row.messages) }));
    },
    discardCarry: id => discardCarry.run(id),
    carry(id, nextId, cursor, turns) {
      transaction(() => {
        // Transfer ownership and advance the old cursor together so repeating a reset is harmless.
        db.prepare('UPDATE pending_turns SET session_id = ? WHERE session_id = ?').run(nextId, id);
        const insert = db.prepare(`INSERT INTO pending_turns(session_id, source_id, started_at, messages)
          VALUES (?, ?, ?, ?)`);
        for (const { startedAt, messages } of turns) {
          const refs = messages.map(({ seq, time, role }) => ({ seq, time, role }));
          insert.run(nextId, id, startedAt, JSON.stringify(refs));
        }
        clearPending.run(cursor, id);
      });
    },
    setEnabled(enabled, id, cursor) {
      transaction(() => {
        db.prepare('UPDATE settings SET enabled = ? WHERE id = 1').run(Number(enabled));
        db.exec('DELETE FROM pending_turns');
        if (id) clearPending.run(cursor, id);
      });
    },
    retire(id) {
      return transaction(() => {
        const removed = db.prepare(`DELETE FROM pending_turns WHERE session_id = ? OR source_id = ?
          RETURNING session_id AS owner`).all(id, id);
        db.prepare('DELETE FROM project_context_uses WHERE session_id = ?').run(id);
        db.prepare(`INSERT INTO progress(session_id, cursor, retired) VALUES (?, 0, 1)
          ON CONFLICT(session_id) DO UPDATE SET retired = 1, batch_end = NULL, attempts = 0, due = NULL, failure = NULL`).run(id);
        return removed;
      });
    },
    begin(id, end) {
      const row = db.prepare(`UPDATE progress SET batch_end = ?, attempts = attempts + 1, failure = NULL, due = NULL
        WHERE session_id = ? RETURNING attempts`).get(end, id);
      return row.attempts;
    },
    failed(id, failure, due) {
      db.prepare('UPDATE progress SET failure = ?, due = ? WHERE session_id = ?').run(failure, due, id);
    },
    retry(id) {
      db.prepare('UPDATE progress SET attempts = 0, failure = NULL, due = NULL WHERE session_id = ?').run(id);
    },
    save(id, cursor, entry) {
      transaction(() => {
        insertSummary(id, entry);
        discardCarry.run(id);
        clearPending.run(cursor, id);
      });
    },
    remember(id, { seq, time, role }, text, organizedAt) {
      return transaction(() => {
        const state = progress.get(id);
        if (!state || state.retired || seq < state.explicitFloor) return { status: 'unavailable' };
        const recorded = db.prepare('SELECT summary_id AS id FROM explicit_sources WHERE session_id = ? AND seq = ?').get(id, seq);
        if (recorded) return byId.get(recorded.id) ? { status: 'already-saved', id: recorded.id } : { status: 'deleted' };
        const title = text.split(/\r?\n/u, 1)[0].trim();
        const summaryId = insertSummary(id, { startedAt: time, endedAt: time, organizedAt, turnCount: 0,
          title: title.length > 60 ? `${title.slice(0, 60)}…` : title, summary: text, tags: [], sources: [{ seq, time, role }] });
        db.prepare('INSERT INTO explicit_sources VALUES (?, ?, ?)').run(id, seq, summaryId);
        return { status: 'saved', id: summaryId };
      });
    },
    list(before, limit) {
      return timeline.all(before?.time ?? Number.MAX_SAFE_INTEGER, before?.id ?? Number.MAX_SAFE_INTEGER, limit).map(record);
    },
    get(id) {
      const row = byId.get(id);
      return row ? record(row) : undefined;
    },
    reviewCatalog() {
      return db.prepare(`SELECT id, started_at AS startedAt, ended_at AS sourceAt FROM summaries ORDER BY ended_at, id`).all();
    },
    search(query, from, to, limit) {
      const keywords = [...new Set(tokenize(query).split(/\s+/u).filter(Boolean))].slice(0, 40);
      const expression = keywords.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
      return expression ? search.all(expression, from, to, limit).map(record) : [];
    },
    remove(id) {
      transaction(() => {
        db.prepare('DELETE FROM global_profile_jobs WHERE summary_id = ?').run(id);
        db.prepare('DELETE FROM summary_terms WHERE rowid = ?').run(id);
        db.prepare('DELETE FROM summaries WHERE id = ?').run(id);
      });
    },
    clear(id, cursor) {
      transaction(() => {
        reviews.clearPersonal();
        db.exec('DELETE FROM global_profile_jobs;');
        db.exec('DELETE FROM summary_terms; DELETE FROM summaries; DELETE FROM explicit_sources; DELETE FROM pending_turns;');
        clearPending.run(cursor, id);
        db.prepare('UPDATE progress SET explicit_floor = max(explicit_floor, ?) WHERE session_id = ?').run(cursor, id);
      });
    },
  };
}
