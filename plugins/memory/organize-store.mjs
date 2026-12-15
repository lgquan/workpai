export function createMemoryOrganizeStore(db, transaction, tokenize, globalAccess) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_segments (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      finished_at TEXT NOT NULL, recorded_at TEXT NOT NULL, turn_ids TEXT NOT NULL, dependencies TEXT NOT NULL, document TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_segments_timeline ON memory_segments(workspace_id, conversation_id, finished_at);
    CREATE INDEX IF NOT EXISTS memory_segments_project_details ON memory_segments(workspace_id, finished_at DESC, id)
      WHERE json_type(document, '$.project') = 'object';
    CREATE TABLE IF NOT EXISTS memory_organizer_batches (
      workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL, batch_id TEXT NOT NULL, turn_ids TEXT NOT NULL,
      attempt_count INTEGER NOT NULL, status TEXT NOT NULL, next_attempt_at INTEGER,
      started_at TEXT, updated_at TEXT NOT NULL, error_code TEXT, error_category TEXT, error_stage TEXT,
      model_provider TEXT, model_name TEXT, model_route_id TEXT,
      PRIMARY KEY (workspace_id, conversation_id, batch_id)
    );
    CREATE TABLE IF NOT EXISTS memory_organizer_usage (
      workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL, batch_id TEXT NOT NULL,
      samples TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, conversation_id, batch_id)
    );
    CREATE INDEX IF NOT EXISTS memory_organizer_batches_recent ON memory_organizer_batches(workspace_id, conversation_id, updated_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_segment_search USING fts5(segment_id UNINDEXED, terms);
    INSERT INTO memory_segment_search(memory_segment_search, rank)
      SELECT 'secure-delete', 1 WHERE NOT EXISTS (SELECT 1 FROM memory_segment_search_config WHERE k = 'secure-delete');
    CREATE TABLE IF NOT EXISTS memory_organizer_sessions (workspace_id TEXT PRIMARY KEY, context TEXT NOT NULL);
  `);
  const getSession = db.prepare('SELECT context FROM memory_organizer_sessions WHERE workspace_id = ?');
  const saveSession = db.prepare(`INSERT INTO memory_organizer_sessions VALUES (?, ?)
    ON CONFLICT (workspace_id) DO UPDATE SET context = excluded.context`);
  const accessible = 'NOT EXISTS (SELECT 1 FROM json_each(s.dependencies) WHERE value NOT IN (SELECT value FROM json_each(?)))';
  const latest = db.prepare(`SELECT s.document FROM memory_segments s WHERE s.workspace_id = ?
    AND (? IS NULL OR s.conversation_id = ?) AND ${accessible} ORDER BY s.finished_at DESC, s.id DESC LIMIT ?`);
  const lastOrganized = db.prepare(`SELECT max(s.recorded_at) AS date FROM memory_segments s WHERE s.workspace_id = ?
    AND (? IS NULL OR s.conversation_id = ?) AND ${accessible}`);
  const search = db.prepare(`SELECT s.document FROM memory_segment_search
    JOIN memory_segments s ON s.id = memory_segment_search.segment_id
    WHERE memory_segment_search MATCH ? AND s.workspace_id = ? AND (? IS NULL OR s.conversation_id = ?) AND ${accessible}
    ORDER BY bm25(memory_segment_search), s.finished_at DESC, s.id LIMIT 8`);
  function searchExpression(query) {
    const terms = [...new Set(tokenize(query).split(' ').filter(Boolean))].slice(0, 60);
    return terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR ');
  }
  // Standalone workspaces have one visible conversation. Check the timeline index without loading documents.
  const summarizedSessions = db.prepare(`SELECT c.value AS id FROM json_each(?) c WHERE EXISTS (
    SELECT 1 FROM memory_segments s WHERE s.workspace_id = c.key AND s.conversation_id = c.value
      AND NOT EXISTS (SELECT 1 FROM json_each(s.dependencies) d WHERE d.value <> c.value))`);
  const matchingSessions = db.prepare(`SELECT DISTINCT s.conversation_id AS id FROM memory_segment_search
    JOIN memory_segments s ON s.id = memory_segment_search.segment_id WHERE memory_segment_search MATCH ?`);
  const globalSearch = db.prepare(`SELECT s.document FROM memory_segment_search
    JOIN memory_segments s ON s.id = memory_segment_search.segment_id
    WHERE memory_segment_search MATCH ? AND s.workspace_id = ? AND ${accessible}
      AND s.finished_at >= ? AND json_extract(s.document, '$.startedAt') <= ?
    ORDER BY bm25(memory_segment_search), s.finished_at DESC, s.id LIMIT ?`);
  const findSegment = db.prepare('SELECT document FROM memory_segments WHERE workspace_id = ? AND id = ?');
  const processedTurns = db.prepare(`SELECT t.value AS id FROM memory_segments s, json_each(s.turn_ids) t
    WHERE s.workspace_id = ? AND s.conversation_id = ?`);
  const insertSegment = db.prepare('INSERT INTO memory_segments VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING');
  const insertSearch = db.prepare('INSERT INTO memory_segment_search VALUES (?, ?)');
  const deleteSearch = db.prepare('DELETE FROM memory_segment_search WHERE segment_id = ?');
  const deleteSegment = db.prepare('DELETE FROM memory_segments WHERE id = ?');
  const listContexts = db.prepare('SELECT workspace_id AS workspaceId, context FROM memory_organizer_sessions');
  const preference = db.prepare('SELECT enabled FROM memory_session_preferences WHERE workspace_id = ? AND session_id = ?');
  const getBatch = db.prepare(`SELECT batch_id AS batchId, turn_ids AS turnIds, attempt_count AS attemptCount, status,
    next_attempt_at AS nextAttemptAt, started_at AS startedAt, updated_at AS updatedAt,
    error_code AS errorCode, error_category AS errorCategory, error_stage AS errorStage,
    model_provider AS modelProvider, model_name AS modelName, model_route_id AS modelRouteId
    FROM memory_organizer_batches WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const latestBatchQuery = db.prepare(`SELECT batch_id AS batchId, turn_ids AS turnIds, attempt_count AS attemptCount, status,
    next_attempt_at AS nextAttemptAt, started_at AS startedAt, updated_at AS updatedAt,
    error_code AS errorCode, error_category AS errorCategory, error_stage AS errorStage,
    model_provider AS modelProvider, model_name AS modelName, model_route_id AS modelRouteId
    FROM memory_organizer_batches WHERE workspace_id = ? AND conversation_id = ?
    ORDER BY updated_at DESC, batch_id DESC LIMIT 1`);
  const batchRows = db.prepare(`SELECT workspace_id AS workspaceId, conversation_id AS conversationId,
    batch_id AS batchId, turn_ids AS turnIds, attempt_count AS attemptCount, status,
    next_attempt_at AS nextAttemptAt, started_at AS startedAt, updated_at AS updatedAt,
    error_code AS errorCode, error_category AS errorCategory, error_stage AS errorStage,
    model_provider AS modelProvider, model_name AS modelName, model_route_id AS modelRouteId
    FROM memory_organizer_batches WHERE status = 'retry_wait' ORDER BY next_attempt_at`);
  const insertBatch = db.prepare(`INSERT INTO memory_organizer_batches
    (workspace_id, conversation_id, batch_id, turn_ids, attempt_count, status, next_attempt_at, started_at, updated_at,
      error_code, error_category, error_stage, model_provider, model_name, model_route_id)
    VALUES (?, ?, ?, ?, 1, 'running', NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    ON CONFLICT (workspace_id, conversation_id, batch_id) DO UPDATE SET
      turn_ids = excluded.turn_ids, attempt_count = memory_organizer_batches.attempt_count + 1,
      status = 'running', next_attempt_at = NULL, started_at = excluded.started_at, updated_at = excluded.updated_at,
      error_code = NULL, error_category = NULL, error_stage = NULL,
      model_provider = excluded.model_provider, model_name = excluded.model_name, model_route_id = excluded.model_route_id`);
  const updateBatch = db.prepare(`UPDATE memory_organizer_batches SET status = ?, next_attempt_at = ?, updated_at = ?,
    error_code = ?, error_category = ?, error_stage = ? WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const recoverRunning = db.prepare(`UPDATE memory_organizer_batches SET status = CASE WHEN attempt_count >= ? THEN 'failed' ELSE 'retry_wait' END,
    next_attempt_at = CASE WHEN attempt_count >= ? THEN NULL ELSE ? END, error_code = 'INTERRUPTED',
    error_category = 'interrupted', error_stage = 'recovery', updated_at = ? WHERE status = 'running'`);
  const resetBatch = db.prepare(`UPDATE memory_organizer_batches SET status = 'queued', attempt_count = 0, next_attempt_at = ?,
    updated_at = ?, error_code = NULL, error_category = NULL, error_stage = NULL WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const updateBatchModelQuery = db.prepare(`UPDATE memory_organizer_batches SET model_provider = ?, model_name = ?, model_route_id = ?
    WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const completeBatchRow = db.prepare(`UPDATE memory_organizer_batches SET status = 'completed', next_attempt_at = NULL,
    updated_at = ?, error_code = NULL, error_category = NULL, error_stage = NULL
    WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const getUsage = db.prepare(`SELECT samples FROM memory_organizer_usage
    WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const saveUsage = db.prepare(`INSERT INTO memory_organizer_usage VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, conversation_id, batch_id) DO UPDATE SET
      samples = excluded.samples, updated_at = excluded.updated_at`);
  const deleteUsage = db.prepare(`DELETE FROM memory_organizer_usage
    WHERE workspace_id = ? AND conversation_id = ? AND batch_id = ?`);
  const deleteBatches = db.prepare('DELETE FROM memory_organizer_batches WHERE conversation_id = ?');
  const documents = rows => rows.map(row => JSON.parse(row.document));
  const processed = (workspaceId, conversationId) => new Set(processedTurns.all(workspaceId, conversationId).map(row => row.id));

  function removeSegments(rows) {
    for (const { id } of rows) {
      deleteSearch.run(id);
      deleteSegment.run(id);
    }
  }

  return {
    processed,
    batch: (workspaceId, conversationId, batchId) => getBatch.get(workspaceId, conversationId, batchId),
    latestBatch: (workspaceId, conversationId) => latestBatchQuery.get(workspaceId, conversationId),
    usage(workspaceId, conversationId, batchId) {
      const row = getUsage.get(workspaceId, conversationId, batchId);
      return row ? JSON.parse(row.samples) : [];
    },
    saveUsage(workspaceId, conversationId, batchId, samples, at) {
      saveUsage.run(workspaceId, conversationId, batchId, JSON.stringify(samples), new Date(at).toISOString());
    },
    retryBatches: () => batchRows.all(),
    startBatch(workspaceId, conversationId, batchId, turnIds, at, model) {
      insertBatch.run(workspaceId, conversationId, batchId, JSON.stringify(turnIds), new Date(at).toISOString(),
        new Date(at).toISOString(), model?.provider ?? null, model?.model ?? null, model?.key ?? null);
      return getBatch.get(workspaceId, conversationId, batchId);
    },
    updateBatchModel(workspaceId, conversationId, batchId, model) {
      updateBatchModelQuery.run(model.provider ?? null, model.model ?? null, model.key ?? null,
        workspaceId, conversationId, batchId);
    },
    failBatch(workspaceId, conversationId, batchId, { status, nextAttemptAt, at, errorCode, errorCategory, errorStage }) {
      updateBatch.run(status, nextAttemptAt, new Date(at).toISOString(), errorCode, errorCategory, errorStage,
        workspaceId, conversationId, batchId);
    },
    completeBatch(workspaceId, conversationId, batchId, at) {
      completeBatchRow.run(new Date(at).toISOString(), workspaceId, conversationId, batchId);
    },
    recover(at, maxAttempts) {
      recoverRunning.run(maxAttempts, maxAttempts, at, new Date(at).toISOString());
    },
    retryBatch(workspaceId, conversationId, batchId, at) {
      return resetBatch.run(at, new Date(at).toISOString(), workspaceId, conversationId, batchId).changes > 0;
    },
    recent(workspace, limit, conversationId = null) {
      return documents(latest.all(workspace.id, conversationId, conversationId, JSON.stringify(workspace.conversationIds), limit));
    },
    sessionSummaries(workspace) {
      // One indexed lookup per session, even when the project spans years of conversations.
      return documents(db.prepare(`SELECT s.document FROM json_each(?) c JOIN memory_segments s ON s.id IN (
        SELECT m.id FROM memory_segments m WHERE m.workspace_id = ? AND m.conversation_id = c.value
        ORDER BY m.finished_at DESC LIMIT 2) WHERE ${accessible}`)
        .all(JSON.stringify(workspace.conversationIds), workspace.id, JSON.stringify(workspace.conversationIds)));
    },
    projectDetails(workspace) {
      return documents(db.prepare(`SELECT s.document FROM memory_segments s WHERE s.workspace_id = ?
        AND json_type(s.document, '$.project') = 'object' AND ${accessible}
        ORDER BY s.finished_at DESC, s.id LIMIT 8`).all(workspace.id, JSON.stringify(workspace.conversationIds)));
    },
    lastOrganizedAt(workspace, conversationId = null) {
      return lastOrganized.get(workspace.id, conversationId, conversationId, JSON.stringify(workspace.conversationIds))?.date ?? undefined;
    },
    search(workspace, query, conversationId = null) {
      const terms = [...new Set(tokenize(query).split(' ').filter(Boolean))].slice(0, 60);
      if (!terms.length) return [];
      return documents(search.all(terms.map(term => `"${term}"`).join(' OR '), workspace.id,
        conversationId, conversationId, JSON.stringify(workspace.conversationIds)));
    },
    summarizedSessions(workspaces) {
      const rows = summarizedSessions.all(JSON.stringify(Object.fromEntries(workspaces)));
      return new Set(rows.map(row => row.id));
    },
    matchingSessions(query) {
      const expression = searchExpression(query);
      return new Set(expression ? matchingSessions.all(expression).map(row => row.id) : []);
    },
    globalSearch(workspace, { query, from, to }, limit) {
      const expression = searchExpression(query);
      if (!expression) return [];
      return documents(globalSearch.all(expression, workspace.id, JSON.stringify(workspace.conversationIds), from, to, limit));
    },
    get(workspaceId, id) {
      const row = findSegment.get(workspaceId, id);
      return row && JSON.parse(row.document);
    },
    reviewCatalog(workspaceId) {
      return db.prepare(`SELECT s.id, s.conversation_id AS conversationId, s.finished_at AS sourceAt,
        json_extract(s.document, '$.startedAt') AS startedAt
        FROM memory_segments s WHERE s.workspace_id = ? ORDER BY s.finished_at, s.id`).all(workspaceId);
    },
    context(workspaceId) {
      const row = getSession.get(workspaceId);
      return row && JSON.parse(row.context);
    },
    contexts() { return listContexts.all().map(row => ({ workspaceId: row.workspaceId, ...JSON.parse(row.context) })); },
    saveContext(workspaceId, context) { saveSession.run(workspaceId, JSON.stringify(context)); },
    commit(workspaceId, turnIds, segment, context, batchId, trace) {
      return transaction(db, () => {
        const { id, conversationId, finishedAt, recordedAt, dependencies } = segment;
        if (preference.get(workspaceId, segment.conversationId)?.enabled !== 1) return false;
        const seen = processed(workspaceId, conversationId);
        if (turnIds.some(turnId => seen.has(turnId))) return false;
        const result = insertSegment.run(id, workspaceId, conversationId, finishedAt, recordedAt, JSON.stringify(turnIds),
          JSON.stringify(dependencies), JSON.stringify(segment));
        if (!result.changes) return false;
        const text = [segment.title, segment.summary, ...segment.tags, segment.project?.purpose,
          ...(segment.project?.aliases ?? []), ...(segment.project?.technologies ?? []),
          ...segment.items.flatMap(item => [item.title, item.text])].join('\n');
        insertSearch.run(id, tokenize(text));
        globalAccess?.save(workspaceId, 'segment', id, 1, trace);
        saveSession.run(workspaceId, JSON.stringify(context));
        completeBatchRow.run(new Date(context.at).toISOString(), workspaceId, conversationId, batchId);
        deleteUsage.run(workspaceId, conversationId, batchId);
        return true;
      });
    },
    forget(conversationId) {
      removeSegments(db.prepare(`SELECT id FROM memory_segments s
        WHERE EXISTS (SELECT 1 FROM json_each(s.dependencies) WHERE value = ?)`).all(conversationId));
      deleteBatches.run(conversationId);
      db.prepare('DELETE FROM memory_organizer_usage WHERE conversation_id = ?').run(conversationId);
    },
    reconcile(ids) {
      removeSegments(db.prepare('SELECT id FROM memory_segments WHERE workspace_id NOT IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(ids)));
      db.prepare('DELETE FROM memory_organizer_sessions WHERE workspace_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
      db.prepare('DELETE FROM memory_organizer_batches WHERE workspace_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
      db.prepare('DELETE FROM memory_organizer_usage WHERE workspace_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    },
  };
}
