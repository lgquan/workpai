import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { actionSchema, ledgerReadInput, sessionIdSchema } from './schema.mjs';
import { openProjectTaskStore } from './store.mjs';

const defaults = {
  goal: null, acceptance: [], status: 'pending', progress: null, nextStep: null, blocker: null, notes: null, priority: null,
  schedule: null, dueOn: null, completedOn: null, assignee: null, groupId: null,
  milestone: null, tags: [], replacementTaskId: null, archived: false,
};
const planDefaults = { goal: null, acceptance: [], status: 'pending', progress: null, nextStep: null, blocker: null,
  completedOn: null, replacementTaskId: null, archived: false };
const localDate = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (status, message) => Object.assign(new Error(message), { status });
const missingTask = () => failure(404, '找不到当前会话可见的项目任务。');
const missingGroup = () => failure(404, '找不到当前会话可见的分组。');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function evidenceKey(item, origin) {
  if (item.kind === 'git') return [item.kind, item.repository, item.hash];
  if (item.kind === 'link') return [item.kind, item.url];
  if (item.kind === 'file') return [item.kind, origin, item.path];
  return [item.kind, item.source.conversationId, item.source.messageId, item.ref ?? item.handoffId];
}

function buildView(events, allowed, used) {
  const groups = new Map();
  const tasks = new Map();
  for (const event of events) {
    if (!event.sources.every(id => allowed.has(id))) continue;
    const { entity, at, fields, origin, id, actor, note, planId, evidence, source } = event;
    if (event.kind === 'group-deleted') {
      groups.delete(entity);
      continue;
    }
    if (event.kind === 'group') {
      used?.add(origin);
      groups.set(entity, { id: entity, revision: id, name: fields.name, updatedAt: at });
      continue;
    }
    let task = tasks.get(entity);
    if (event.newPlan) {
      // Partial revisions inherit only from a visible parent, even after a chat is removed.
      if (event.revisedFrom && event.revisedFrom !== task?.planId) continue;
      if (!task) {
        task = { id: entity, plans: new Map(), history: [], conversationIds: new Set() };
        tasks.set(entity, task);
      }
      const previous = task.plans.get(task.planId)?.fields ?? defaults;
      const initial = { ...previous, ...planDefaults };
      if (event.revisedFrom) {
        initial.goal = previous.goal;
        initial.acceptance = previous.acceptance;
        initial.archived = previous.archived;
      }
      task.plans.set(planId, { id: planId, fields: initial, evidence: new Map(), createdAt: at });
      task.planId = planId;
    }
    const plan = task?.plans.get(planId);
    if (!plan) continue;
    const priorStatus = plan.fields.status;
    Object.assign(plan.fields, fields);
    if (plan.fields.status !== 'completed') plan.fields.completedOn = null;
    if (!['blocked', 'paused'].includes(plan.fields.status)) plan.fields.blocker = null;
    if (fields.status === 'completed' && priorStatus !== 'completed' && fields.nextStep === undefined) {
      plan.fields.nextStep = null;
    }
    for (const item of evidence) {
      const evidenceId = JSON.stringify(evidenceKey(item, origin));
      plan.evidence.delete(evidenceId);
      plan.evidence.set(evidenceId, { ...item, conversationId: origin, recordedAt: at });
    }
    for (const source of event.sources) task.conversationIds.add(source);
    task.updatedAt = at;
    task.revision = id;
    task.history.push({ revision: id, planId, at, actor, conversationId: origin, fields,
      ...(note && { note }), ...(source && { source }) });
  }
  return { groups, tasks };
}

function visibleFields(fields, view) {
  return { ...fields, groupId: view.groups.has(fields.groupId) ? fields.groupId : null,
    replacementTaskId: view.tasks.has(fields.replacementTaskId) ? fields.replacementTaskId : null };
}

