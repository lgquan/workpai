import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryOrganizeStore } from './organize-store.mjs';
import { createGlobalAccessStore } from './workspace/global-access.mjs';

export function messageDigest({ role, occurredAt, text }) {
  return createHash('sha256').update(JSON.stringify([role, occurredAt, text])).digest('hex');
}

function transaction(db, write) {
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

export function openMemoryStore(dataRoot, tokenize, workspaceSessions = []) {
  const directory = join(dataRoot, 'memory');
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'workspace.sqlite'), { timeout: 5000 });
  let organize;
  let globalAccess;
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS memory_sources (
        workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
        role TEXT NOT NULL, occurred_at TEXT NOT NULL, digest TEXT NOT NULL,
        PRIMARY KEY (workspace_id, conversation_id, message_id)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks USING fts5(
        terms, excerpt UNINDEXED, workspace_id UNINDEXED, conversation_id UNINDEXED, message_id UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 0'
      );
      INSERT INTO memory_chunks(memory_chunks, rank)
        SELECT 'secure-delete', 1 WHERE NOT EXISTS (SELECT 1 FROM memory_chunks_config WHERE k = 'secure-delete');
      CREATE TABLE IF NOT EXISTS memory_decisions (
        workspace_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL,
        body TEXT NOT NULL, state TEXT NOT NULL, recorded_at TEXT NOT NULL, source_refs TEXT NOT NULL,
        scope_conversation_id TEXT,
        PRIMARY KEY (workspace_id, id, revision)
      );
      CREATE TABLE IF NOT EXISTS memory_index_progress (
        workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL, indexed_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS memory_preferences (workspace_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_session_preferences (
        workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, enabled INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS memory_session_sharing (
        workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, shared INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS memory_app_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), organizer_model TEXT,
        default_enabled INTEGER NOT NULL, default_shared INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO memory_app_settings (id, organizer_model, default_enabled, default_shared)
        VALUES (1, NULL, 0, 1);
      CREATE TABLE IF NOT EXISTS memory_preference_migrations (version INTEGER PRIMARY KEY);
    `);
    const migrated = db.prepare('SELECT 1 FROM memory_preference_migrations WHERE version = 1').get();
    if (!migrated) transaction(db, () => {
      const oldPreferences = db.prepare('SELECT workspace_id FROM memory_preferences WHERE enabled = 1').all();
      const enabledWorkspaces = new Set(oldPreferences.map(row => row.workspace_id));
      const insert = db.prepare('INSERT OR IGNORE INTO memory_session_preferences VALUES (?, ?, 1)');
      for (const { id, sessionIds } of workspaceSessions) {
        if (!enabledWorkspaces.has(id)) continue;
        for (const sessionId of sessionIds) insert.run(id, sessionId);
      }
      db.prepare('DELETE FROM memory_preferences').run();
      db.prepare('INSERT INTO memory_preference_migrations VALUES (1)').run();
    });
    const decisionColumns = new Set(db.prepare('PRAGMA table_info(memory_decisions)').all().map(column => column.name));
    if (!decisionColumns.has('scope_conversation_id')) {
      db.exec('ALTER TABLE memory_decisions ADD COLUMN scope_conversation_id TEXT');
    }
    const defaults = db.prepare('SELECT default_enabled AS enabled, default_shared AS shared FROM memory_app_settings WHERE id = 1').get();
    const seedPreference = db.prepare('INSERT OR IGNORE INTO memory_session_preferences VALUES (?, ?, ?)');
    const seedSharing = db.prepare('INSERT OR IGNORE INTO memory_session_sharing VALUES (?, ?, ?)');
    transaction(db, () => {
      for (const { id: workspaceId, sessionIds } of workspaceSessions) {
        for (const sessionId of sessionIds) {
          seedPreference.run(workspaceId, sessionId, defaults.enabled);
          seedSharing.run(workspaceId, sessionId, defaults.shared);
        }
      }
    });
    globalAccess = createGlobalAccessStore(db);
    organize = createMemoryOrganizeStore(db, transaction, tokenize, globalAccess);
  } catch (error) {
    db.close();
    throw error;
  }

  const sourceRows = db.prepare('SELECT message_id, digest FROM memory_sources WHERE workspace_id = ? AND conversation_id = ?');
  const upsertSource = db.prepare(`INSERT INTO memory_sources VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, conversation_id, message_id) DO UPDATE SET
    role = excluded.role, occurred_at = excluded.occurred_at, digest = excluded.digest`);
  const removeSource = db.prepare('DELETE FROM memory_sources WHERE workspace_id = ? AND conversation_id = ? AND message_id = ?');
  const removeChunks = db.prepare('DELETE FROM memory_chunks WHERE workspace_id = ? AND conversation_id = ? AND message_id = ?');
  const insertChunk = db.prepare('INSERT INTO memory_chunks VALUES (?, ?, ?, ?, ?)');
  const updateProgress = db.prepare(`INSERT INTO memory_index_progress VALUES (?, ?, ?)
    ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET indexed_at = excluded.indexed_at`);
  const insertDecision = db.prepare(`INSERT INTO memory_decisions
    (workspace_id, id, revision, title, body, state, recorded_at, source_refs, scope_conversation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const decisionHistory = db.prepare(`SELECT id, revision, title, body, state, recorded_at AS recordedAt,
      source_refs AS sourceRefs, scope_conversation_id AS scopeConversationId
    FROM memory_decisions WHERE workspace_id = ? AND id = ? ORDER BY revision DESC`);
  const allDecisionVersions = db.prepare(`SELECT id, revision, title, body, state, recorded_at AS recordedAt,
    source_refs AS sourceRefs, scope_conversation_id AS scopeConversationId
    FROM memory_decisions WHERE workspace_id = ? ORDER BY id, revision DESC`);

  function terms(text) {
    // Preserve components of paths and model identifiers which the word segmenter can group across punctuation.
    const identifiers = text.match(/[A-Za-z0-9]+(?:[._/\\:-][A-Za-z0-9]+)+/gu) ?? [];
    return [tokenize(text), ...identifiers.map(identifier => identifier.toLowerCase().replace(/[^a-z0-9]+/gu, ' '))].join(' ');
  }

  function result(row) {
    return { ...row, sourceRefs: JSON.parse(row.sourceRefs) };
  }

  return {
    organize,
    globalAccess,
    enabled(workspaceId, sessionId) {
      return db.prepare('SELECT enabled FROM memory_session_preferences WHERE workspace_id = ? AND session_id = ?')
        .get(workspaceId, sessionId)?.enabled === 1;
    },
    setEnabled(workspaceId, sessionId, enabled, at = Date.now()) {
      transaction(db, () => {
        db.prepare(`INSERT INTO memory_session_preferences VALUES (?, ?, ?)
          ON CONFLICT (workspace_id, session_id) DO UPDATE SET enabled = excluded.enabled`)
          .run(workspaceId, sessionId, Number(enabled));
        globalAccess.observePreference(workspaceId, sessionId, enabled, at);
      });
    },
    shared(workspaceId, sessionId) {
      return db.prepare('SELECT shared FROM memory_session_sharing WHERE workspace_id = ? AND session_id = ?')
        .get(workspaceId, sessionId)?.shared !== 0;
    },
    setShared(workspaceId, sessionId, shared) {
      db.prepare(`INSERT INTO memory_session_sharing VALUES (?, ?, ?)
        ON CONFLICT (workspace_id, session_id) DO UPDATE SET shared = excluded.shared`)
        .run(workspaceId, sessionId, Number(shared));
    },
    ensureSessionDefaults(workspaceId, sessionId, at = Date.now()) {
      const defaults = db.prepare('SELECT default_enabled AS enabled, default_shared AS shared FROM memory_app_settings WHERE id = 1').get();
      transaction(db, () => {
        const added = db.prepare('INSERT OR IGNORE INTO memory_session_preferences VALUES (?, ?, ?)')
          .run(workspaceId, sessionId, defaults.enabled);
        if (added.changes && defaults.enabled) globalAccess.observePreference(workspaceId, sessionId, true, at);
        db.prepare('INSERT OR IGNORE INTO memory_session_sharing VALUES (?, ?, ?)').run(workspaceId, sessionId, defaults.shared);
      });
    },
    settings() {
      const row = db.prepare(`SELECT organizer_model AS organizerModel, default_enabled AS defaultEnabled,
        default_shared AS defaultShared FROM memory_app_settings WHERE id = 1`).get();
      return { organizerModel: row.organizerModel ? JSON.parse(row.organizerModel) : null,
        defaultEnabled: row.defaultEnabled === 1, defaultShared: row.defaultShared === 1 };
    },
    setSettings({ organizerModel, defaultEnabled, defaultShared }) {
      db.prepare(`UPDATE memory_app_settings SET organizer_model = ?, default_enabled = ?, default_shared = ? WHERE id = 1`)
        .run(organizerModel ? JSON.stringify(organizerModel) : null, Number(defaultEnabled), Number(defaultShared));
    },
    deleteDecisionVersions(workspaceId, id, expectedRevision, revisions) {
      if (!revisions.includes(expectedRevision)) return 0;
      return transaction(db, () => {
        const existing = new Set(decisionHistory.all(workspaceId, id).map(row => row.revision));
        if (revisions.some(revision => !existing.has(revision))) return 0;
        const removed = db.prepare(`DELETE FROM memory_decisions WHERE workspace_id = ? AND id = ?
          AND revision IN (SELECT value FROM json_each(?))`).run(workspaceId, id, JSON.stringify(revisions)).changes;
        if (removed) globalAccess.remove(workspaceId, 'decision', id);
        return removed;
      });
    },
    index(workspaceId, conversationId, entries, complete) {
      return transaction(db, () => {
        const previous = new Map(sourceRows.all(workspaceId, conversationId).map(row => [row.message_id, row.digest]));
        let changed = 0;
        for (const { id, text, role, occurredAt } of entries) {
          const digest = messageDigest({ role, occurredAt, text });
          const old = previous.get(id);
          previous.delete(id);
          if (old === digest) continue;
          if (old) removeChunks.run(workspaceId, conversationId, id);
          upsertSource.run(workspaceId, conversationId, id, role, occurredAt, digest);
          for (let offset = 0; offset < text.length; offset += 900) {
            const excerpt = text.slice(offset, offset + 1100);
            insertChunk.run(terms(excerpt), excerpt, workspaceId, conversationId, id);
            if (offset + 1100 >= text.length) break;
          }
          changed++;
        }
        if (complete) {
          for (const id of previous.keys()) {
            removeChunks.run(workspaceId, conversationId, id);
            removeSource.run(workspaceId, conversationId, id);
            changed++;
          }
          updateProgress.run(workspaceId, conversationId, new Date().toISOString());
        }
        return changed;
      });
    },
    sourceDigest(workspaceId, conversationId, messageId) {
      return db.prepare('SELECT digest FROM memory_sources WHERE workspace_id = ? AND conversation_id = ? AND message_id = ?')
        .get(workspaceId, conversationId, messageId)?.digest;
    },
    search(workspaceId, eligibleIds, query, limit) {
      const tokens = [...new Set(terms(query).split(' ').filter(Boolean))].slice(0, 60);
      if (!tokens.length || !eligibleIds.length) return [];
      const expression = tokens.map(token => `"${token}"`).join(' OR ');
      // Select the best matching chunk of each message before applying the result limit.
      return db.prepare(`WITH ranked AS MATERIALIZED (
        SELECT c.conversation_id AS conversationId, c.message_id AS messageId, c.excerpt, s.role, s.occurred_at AS occurredAt,
          bm25(memory_chunks) AS rank, instr(lower(c.excerpt), lower(?)) > 0 AS exact_match
        FROM memory_chunks c JOIN memory_sources s USING (workspace_id, conversation_id, message_id)
        WHERE memory_chunks MATCH ? AND c.workspace_id = ? AND c.conversation_id IN (SELECT value FROM json_each(?))
      ), best AS (
        SELECT *, row_number() OVER (PARTITION BY conversationId, messageId ORDER BY exact_match DESC, rank) AS choice
        FROM ranked
      ) SELECT conversationId, messageId, excerpt, role, occurredAt FROM best WHERE choice = 1
        ORDER BY exact_match DESC, rank, occurredAt DESC, conversationId, messageId LIMIT ?`)
        .all(query, expression, workspaceId, JSON.stringify(eligibleIds), limit);
    },
    decisionHistory(workspaceId, id) { return decisionHistory.all(workspaceId, id).map(result); },
    decisionVersions(workspaceId) { return allDecisionVersions.all(workspaceId).map(result); },
    reviewDecisionCatalog(workspaceId) {
      return db.prepare(`SELECT d.id, d.revision, d.recorded_at AS sourceAt,
        coalesce(d.scope_conversation_id, json_extract(d.source_refs, '$[0].conversationId')) AS conversationId
        FROM memory_decisions d WHERE d.workspace_id = ? AND d.state = 'active'
          AND d.revision = (SELECT max(x.revision) FROM memory_decisions x WHERE x.workspace_id = d.workspace_id AND x.id = d.id)
        ORDER BY d.recorded_at, d.id`).all(workspaceId);
    },
    writeDecision(workspaceId, { id = randomUUID(), expectedRevision = 0, title, body, state, sourceRefs, scopeConversationId, trace }) {
      return transaction(db, () => {
        const latest = decisionHistory.get(workspaceId, id);
        if ((latest?.revision ?? 0) !== expectedRevision || (!latest && state === 'revoked')) return;
        const revision = expectedRevision + 1;
        const recordedAt = new Date().toISOString();
        insertDecision.run(workspaceId, id, revision, title ?? latest?.title, body ?? latest?.body,
          state, recordedAt, JSON.stringify(sourceRefs), scopeConversationId ?? null);
        if (state === 'active') globalAccess.save(workspaceId, 'decision', id, revision, trace);
        return result(decisionHistory.get(workspaceId, id));
      });
    },
    forgetConversation(conversationId) {
      transaction(db, () => {
        for (const table of ['memory_chunks', 'memory_sources', 'memory_index_progress']) {
          db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(conversationId);
        }
        const sharing = db.prepare('SELECT shared FROM memory_session_sharing WHERE session_id = ?').get(conversationId);
        if (sharing?.shared === 0) {
          db.prepare(`DELETE FROM memory_decisions WHERE EXISTS (
            SELECT 1 FROM json_each(memory_decisions.source_refs) ref
            WHERE json_extract(ref.value, '$.conversationId') = ?
          ) OR scope_conversation_id = ?`).run(conversationId, conversationId);
        }
        const hasDecisionReferences = db.prepare(`SELECT 1 FROM memory_decisions, json_each(source_refs) ref
          WHERE json_extract(ref.value, '$.conversationId') = ? LIMIT 1`).get(conversationId);
        if (!hasDecisionReferences) db.prepare('DELETE FROM memory_session_sharing WHERE session_id = ?').run(conversationId);
        db.prepare('DELETE FROM memory_session_preferences WHERE session_id = ?').run(conversationId);
        globalAccess.forget(conversationId);
        organize.forget(conversationId);
      });
    },
    reconcileWorkspaces(ids) {
      transaction(db, () => {
        for (const table of ['memory_chunks', 'memory_sources', 'memory_index_progress', 'memory_decisions', 'memory_preferences',
          'memory_session_preferences', 'memory_session_sharing']) {
          db.prepare(`DELETE FROM ${table} WHERE workspace_id NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
        }
        organize.reconcile(ids);
        globalAccess.reconcile(ids);
      });
    },
    close() { db.close(); },
  };
}
