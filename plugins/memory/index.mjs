import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { messageDigest, openMemoryStore } from './store.mjs';
import { createWorkspaceMemoryScope } from './workspace/index.mjs';
import { createMemoryOrganizer } from './organize.mjs';
import { combineEvidence, matchingTurn } from './workspace/global-access.mjs';

const id = z.string().min(1).max(512);
const modelSelection = z.strictObject({ provider: id, model: id }).nullable();
const settingsSchema = z.strictObject({ organizerModel: modelSelection, defaultEnabled: z.boolean(), defaultShared: z.boolean().optional() });
const reference = z.strictObject({ conversationId: id, messageId: id });
const decision = z.strictObject({
  id: id.optional(), expectedRevision: z.number().int().nonnegative().optional(),
  title: z.string().trim().min(1).max(180).optional(), body: z.string().trim().min(1).max(12_000).optional(),
  state: z.enum(['active', 'revoked']).default('active'), sourceRefs: z.array(reference).min(1).max(24),
}).refine(input => input.state === 'active' ? input.title && input.body : input.id);

export function createWorkspaceMemory(dataRoot, { tokenize, organization, validateOrganizerModel, listOrganizerModels, shareWorkspace = false, ...dependencies }) {
  const scope = createWorkspaceMemoryScope(dependencies);
  const isStandalone = id => Boolean(dependencies.isStandalone?.(dependencies.workspaceRegistry.get(id)));
  const projectIds = () => scope.workspaceIds().filter(id => !isStandalone(id));
  const refreshes = new Map();
  const indexed = new Map();
  const generations = new Map();
  let store;
  let closed = false;
  let organizer;
  let evidenceGeneration = 0;
  const globalListeners = new Set();
  const now = organization?.now ?? Date.now;
  function changedGlobalEvidence() {
    evidenceGeneration += 1;
    for (const listener of globalListeners) listener();
  }

  function open() {
    if (closed) throw new Error('工作区记忆已关闭。');
    return store ??= openMemoryStore(dataRoot, tokenize, scope.workspaceIds().map(id => {
      const workspace = scope.get(id);
      return { id, sessionIds: workspace?.conversationIds ?? [] };
    }));
  }

  function registered(workspaceId) {
    const workspace = scope.get(workspaceId);
    if (!workspace) throw Object.assign(new Error('找不到工作区。'), { status: 404 });
    return workspace;
  }

  function accessibleConversationIds(workspaceId, requesterConversationId) {
    const workspace = registered(workspaceId);
    if (requesterConversationId && !workspace.conversationIds.includes(requesterConversationId)) {
      throw Object.assign(new Error('找不到当前会话。'), { status: 404 });
    }
    if (shareWorkspace) return workspace.conversationIds;
    const database = existingStore();
    return workspace.conversationIds.filter(conversationId => conversationId === requesterConversationId
      || (database?.shared(workspaceId, conversationId) ?? true));
  }

  function sourceIsAccessible(workspaceId, requesterConversationId, sourceConversationId) {
    return accessibleConversationIds(workspaceId, requesterConversationId).includes(sourceConversationId);
  }

  function decisionAccess(workspaceId, requesterConversationId) {
    const workspace = registered(workspaceId);
    const currentIds = new Set(workspace.conversationIds);
    const accessibleIds = new Set(accessibleConversationIds(workspaceId, requesterConversationId));
    const database = existingStore();
    const retainedSourceAccessible = conversationId => {
      const sourceWorkspace = scope.forConversation(conversationId);
      return !currentIds.has(conversationId) && (!sourceWorkspace || sourceWorkspace.id === workspaceId)
        && (database?.shared(workspaceId, conversationId) ?? true);
    };
    const sourceAccessible = conversationId => accessibleIds.has(conversationId) || retainedSourceAccessible(conversationId);
    return record => record.sourceRefs.length > 0
      && (!record.scopeConversationId || sourceAccessible(record.scopeConversationId))
      && record.sourceRefs.every(source => sourceAccessible(source.conversationId));
  }

  function accessibleDecisionHistory(workspaceId, decisionId, requesterConversationId) {
    const versions = open().decisionHistory(workspaceId, id.parse(decisionId));
    const canRead = decisionAccess(workspaceId, requesterConversationId);
    return versions.filter(canRead);
  }

  function belongsToConversation(record, conversationId) {
    return record.scopeConversationId === conversationId
      || (!record.scopeConversationId && record.sourceRefs.some(source => source.conversationId === conversationId));
  }

  function refreshConversation(workspaceId, conversationId, signal) {
    const key = conversationId;
    const pending = refreshes.get(key) ?? Promise.resolve();
    const next = pending.catch(() => undefined).then(async () => {
      if (closed) return;
      const generation = generations.get(key);
      const snapshot = await scope.read(workspaceId, conversationId, signal);
      if (closed || !snapshot || generations.get(key) !== generation) return;
      const changed = open().index(workspaceId, conversationId, snapshot.entries, snapshot.complete);
      if (snapshot.complete) indexed.set(key, workspaceId);
      return { changed, complete: snapshot.complete };
    });
    refreshes.set(key, next);
    return next.finally(() => {
      if (refreshes.get(key) === next) {
        refreshes.delete(key);
        generations.delete(key);
      }
    });
  }

  function existingStore() {
    return store || (existsSync(join(dataRoot, 'memory', 'workspace.sqlite')) ? open() : undefined);
  }

  function currentEvidence(database, workspaceId, kind, id, revision) {
    const evidence = database?.globalAccess.get(workspaceId, kind, id, revision);
    const workspace = evidence && scope.get(workspaceId);
    if (!workspace || evidence.sources.some(source => !workspace.conversationIds.includes(source.conversationId))) return;
    for (const reference of [{ kind, id, revision }, ...(evidence.records ?? [])]) {
      if (!database.globalAccess.get(workspaceId, reference.kind, reference.id, reference.revision)) return;
      if (reference.kind === 'decision') {
        const latest = database.decisionHistory(workspaceId, reference.id)[0];
        if (latest?.revision !== reference.revision || latest.state !== 'active') return;
      } else if (!database.organize.get(workspaceId, reference.id)) return;
    }
    return evidence;
  }

  async function sourcesMatch(workspaceId, trace, signal, snapshots) {
    const sources = Map.groupBy(trace.sources, source => source.conversationId);
    for (const [conversationId, refs] of sources) {
      signal?.throwIfAborted();
      if (!snapshots.has(conversationId)) {
        try {
          const snapshot = await scope.read(workspaceId, conversationId, signal);
          snapshots.set(conversationId, new Map(snapshot?.turns.map(turn => [turn.id, turn])));
        } catch (error) {
          signal?.throwIfAborted();
          snapshots.set(conversationId, new Map());
        }
      }
      if (refs.some(ref => !matchingTurn(ref, snapshots.get(conversationId).get(ref.turnId)))) return false;
    }
    signal?.throwIfAborted();
    return true;
  }

  async function verifyGlobalEvidence(workspaceId, kind, id, revision, signal, snapshots = new Map()) {
    const database = existingStore();
    const initial = currentEvidence(database, workspaceId, kind, id, revision);
    if (initial && await sourcesMatch(workspaceId, initial, signal, snapshots)
      && currentEvidence(database, workspaceId, kind, id, revision)?.grantId === initial.grantId) return initial;
  }

  function currentGlobalRecord(database, workspaceId, kind, id, revision) {
    const workspace = database && scope.get(workspaceId);
    if (!workspace) return;
    if (kind === 'message') {
      const [conversationId, messageId, digest] = JSON.parse(id);
      if (!digest || !sourceIsAccessible(workspaceId, undefined, conversationId)
          || database.sourceDigest(workspaceId, conversationId, messageId) !== digest) return;
      return { references: [{ conversationId, messageId, digest }], grantId: 0 };
    }
    const record = kind === 'decision' ? database.decisionHistory(workspaceId, id)[0] : database.organize.get(workspaceId, id);
    if (!record || (kind === 'decision' ? record.revision !== revision || record.state !== 'active' : revision !== 1)) return;
    const references = [...record.sourceRefs ?? [], ...(record.items ?? []).flatMap(item => item.sourceRefs ?? [])];
    const sourceSessions = [...new Set([record.conversationId ?? record.scopeConversationId,
      ...record.dependencies ?? [], ...references.map(ref => ref.conversationId)].filter(Boolean))];
    if (!references.length || sourceSessions.some(sessionId => !workspace.conversationIds.includes(sessionId)
        || (!shareWorkspace && !database.shared(workspaceId, sessionId)))) return;
    const recorded = database.globalAccess.get(workspaceId, kind, id, revision);
    const evidence = recorded && currentEvidence(database, workspaceId, kind, id, revision);
    if (recorded && !evidence) return;
    if (evidence) {
      for (const { conversationId } of evidence.sources) {
        if (!shareWorkspace && !database.shared(workspaceId, conversationId)) return;
        if (!sourceSessions.includes(conversationId)) sourceSessions.push(conversationId);
      }
    }
    return { record, references, sourceSessions, grantId: evidence?.grantId ?? 0 };
  }

  async function verifyGlobalRecord(database, workspaceId, kind, id, revision, signal, snapshots) {
    const current = currentGlobalRecord(database, workspaceId, kind, id, revision);
    if (!current) return;
    if (current.grantId) {
      if (!await verifyGlobalEvidence(workspaceId, kind, id, revision, signal, snapshots.turns)) return;
    } else {
      for (const [conversationId, refs] of Map.groupBy(current.references, ref => ref.conversationId)) {
        signal?.throwIfAborted();
        if (!snapshots.messages.has(conversationId)) {
          let snapshot;
          try { snapshot = await scope.read(workspaceId, conversationId, signal); }
          catch { signal?.throwIfAborted(); }
          const required = snapshots.digests?.get(conversationId);
          snapshots.messages.set(conversationId, new Map(snapshot?.entries.map(entry =>
            [entry.id, required?.has(entry.id) ? messageDigest(entry) : true])));
        }
        const messages = snapshots.messages.get(conversationId);
        for (const ref of refs) {
          if (!messages.has(ref.messageId) || (ref.digest && messages.get(ref.messageId) !== ref.digest)) return;
        }
      }
    }
    signal?.throwIfAborted();
    const latest = currentGlobalRecord(database, workspaceId, kind, id, revision);
    if (latest?.grantId === current.grantId) return latest;
  }

  const memory = {
    shareWorkspace,
    workspaceFor: scope.forConversation,
    status(workspaceId, conversationId) {
      const workspace = registered(workspaceId);
      if (!workspace.conversationIds.includes(conversationId)) throw Object.assign(new Error('找不到当前会话。'), { status: 404 });
      const database = existingStore();
      const lastBatch = organizer?.latestBatch(conversationId);
      return { workspaceId, conversationId, title: workspace.title, enabled: database?.enabled(workspaceId, conversationId) ?? false,
        shared: shareWorkspace || (database?.shared(workspaceId, conversationId) ?? true),
        organizing: organizer?.status(conversationId) ?? 'idle',
        lastOrganizedAt: database?.organize.lastOrganizedAt(workspace, conversationId),
        ...(lastBatch && ['failed', 'retry_wait'].includes(lastBatch.status) && { lastBatch }),
      };
    },
    setEnabled(workspaceId, conversationId, enabled) {
      const workspace = registered(workspaceId);
      if (!workspace.conversationIds.includes(conversationId)) throw Object.assign(new Error('找不到当前会话。'), { status: 404 });
      open().setEnabled(workspaceId, conversationId, z.boolean().parse(enabled), now());
      if (enabled) organizer?.notify(conversationId, workspace);
      else organizer?.cancel(workspaceId, conversationId);
      return memory.status(workspaceId, conversationId);
    },
    setShared(workspaceId, conversationId, shared) {
      if (shareWorkspace) throw Object.assign(new Error('项目会话的记忆统一在工作区内共享。'), { status: 409 });
      const workspace = registered(workspaceId);
      if (!workspace.conversationIds.includes(conversationId)) throw Object.assign(new Error('找不到当前会话。'), { status: 404 });
      open().setShared(workspaceId, conversationId, z.boolean().parse(shared));
      organizer?.reconcile(false);
      changedGlobalEvidence();
      return memory.status(workspaceId, conversationId);
    },
    settings() {
      const { defaultShared, ...settings } = open().settings();
      return shareWorkspace ? settings : { ...settings, defaultShared };
    },
    async settingsModels() {
      try { return await listOrganizerModels?.() ?? []; }
      catch { return []; }
    },
    async updateSettings(value) {
      const settings = settingsSchema.parse(value);
      if (settings.organizerModel) await validateOrganizerModel?.(settings.organizerModel);
      open().setSettings({ ...settings, defaultShared: shareWorkspace || (settings.defaultShared ?? true) });
      return memory.settings();
    },
    initializeSession(conversationId, workspaceId) {
      const workspace = workspaceId ? registered(workspaceId) : scope.forConversation(conversationId);
      if (!workspace) return false;
      open().ensureSessionDefaults(workspace.id, conversationId, now());
      return true;
    },
    onGlobalChange(listener) {
      globalListeners.add(listener);
      return () => globalListeners.delete(listener);
    },
    globalReviewSourceSaved: changedGlobalEvidence,
    globalReferencesCurrent(references) {
      const database = existingStore();
      return references.every(({ workspaceId, kind, id, revision, grantId }) =>
        currentGlobalRecord(database, workspaceId, kind, id, revision)?.grantId === grantId);
    },
    isStandalone,
    globalReviewCatalog() {
      const database = existingStore();
      if (!database) return [];
      return projectIds().flatMap(workspaceId => {
        const workspace = scope.get(workspaceId);
        if (!workspace) return [];
        const fields = { workspaceId, project: workspace.title };
        return [
          ...database.organize.reviewCatalog(workspaceId).map(row => ({ ...fields, kind: 'segment', revision: 1, ...row })),
          ...database.reviewDecisionCatalog(workspaceId).map(row => ({ ...fields, kind: 'decision', ...row })),
        ].flatMap(row => {
          const source = currentGlobalRecord(database, workspaceId, row.kind, row.id, row.revision);
          return source ? [{ ...row, grantId: source.grantId, sourceSessions: source.sourceSessions }] : [];
        });
      });
    },
    globalReviewProjects() {
      return projectIds().flatMap(id => {
        const workspace = scope.get(id);
        return workspace ? [{ id, title: workspace.title }] : [];
      });
    },
    workspaceName: id => scope.get(id)?.title,
    globalReviewSource(reference) {
      const database = existingStore();
      const { workspaceId, kind, id, revision, grantId } = reference;
      const source = currentGlobalRecord(database, workspaceId, kind, id, revision);
      if (source?.grantId !== grantId) return;
      const record = source?.record;
      if (record) return { title: record.title, text: record.summary ?? record.body, sourceAt: record.finishedAt ?? record.recordedAt };
    },
    async verifyGlobalReferences(references, signal) {
      if (!references.length) return true;
      const database = existingStore();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const generation = evidenceGeneration;
        const snapshots = new Map();
        for (const { workspaceId, kind, id } of references) {
          if (kind !== 'message') continue;
          const [conversationId, messageId] = JSON.parse(id);
          const project = snapshots.get(workspaceId) ?? { turns: new Map(), messages: new Map(), digests: new Map() };
          const required = project.digests.get(conversationId) ?? new Set();
          required.add(messageId);
          project.digests.set(conversationId, required);
          snapshots.set(workspaceId, project);
        }
        let verified = true;
        for (const { workspaceId, kind, id, revision, grantId } of references) {
          const project = snapshots.get(workspaceId) ?? { turns: new Map(), messages: new Map() };
          snapshots.set(workspaceId, project);
          const evidence = await verifyGlobalRecord(database, workspaceId, kind, id, revision, signal, project);
          if (evidence?.grantId === grantId) continue;
          verified = false;
          break;
        }
        if (!memory.globalReferencesCurrent(references)) return false;
        if (generation === evidenceGeneration) return verified;
      }
      throw new Error('项目记忆正在更新，请稍后重试。');
    },
    traceGlobalTurns(workspaceId, conversationId, turns) {
      if (!scope.get(workspaceId)?.conversationIds.includes(conversationId)) return;
      return existingStore()?.globalAccess.trace(workspaceId, conversationId, turns);
    },
    async verifyGlobal(workspaceId, kind, id, revision, signal) {
      const generation = evidenceGeneration;
      const result = await verifyGlobalEvidence(workspaceId, kind, id, revision, signal);
      if (generation === evidenceGeneration) return result;
    },
    async globalEvidenceIsCurrent(workspaceId, trace, signal, conversationId, snapshot) {
      const database = existingStore();
      const generation = evidenceGeneration;
      if (!await sourcesMatch(workspaceId, trace, signal, new Map([[conversationId, new Map(snapshot?.turns.map(turn => [turn.id, turn]))]]))
        || generation !== evidenceGeneration) return false;
      const workspace = scope.get(workspaceId);
      return workspace && database?.globalAccess.grant(workspaceId)?.id === trace.grantId
        && trace.sources.every(source => workspace.conversationIds.includes(source.conversationId))
        && (trace.records ?? []).every(({ kind, id, revision }) => currentEvidence(database, workspaceId, kind, id, revision));
    },
    // Local candidates only. The router verifies the selected references before exposing any text.
    summarizedSessions(workspaces) {
      return existingStore()?.organize.summarizedSessions(workspaces) ?? new Set();
    },
    matchingSessions(query) {
      return existingStore()?.organize.matchingSessions(query) ?? new Set();
    },
    discoveryRecords(workspaceId, visible, query) {
      const database = existingStore();
      if (!database || !visible.size) return [];
      const conversationIds = accessibleConversationIds(workspaceId).filter(id => visible.has(id));
      const workspace = { id: workspaceId, conversationIds };
      const records = [];
      function include(kind, record, revision) {
        const current = currentGlobalRecord(database, workspaceId, kind, record.id, revision);
        if (!current || !current.sourceSessions.every(id => visible.has(id))) return;
        records.push({ record, reference: { workspaceId, kind, id: record.id, revision, grantId: current.grantId } });
      }
      const segments = database.organize.sessionSummaries(workspace);
      if (!isStandalone(workspaceId)) segments.push(...database.organize.projectDetails(workspace));
      if (query) segments.push(...database.organize.globalSearch(workspace, { query, from: '', to: '9999' }, 40));
      for (const segment of new Map(segments.map(row => [row.id, row])).values()) include('segment', segment, 1);
      for (const decision of memory.decisions(workspaceId)) include('decision', decision, decision.revision);
      return records;
    },
    async discoveryMessages(workspaceId, ids, query, signal) {
      const allowed = accessibleConversationIds(workspaceId).filter(id => ids.has(id));
      const { incomplete } = await memory.refresh(workspaceId, { conversationIds: allowed, signal, onlyChanged: true });
      signal.throwIfAborted();
      const database = existingStore();
      const current = new Set(accessibleConversationIds(workspaceId));
      const records = [];
      // Keep one busy chat from crowding out other matches.
      for (const conversationId of allowed) {
        if (!database || !current.has(conversationId)) continue;
        for (const row of database.search(workspaceId, [conversationId], query, 3)) {
          const digest = database.sourceDigest(workspaceId, conversationId, row.messageId);
          records.push({ record: row, reference: { workspaceId, kind: 'message', revision: 1, grantId: 0,
            id: JSON.stringify([conversationId, row.messageId, digest]) } });
        }
      }
      return { records, incomplete: incomplete.length > 0 };
    },
    async searchGlobal({ query, workspaceId, from = '0000-01-01T00:00:00.000Z', to = '9999-12-31T23:59:59.999Z' },
      signal) {
      const database = existingStore();
      const generation = evidenceGeneration;
      const results = [];
      if (!database) return results;
      const terms = [...new Set(tokenize(query).split(' ').filter(Boolean))];
      if (!terms.length) return results;
      const relevance = text => {
        const words = new Set(tokenize(text).split(' '));
        return terms.reduce((score, term) => score + Number(words.has(term)), 0);
      };
      if (workspaceId && isStandalone(workspaceId)) return [];
      for (const id of workspaceId ? [workspaceId] : projectIds()) {
        const workspace = scope.get(id);
        if (!workspace) continue;
        const read = { turns: new Map(), messages: new Map() };
        const find = database.organize.globalSearch({ id, conversationIds: accessibleConversationIds(id) }, { query, from, to }, 24);
        const decisions = database.decisionVersions(id).filter((record, index, rows) =>
          (index === 0 || rows[index - 1].id !== record.id) && record.state === 'active'
          && record.recordedAt >= from && record.recordedAt <= to);
        const options = [
          ...find.map(record => ({ kind: 'segment', record, revision: 1,
            text: record.summary, sourceAt: record.finishedAt, startedAt: record.startedAt })),
          ...decisions.map(record => ({ kind: 'decision', record, revision: record.revision,
            text: record.body, sourceAt: record.recordedAt, startedAt: record.recordedAt })),
        ].map(option => ({ ...option, score: relevance([option.record.title, option.text, ...(option.record.tags ?? []),
          option.record.project?.purpose, ...(option.record.project?.aliases ?? []), ...(option.record.project?.technologies ?? []),
          ...(option.record.items ?? []).flatMap(item => [item.title, item.text])].join(' ')) }))
          .filter(option => option.score).sort((left, right) => right.score - left.score || right.sourceAt.localeCompare(left.sourceAt));
        let count = 0;
        for (const option of options) {
          const { kind, record, revision, text, sourceAt, startedAt, score } = option;
          const verified = await verifyGlobalRecord(database, id, kind, record.id, revision, signal, read);
          if (!verified) continue;
          results.push({ workspaceId: id, project: workspace.title, kind, id: record.id, revision, title: record.title,
            text, sourceAt, startedAt, updatedAt: record.recordedAt, sourceRefs: record.sourceRefs, grantId: verified.grantId, score });
          if (++count >= 6) break;
        }
      }
      if (generation !== evidenceGeneration) return [];
      return results.filter(({ workspaceId, kind, id, revision, grantId }) =>
        currentGlobalRecord(database, workspaceId, kind, id, revision)?.grantId === grantId)
        .sort((left, right) => right.score - left.score || right.sourceAt.localeCompare(left.sourceAt))
        .slice(0, 6).map(({ score, ...result }) => result);
    },
    accessibleConversationIds,
    canReadConversation(workspaceId, requesterConversationId, sourceConversationId) {
      return sourceIsAccessible(workspaceId, requesterConversationId, sourceConversationId);
    },
    retryOrganization(workspaceId, conversationId) {
      const workspace = registered(workspaceId);
      if (!workspace.conversationIds.includes(conversationId)) throw Object.assign(new Error('找不到当前会话。'), { status: 404 });
      if (!organizer?.retry(conversationId)) throw Object.assign(new Error('当前会话没有可重试的记忆批次。'), { status: 409 });
      return memory.status(workspaceId, conversationId);
    },
    invalidate(conversationId) {
      evidenceGeneration += 1;
      indexed.delete(conversationId);
      if (refreshes.has(conversationId)) generations.set(conversationId, (generations.get(conversationId) ?? 0) + 1);
    },
    async refresh(workspaceId, { conversationId, conversationIds, signal, onlyChanged = false } = {}) {
      const current = registered(workspaceId);
      const eligibleIds = conversationId !== undefined ? current.conversationIds.filter(id => id === conversationId)
        : conversationIds ? current.conversationIds.filter(id => conversationIds.includes(id)) : current.conversationIds;
      let changed = 0;
      const incomplete = [];
      for (const sourceId of eligibleIds) {
        signal?.throwIfAborted();
        if (onlyChanged && indexed.get(sourceId) === workspaceId) continue;
        try {
          const result = await refreshConversation(workspaceId, sourceId, signal);
          changed += result?.changed ?? 0;
          if (!result?.complete) incomplete.push(sourceId);
        } catch (error) {
          signal?.throwIfAborted();
          if (conversationId) throw error;
          incomplete.push(sourceId);
        }
      }
      return { changed, incomplete };
    },
    async lookup(workspaceId, query, signal, requesterConversationId) {
      const value = z.string().trim().min(1).max(400).parse(query);
      const initialConversationIds = accessibleConversationIds(workspaceId, requesterConversationId);
      const { incomplete } = await memory.refresh(workspaceId, { conversationIds: initialConversationIds, signal, onlyChanged: true });
      signal?.throwIfAborted();
      const conversationIds = accessibleConversationIds(workspaceId, requesterConversationId);
      const workspace = { ...registered(workspaceId), conversationIds };
      return { decisions: memory.findDecisions(workspaceId, value, requesterConversationId),
        messages: memory.search(workspaceId, value, 12, requesterConversationId),
        segments: open().organize.search(workspace, value), incomplete: incomplete.length > 0 };
    },
    async lookupSession(workspaceId, conversationId, query, signal) {
      const value = z.string().trim().min(1).max(400).parse(query);
      const { incomplete } = await memory.refresh(workspaceId, { conversationId, signal, onlyChanged: true });
      signal?.throwIfAborted();
      const workspace = { ...registered(workspaceId), conversationIds: accessibleConversationIds(workspaceId, conversationId) };
      const terms = [...new Set(tokenize(value).split(' ').filter(Boolean))];
      const decisions = memory.sessionDecisions(workspaceId, conversationId).map(record => {
        const text = `${record.title}\n${record.body}`;
        const tokens = new Set(tokenize(text).split(' '));
        const score = terms.filter(term => tokens.has(term)).length + (text.toLowerCase().includes(value.toLowerCase()) ? 100 : 0);
        return { record, score };
      }).filter(row => row.score).sort((left, right) => right.score - left.score).slice(0, 8).map(row => row.record);
      return { decisions,
        messages: open().search(workspaceId, [conversationId], value, 12),
        segments: open().organize.search(workspace, value, conversationId),
        incomplete: incomplete.length > 0 };
    },
    findDecisions(workspaceId, value, requesterConversationId) {
      const terms = [...new Set(tokenize(value).split(' ').filter(Boolean))];
      return memory.decisions(workspaceId, requesterConversationId).map(record => {
        const text = `${record.title}\n${record.body}`;
        const tokens = new Set(tokenize(text).split(' '));
        const score = terms.filter(term => tokens.has(term)).length + (text.toLowerCase().includes(value.toLowerCase()) ? 100 : 0);
        return { record, score };
      }).filter(row => row.score).sort((a, b) => b.score - a.score).slice(0, 8).map(({ record }) => record);
    },
    search(workspaceId, query, limit = 12, requesterConversationId) {
      const conversationIds = accessibleConversationIds(workspaceId, requesterConversationId);
      return open().search(workspaceId, conversationIds, z.string().trim().min(1).max(400).parse(query),
        z.number().int().min(1).max(50).parse(limit));
    },
    async readOriginal(workspaceId, source, signal, requesterConversationId) {
      const { conversationId, messageId } = reference.parse(source);
      if (!sourceIsAccessible(workspaceId, requesterConversationId, conversationId)) return undefined;
      const original = (await scope.read(workspaceId, conversationId, signal))?.entries.find(row => row.id === messageId);
      return sourceIsAccessible(workspaceId, requesterConversationId, conversationId) ? original : undefined;
    },
    async sourceContext(workspaceId, source, signal, requesterConversationId) {
      const { conversationId, messageId } = reference.parse(source);
      if (!sourceIsAccessible(workspaceId, requesterConversationId, conversationId)) return undefined;
      const snapshot = await scope.read(workspaceId, conversationId, signal);
      if (!snapshot || !sourceIsAccessible(workspaceId, requesterConversationId, conversationId)) return;
      const index = snapshot.turns.findIndex(turn => turn.entries.some(row => row.id === messageId));
      if (index !== -1) {
        return snapshot.turns.slice(Math.max(0, index - 2), index + 3).map(turn => ({ id: turn.id,
          messages: turn.entries.map(row => row.id === messageId ? row : { ...row, text: row.text.slice(0, 2400) }),
        }));
      }
      const position = snapshot.entries.findIndex(row => row.id === messageId);
      if (position === -1) return;
      const neighboring = snapshot.entries.slice(Math.max(0, position - 3), position + 4);
      return [{ id: messageId, messages: neighboring.map(row => row.id === messageId ? row : { ...row, text: row.text.slice(0, 2400) }) }];
    },
    decisions(workspaceId, requesterConversationId) {
      const canRead = decisionAccess(workspaceId, requesterConversationId);
      const seen = new Set();
      const visible = [];
      for (const record of open().decisionVersions(workspaceId)) {
        if (seen.has(record.id) || !canRead(record)) continue;
        seen.add(record.id);
        if (record.state === 'active') visible.push(record);
      }
      return visible;
    },
    sessionDecisions(workspaceId, conversationId) {
      return memory.decisions(workspaceId, conversationId).filter(record => belongsToConversation(record, conversationId));
    },
    segments(workspaceId, requesterConversationId) {
      const workspace = { ...registered(workspaceId), conversationIds: accessibleConversationIds(workspaceId, requesterConversationId) };
      return open().organize.recent(workspace, 50);
    },
    sessionSegments(workspaceId, conversationId) {
      const workspace = { ...registered(workspaceId), conversationIds: accessibleConversationIds(workspaceId, conversationId) };
      return open().organize.recent(workspace, 50, conversationId);
    },
    decisionHistory(workspaceId, decisionId, requesterConversationId) {
      return accessibleDecisionHistory(workspaceId, decisionId, requesterConversationId);
    },
    sessionDecisionHistory(workspaceId, decisionId, conversationId) {
      return accessibleDecisionHistory(workspaceId, decisionId, conversationId)
        .filter(record => belongsToConversation(record, conversationId));
    },
    deleteDecision(workspaceId, decisionId, expectedRevision, requesterConversationId) {
      const versions = accessibleDecisionHistory(workspaceId, decisionId, requesterConversationId);
      if (!versions.length) throw Object.assign(new Error('找不到这条记忆。'), { status: 404 });
      const currentRevision = z.number().int().positive().parse(expectedRevision);
      if (versions[0].revision !== currentRevision) {
        throw Object.assign(new Error('记忆版本已变化，请重新查看。'), { status: 409 });
      }
      const deleted = open().deleteDecisionVersions(workspaceId, id.parse(decisionId), currentRevision,
        versions.map(record => record.revision));
      if (deleted !== versions.length) {
        throw Object.assign(new Error('记忆版本已变化，请重新查看。'), { status: 409 });
      }
      changedGlobalEvidence();
    },
    async writeDecision(workspaceId, value, signal, requesterConversationId) {
      const update = decision.parse(value);
      const registeredIds = new Set(registered(workspaceId).conversationIds);
      if (update.sourceRefs.some(source => !registeredIds.has(source.conversationId))) {
        throw Object.assign(new Error('记忆来源已变化，请重新确认。'), { status: 409 });
      }
      let expectedRevision = update.expectedRevision ?? 0;
      if (update.id && requesterConversationId) {
        const versions = open().decisionHistory(workspaceId, update.id);
        const current = versions.find(decisionAccess(workspaceId, requesterConversationId));
        if (!current) throw Object.assign(new Error('找不到这条记忆。'), { status: 404 });
        if (current.revision !== update.expectedRevision) {
          throw Object.assign(new Error('记忆版本已变化，请重新查看。'), { status: 409 });
        }
        expectedRevision = versions[0].revision;
      }
      const accessibleIds = new Set(accessibleConversationIds(workspaceId, requesterConversationId));
      if (update.sourceRefs.some(source => !accessibleIds.has(source.conversationId))) {
        throw Object.assign(new Error('该原话仅在来源会话中可见，无法用于共享记忆。'), { status: 403 });
      }
      const byConversation = Map.groupBy(update.sourceRefs, source => source.conversationId);
      const grant = existingStore()?.globalAccess.grant(workspaceId);
      let trace = grant && { grantId: grant.id, sources: [] };
      for (const [conversationId, references] of byConversation) {
        const snapshot = await scope.read(workspaceId, conversationId, signal);
        const entries = new Map(snapshot?.entries.map(entry => [entry.id, entry.role]));
        if (references.some(({ messageId }) => entries.get(messageId) !== 'user')) {
          throw Object.assign(new Error('请选择当前工作区中可回查的用户确认消息。'), { status: 409 });
        }
        if (trace) {
          const ids = new Set(references.map(({ messageId }) => messageId));
          const turns = snapshot.turns.filter(turn => turn.entries.some(row => ids.has(row.id)));
          const found = new Set(turns.flatMap(turn => turn.entries.map(row => row.id)));
          if ([...ids].some(id => !found.has(id))
              || !combineEvidence(trace, memory.traceGlobalTurns(workspaceId, conversationId, turns))) trace = undefined;
        }
      }
      const allowed = new Set(registered(workspaceId).conversationIds);
      if (update.sourceRefs.some(source => !allowed.has(source.conversationId))) {
        throw Object.assign(new Error('记忆来源已变化，请重新确认。'), { status: 409 });
      }
      if (update.sourceRefs.some(source => !sourceIsAccessible(workspaceId, requesterConversationId, source.conversationId))) {
        throw Object.assign(new Error('记忆来源共享范围已变化，请重新确认。'), { status: 409 });
      }
      signal?.throwIfAborted();
      const written = open().writeDecision(workspaceId, { ...update, expectedRevision,
        scopeConversationId: requesterConversationId, trace });
      if (!written) throw Object.assign(new Error('记忆版本已变化，请重新查看。'), { status: 409 });
      changedGlobalEvidence();
      return written;
    },
    forgetConversation(conversationId) {
      memory.invalidate(conversationId);
      existingStore()?.forgetConversation(conversationId);
      organizer?.reconcile();
      changedGlobalEvidence();
    },
    reconcileWorkspaces() {
      existingStore()?.reconcileWorkspaces(scope.workspaceIds());
      organizer?.reconcile();
      changedGlobalEvidence();
    },
    startOrganizing() { organizer?.start(); },
    scheduleOrganization(conversationId) { organizer?.notify(conversationId); },
    close() {
      function closeStore() { closed = true; store?.close(); }
      if (organizer) return organizer.close().finally(closeStore);
      closeStore();
    },
  };
  if (organization) organizer = createMemoryOrganizer({ ...organization, dataRoot, scope, memory, store: existingStore });
  return memory;
}