function taskResult(task, view, detail = false) {
  const active = task.plans.get(task.planId);
  const evidence = [...active.evidence.values()].reverse();
  const base = { id: task.id, revision: task.revision, planId: task.planId, updatedAt: task.updatedAt,
    conversationIds: [...task.conversationIds], ...visibleFields(active.fields, view),
    gitCommits: evidence.filter(item => item.kind === 'git'),
    artifacts: evidence.filter(item => ['git', 'file', 'link', 'artifact'].includes(item.kind)) };
  if (!detail) return base;
  return { ...base, plans: [...task.plans.values()].map(plan => ({ id: plan.id, createdAt: plan.createdAt,
    ...visibleFields(plan.fields, view), evidence: [...plan.evidence.values()] })),
  history: task.history.map(change => {
    const visible = visibleFields(change.fields, view);
    return { ...change, fields: Object.fromEntries(Object.keys(change.fields).map(key => [key, visible[key]])) };
  }) };
}

const searchable = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const countedOnBoard = row => !row.archived && row.status !== 'cancelled' && row.status !== 'superseded';
const isOverdue = (row, today) => row.status !== 'completed' && row.dueOn !== null && row.dueOn < today;
const compareDue = (a, b) => (a.dueOn ?? '9999-99-99').localeCompare(b.dueOn ?? '9999-99-99');
const compareUpdated = (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
const sortedGroups = view => [...view.groups.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

function listTasks(view, input, conversationId, today, assistant = false) {
  const counts = {};
  const query = searchable(input.query);
  const matches = [];
  for (const task of view.tasks.values()) {
    const row = taskResult(task, view);
    if (countedOnBoard(row)) {
      counts[row.status] = (counts[row.status] ?? 0) + 1;
    }
    if ((input.status && row.status !== input.status) || (input.groupId !== undefined && row.groupId !== input.groupId)
        || (input.archived !== undefined && row.archived !== input.archived)
        || (input.overdue && (!countedOnBoard(row) || !isOverdue(row, today)))
        || (input.related && !task.conversationIds.has(conversationId))) continue;
    if (query && ![row.id, row.title, row.goal, ...row.acceptance, row.progress, row.nextStep, row.blocker,
      row.notes, row.assignee, row.milestone, ...row.tags, view.groups.get(row.groupId)?.name,
      ...[...task.plans.values()].flatMap(plan => [...plan.evidence.values()].flatMap(item => [item.label, item.hash, item.path, item.url, item.ref]))]
      .some(value => searchable(value).includes(query))) continue;
    if (assistant) Object.assign(row, currentRecord(task));
    matches.push(row);
  }
  matches.sort((a, b) => (input.sort === 'due' && compareDue(a, b))
    || (input.sort === 'completed' && (b.completedOn ?? '').localeCompare(a.completedOn ?? ''))
    || compareUpdated(a, b));
  const end = input.offset + input.limit;
  return { tasks: matches.slice(input.offset, end), total: matches.length, counts, groups: sortedGroups(view),
    nextOffset: end < matches.length ? end : null };
}

function overviewTasks(view, today, assistant = false) {
  let updatedAt;
  const emptyStats = () => ({ total: 0, completed: 0, unfinished: 0, overdue: 0, byStatus: {} });
  const summary = emptyStats();
  const groups = new Map(sortedGroups(view).map(({ id, name }) => [id, { id, name, ...emptyStats() }]));
  const ungrouped = { id: null, name: '未分组', ...emptyStats() };
  const highlights = { blocked: [], inReview: [], overdue: [] };
  function count(stats, status, overdue) {
    stats.total++;
    stats.byStatus[status] = (stats.byStatus[status] ?? 0) + 1;
    if (status === 'completed') stats.completed++;
    else stats.unfinished++;
    if (overdue) stats.overdue++;
  }
  for (const task of view.tasks.values()) {
    const fields = task.plans.get(task.planId).fields;
    if (!countedOnBoard(fields)) continue;
    const { title, status, dueOn } = fields;
    const overdue = isOverdue(fields, today);
    const group = groups.get(fields.groupId) ?? ungrouped;
    count(summary, status, overdue);
    count(group, status, overdue);
    const item = { id: task.id, title, status, groupId: group.id, dueOn, updatedAt: task.updatedAt };
    if (assistant) {
      Object.assign(item, currentRecord(task));
      if (!updatedAt || item.updatedAt > updatedAt) updatedAt = item.updatedAt;
    }
    if (status === 'blocked') highlights.blocked.push(item);
    if (status === 'in_review') highlights.inReview.push(item);
    if (overdue) highlights.overdue.push(item);
  }
  for (const [key, items] of Object.entries(highlights)) {
    highlights[key] = items.sort((a, b) => compareDue(a, b) || compareUpdated(a, b)).slice(0, 8);
  }
  if (ungrouped.total) groups.set(null, ungrouped);
  return { asOf: today, ...(updatedAt && { updatedAt }), summary, groups: [...groups.values()], highlights };
}

function currentRecord(task) {
  const change = task.history.findLast(entry => entry.planId === task.planId);
  return { conversationId: change.conversationId, actor: change.actor, updatedAt: change.at };
}

function assistantTask(row, plan) {
  const { id, title, status, updatedAt, groupId, archived, dueOn, completedOn, assignee } = row;
  const result = { id, title, status, updatedAt, groupId, archived, dueOn, completedOn, assignee };
  const excerpt = (value, length) => {
    if (!value || value.length <= length) return value;
    result.truncated = true;
    return value.slice(0, length) + '…';
  };
  for (const key of ['goal', 'progress', 'blocker', 'nextStep']) result[key] = excerpt(row[key], plan ? 1200 : 180);
  if (plan) {
    const references = [...plan.evidence.values()].filter(item => item.kind === 'message');
    result.sources = references.slice(-3).reverse().map(item => item.source);
    result.planId = row.planId;
    result.notes = excerpt(row.notes, 800);
    result.acceptance = row.acceptance.map(item => excerpt(item, 240));
    result.artifacts = row.artifacts.slice(0, 3);
    if (row.artifacts.length > 3 || references.length > 3) result.truncated = true;
  }
  return result;
}

export function createProjectTasks(dataRoot, { workspaceFor, authorizeSession, accessibleConversationIds, validateEvidence, isStandalone, now = Date.now }) {
  let database;
  let closed = false;
  function store(write = false) {
    if (closed) throw failure(503, '项目台账已关闭。');
    if (!database && (write || existsSync(join(dataRoot, 'project-tasks', 'state.sqlite')))) {
      database = openProjectTaskStore(dataRoot);
    }
    return database;
  }
  function readView(db, workspaceId, allowed) {
    return buildView(db.events(workspaceId), allowed);
  }
  function readResult(view, kind, entity) {
    if (kind === 'group-deleted') return { deletedGroupId: entity };
    if (kind === 'group') {
      const group = view.groups.get(entity);
      if (!group) throw missingGroup();
      return { group };
    }
    const task = view.tasks.get(entity);
    if (!task) throw missingTask();
    return { task: taskResult(task, view, true) };
  }

  function readForAssistant(workspaceId, conversationIds, raw, used) {
    const input = ledgerReadInput(raw, 8);
    const allowed = new Set(accessibleConversationIds(workspaceId).filter(id => conversationIds.has(id)));
    const db = isStandalone?.(workspaceId) ? undefined : store();
    const enabled = db?.status(workspaceId).enabled ?? false;
    const view = buildView(db?.events(workspaceId) ?? [], allowed, used);
    // The answer depends on earlier changes too, even if only the latest chat is linked.
    if (used) {
      for (const task of view.tasks.values()) {
        if (input.taskId && input.taskId !== task.id) continue;
        if (input.action === 'overview' && !countedOnBoard(task.plans.get(task.planId).fields)) continue;
        for (const id of task.conversationIds) used.add(id);
      }
    }
    const today = localDate.format(new Date(now()));
    if (input.action === 'overview') {
      const overview = overviewTasks(view, today, true);
      return { enabled, ...overview, groups: overview.groups.slice(0, 20), groupCount: overview.groups.length,
        truncated: overview.groups.length > 20 };
    }
    if (input.action === 'get') {
      const task = view.tasks.get(input.taskId);
      if (!task) throw missingTask();
      const row = taskResult(task, view);
      return { enabled, task: { ...assistantTask(row, task.plans.get(task.planId)), ...currentRecord(task) },
        groupName: view.groups.get(row.groupId)?.name };
    }
    const { tasks, total, nextOffset } = listTasks(view, input, undefined, today, true);
    return { enabled, total, nextOffset,
      tasks: tasks.map(row => ({ ...assistantTask(row), actor: row.actor, conversationId: row.conversationId,
        groupName: view.groups.get(row.groupId)?.name })) };
  }

  async function command(sessionId, raw, { signal, actor = 'user', workspaceId, turn, enabledRevision } = {}) {
    const conversationId = sessionIdSchema.parse(sessionId);
    const input = actionSchema.parse(raw);
    const workspace = workspaceFor(conversationId);
    if (!workspace || isStandalone?.(workspace.id) || !await authorizeSession(conversationId, workspace, signal)) {
      throw failure(404, '请从已登记的项目会话访问任务台账。');
    }
    if (workspaceId !== undefined && workspace.id !== workspaceId) throw failure(409, '会话的项目已变化，请在下一轮重新操作。');
    function checkScope() {
      signal?.throwIfAborted();
      const latest = workspaceFor(conversationId);
      if (latest?.id !== workspace.id || latest.path !== workspace.path) {
        throw failure(409, '当前会话的项目已变化，请重新打开任务台账。');
      }
      return latest;
    }
    checkScope();
    const visibleSources = () => new Set(accessibleConversationIds(workspace.id, conversationId));
    let db = store(input.action === 'configure' && input.enabled);
    const status = db?.status(workspace.id) ?? { enabled: false, revision: 0 };
    if (input.action === 'status') return { workspaceId: workspace.id, ...status };
    if (input.action === 'configure') {
      if (actor !== 'user') throw failure(403, '项目记录开关由用户控制。');
      db?.transaction(() => db.configure(workspace.id, input.enabled));
      return { workspaceId: workspace.id, ...(db?.status(workspace.id) ?? status) };
    }
    if (input.action === 'list' || input.action === 'get' || input.action === 'overview') {
      const view = buildView(db?.events(workspace.id) ?? [], visibleSources());
      if (input.action === 'get') return readResult(view, 'task', input.taskId);
      const today = input.action === 'overview' || input.overdue ? localDate.format(new Date(now())) : undefined;
      if (input.action === 'overview') return overviewTasks(view, today);
      return { ...listTasks(view, input, conversationId, today), ...status };
    }
    const deletingGroup = input.action === 'deleteGroup';
    if (deletingGroup && actor !== 'user') throw failure(403, '请在看板中删除分组。');
    if (actor !== 'user' && !status.enabled) throw failure(409, '请先开启项目记录。');
    if (enabledRevision !== undefined && status.revision !== enabledRevision) throw failure(409, '项目记录开关已变化，请在下一轮重新操作。');
    db ??= store(true);

    const sources = [...new Set([conversationId, ...(input.evidence ?? []).flatMap(item => item.source ? [item.source.conversationId] : [])])];
    function checkSources() {
      const allowed = visibleSources();
      if (!sources.every(id => allowed.has(id))) {
        throw failure(404, '找不到当前会话可引用的任务证据。');
      }
      return allowed;
    }
    checkSources();
    const evidence = [];
    // The running input is bound by the host and may not be in settled history yet.
    const currentMessage = turn && { conversationId, messageId: 'user:' + turn };
    for (const item of input.evidence ?? []) {
      const isCurrent = item.kind === 'message' && item.source.conversationId === currentMessage?.conversationId
        && item.source.messageId === currentMessage.messageId;
      evidence.push(isCurrent ? item : await validateEvidence(item, { workspace, conversationId, signal }));
    }
    checkScope();
    const allowed = checkSources();

    return db.transaction(() => {
      if (actor !== 'user' && db.status(workspace.id).revision !== (enabledRevision ?? status.revision)) {
        throw failure(409, '项目记录开关已变化，请在下一轮重新操作。');
      }
      const view = readView(db, workspace.id, allowed);
      const fingerprint = digest(canonical({ actor, input }));
      const previous = db.request(workspace.id, conversationId, input.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw failure(409, '该变更标识已被其他请求使用。');
        return readResult(view, previous.kind, previous.entity);
      }
      const isGroup = deletingGroup || input.action === 'createGroup' || input.action === 'renameGroup';
      const kind = deletingGroup ? 'group-deleted' : isGroup ? 'group' : 'task';
      const entity = input.groupId ?? input.taskId ?? randomUUID();
      const existing = isGroup ? view.groups.get(entity) : view.tasks.get(entity);
      if (input.expectedRevision !== undefined) {
        if (!existing) throw isGroup ? missingGroup() : missingTask();
        if (input.expectedRevision !== existing.revision) throw failure(409, '记录已更新，请读取最新版本后重试。');
      }
      const timestamp = new Date(now());
      const fields = deletingGroup ? {} : isGroup ? { name: input.name } : { ...input.fields };
      const payload = { fields, note: input.note, ...(currentMessage && { source: currentMessage }) };
      if (!isGroup) {
        if (actor === 'worker' && input.action === 'createTask' && [...view.tasks.values()].some(task => {
          const current = task.plans.get(task.planId).fields;
          return countedOnBoard(current) && searchable(current.title) === searchable(fields.title)
            && (!current.goal || !fields.goal || searchable(current.goal) === searchable(fields.goal));
        })) throw failure(409, '已有同名事项，请按标题查询并沿用 taskId。独立事项请明确区分标题或目标。');
        if (fields.groupId && !view.groups.has(fields.groupId)) throw missingGroup();
        if (fields.replacementTaskId && (fields.replacementTaskId === entity || !view.tasks.has(fields.replacementTaskId))) {
          throw failure(400, '请选择另一条可见任务作为接替事项。');
        }
        if (input.planId && !existing.plans.has(input.planId)) throw failure(404, '找不到当前会话可见的方案版本。');
        if (input.planId && input.action !== 'addEvidence' && input.planId !== existing.planId) {
          throw failure(409, '现行方案已变化。请核对新方案，旧方案的进展可单独补充证据。');
        }
        const current = existing?.plans.get(existing.planId).fields;
        const reviseCompleted = input.action === 'updateTask' && current.status === 'completed'
          && ((fields.goal !== undefined && fields.goal !== current.goal)
            || (fields.acceptance !== undefined && JSON.stringify(fields.acceptance) !== JSON.stringify(current.acceptance)));
        if (reviseCompleted) {
          payload.revisedFrom = existing.planId;
          if (!fields.status || fields.status === 'completed') fields.status = 'in_review';
        }
        const newPlan = reviseCompleted || input.action === 'createTask' || input.action === 'revisePlan';
        const planId = newPlan ? randomUUID() : (input.planId ?? existing.planId);
        const previousStatus = newPlan ? planDefaults.status : existing.plans.get(planId).fields.status;
        if (fields.status === 'completed' && previousStatus !== 'completed') {
          fields.completedOn ??= localDate.format(timestamp);
        } else if ((fields.status ?? previousStatus) !== 'completed' && (fields.completedOn || previousStatus === 'completed')) {
          fields.completedOn = null;
        }
        Object.assign(payload, { planId, newPlan, evidence });
      }
      const id = randomUUID();
      const at = timestamp.toISOString();
      db.append({ id, workspace: workspace.id, entity, kind, origin: conversationId, sources: deletingGroup ? [] : sources,
        requestId: input.requestId, fingerprint, at, actor, payload });
      return readResult(readView(db, workspace.id, allowed), kind, entity);
    });
  }

  function sessionTasks(workspaceId, visible) {
    if (isStandalone?.(workspaceId)) return [];
    const allowed = new Set(accessibleConversationIds(workspaceId).filter(id => visible.has(id)));
    const view = buildView(store()?.events(workspaceId) ?? [], allowed);
    const rows = [];
    for (const task of view.tasks.values()) {
      const { archived, title, goal, progress, nextStep, status, tags } = task.plans.get(task.planId).fields;
      if (archived) continue;
      rows.push({ id: task.id, ...currentRecord(task), title, goal, progress, nextStep, status, tags,
        dependencies: [...task.conversationIds] });
    }
    return rows.sort(compareUpdated);
  }

  return { command, readForAssistant, sessionTasks,
    forgetConversation: id => store()?.forgetConversation(id), close() {
    closed = true;
    database?.close();
    database = undefined;
  } };
}
