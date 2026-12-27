import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { permitsWorkerAccess, workerAccessModes } from './access.js';
import { WorkerError } from './errors.js';
import { objectRecord } from './gateway-values.js';
import { resolveWorkerReasoning, type WorkerModelSelection } from './models.js';
import { optionalText, requiredText, taskTitle } from './service-values.js';
import type { Conversation, HistoryOptions, PersonalWorker, Phase, RosterWorker, SessionRead, SessionScope,
  SessionSettingsInput, Settings, SettingsPatch, TemporaryWorker, ViewInput, ViewState, ViewTask, ViewWorker,
  WorkerConfiguration, WorkerGroup, WorkerIdentity, WorkerViewDependencies } from './service-views-types.js';
import { mergeWorkerUsage, type WorkerUsage } from './usage.js';
import { inheritedRowId, planMarkdown, projectMemoryHistory, readWorkerEntries, snapshotHistory,
  type WorkerHistoryRow, type WorkerMessageRow } from './worker-history.js';
import { groupSubagentProgress, latestWorkerChecklist } from './worker-progress.js';
import { panelActivities } from './panel-activities.js';
import { eligibleForFollowUp, waitingFollowUp } from './worker-scheduler.js';
import { assistantEntryId, interruptedProjectTurn, latestNativeRecord, latestSessionContext, pendingStatuses,
  projectWorkerId, sameModel, trackedTask, unsharedSessionIds, workerSessionId } from './worker-session.js';

type EntryOptions = Pick<HistoryOptions, 'compactRecovery' | 'transcriptCache' | 'view'>;

function followUpState(input: ViewInput) {
  return input.state === 'not-delivered' && input.sentAt ? 'unconfirmed' : input.state;
}

export function createWorkerViews(deps: WorkerViewDependencies) {
  const {
    getState, isClosed, planReview,
    running, waitingForAction, publicTask, liveFileApprovals, liveQuestions, liveInteractions,
    requireOpen, requireUnarchived, transaction, stopRevokedAccess, workerOnly, knowledge, permanentWorkers,
    workerOverride, sessionWorker, workerInScope, workerAccess, projectWorker, projectWorkerWorkspace, projectAccess,
    registeredWorkspace, usableWorkspace, workspaces, validateWorkspace, workspaceRegistry, workerRecords,
    configDir, readTranscript, deleteHistory, worktrees, localServices, store, activityTimes,
    models, skillFile, skillEnabled, skillAuthorId, knowledgeAdministratorId, builtinWorkerIds, normalizeCapability,
    listClaudeWorkerSkills, skillCatalog, measuredWorkerPerformance, measuredWorkerToolTime, getTask, getDelegatedTask,
    projectExecutionSnapshot, addMember, freeWorkerName, temporaryWorkerPrompt,
  } = deps;

  function taskView(task: ViewTask) {
    const details = publicTask(task);
    const runtime = running.get(task.id);
    if (task.status === 'running' && runtime?.health?.alert && !waitingForAction(projectPhase(task))) {
      details.health = { ...runtime.health.alert };
    }
    if (task.status === 'running' && runtime?.lastActivityAt) {
      details.lastActivityAt = runtime.lastActivityAt;
      if (runtime.execution) details.execution = { ...runtime.execution };
    }
    return details;
  }

  function routerTaskView(task: ViewTask) {
    const snapshot = task.routerSnapshot;
    const details = snapshot ? structuredClone(snapshot) : taskView(task);
    if (snapshot) delete details.canFollowUp;
    if (task.temporaryAssignment) {
      const worker = getState().workers.find(worker => worker.id === task.workerId);
      if (worker?.temporaryScope) {
        details.temporaryWorker = true;
        if (task.skippedWorkerSaveReminder || worker.temporaryScope.muteSaveReminder) details.workerSaveReminderDismissed = true;
      }
      else if (worker) details.savedWorkerName = worker.name;
    }
    const latestFollowUp = task.chatInputs?.findLast(input => input.followUpRequestId);
    if (latestFollowUp) {
      details.continuation = { text: latestFollowUp.text, state: followUpState(latestFollowUp) };
      if (pendingStatuses.has(task.status)) {
        Object.assign(details, { status: task.status, phase: task.phase ?? task.status, progress: task.progress });
      }
    }
    const runtime = snapshot ? undefined : running.get(task.id);
    const outcome = runtime?.primaryOutcome;
    if (outcome?.activity) {
      details.activity = structuredClone(outcome.activity);
    }
    if (runtime?.sessionId && task.status === 'running' && !outcome && !runtime.controller.signal.aborted) {
      const progress = groupSubagentProgress(task, runtime.sessionId, runtime.promptId);
      if (progress) details.subagentProgress = progress;
    }
    if (task.groupChecklist?.items.length) details.checklist = structuredClone(task.groupChecklist.items);
    const approvals = liveFileApprovals(task, true);
    if (approvals.length) Object.assign(details, { approval: approvals[0], approvals });
    const questions = liveQuestions(task, true);
    if (questions.length) Object.assign(details, { question: questions[0], questions });
    return details;
  }

  function projectPhase(record: ViewTask): Phase {
    const runtime = running.get(record.id);
    let phase: Phase = record.status;
    if (runtime?.controller.signal.aborted) phase = 'stopping';
    else if (runtime?.execution?.stage === 'waiting-workspace-write') phase = 'waiting-workspace-write';
    else if (liveInteractions(record, 'fileApprovals').length) phase = 'approval';
    else if (liveInteractions(record, 'userQuestions').length) phase = 'question';
    else if (record.backgroundTasks?.some(row => row.status === 'running')) phase = 'background';
    else if (record.activity?.some(activity => activity.state === 'running')) phase = 'tool';
    else if (['waiting-model', 'receiving-model', 'receiving-reasoning', 'receiving-text', 'receiving-tool', 'retrying-model'].includes(runtime?.execution?.stage ?? '')) phase = 'model';
    return phase;
  }

  function projectRunSummary(task: ViewTask) {
    const runtime = running.get(task.id);
    const pending = pendingStatuses.has(task.status);
    const phase = pending ? projectPhase(task) : task.status;
    return { conversationId: task.conversationId, runId: task.id, title: task.projectTaskTitle || task.title,
      status: task.status, phase,
      ...(task.backgroundTasks?.length && { backgroundTasks: structuredClone(task.backgroundTasks) }),
      ...(pending && runtime?.health?.alert && !waitingForAction(phase)
        && { health: { ...runtime.health.alert } }),
      stage: pending ? runtime?.execution?.stage : undefined, createdAt: task.createdAt,
      updatedAt: pending && runtime?.lastActivityAt || task.updatedAt };
  }

  // Look up a specific turn even after the next queued message has started.
  function projectRun(cwd: string, conversationId: string, runId?: string) {
    requireUnarchived(conversationId);
    const scope = { conversationId, workerId: projectWorkerId, workspace: cwd };
    const task = runId ? getState().tasks.get(runId) : getState().tasks.latest(scope);
    if (!task || task.workerId !== projectWorkerId || task.conversationId !== conversationId
        || relative(task.workspace, cwd) !== '') return;
    return { ...projectRunSummary(task), resumable: projectResumeId(getState(), task) === task.id,
      ...(task.verification && { verification: task.verification }),
      ...(task.status === 'completed' && { reply: task.result?.slice(0, 3000) }),
      ...(task.status === 'failed' && { error: task.error?.slice(0, 500) }),
      questions: liveQuestions(task).map(({ id, questions, projectInstructionsPatch }) => ({ id, questions,
        requiresDesktop: Boolean(projectInstructionsPatch) })),
      approvalIds: liveInteractions(task, 'fileApprovals').map(entry => entry.id) };
  }

  // Direct project turns can be untracked. Read only pending rows, including their live interactions.
  function projectActivity(cwd: string, conversationIds: ReadonlySet<string>) {
    return getState().tasks.select({ workspace: cwd, workerId: projectWorkerId, statuses: [...pendingStatuses] })
      .filter(task => conversationIds.has(task.conversationId) && relative(task.workspace, cwd) === '')
      .map(projectRunSummary);
  }

  function listTasks(conversationId?: string, cwd?: string) {
    return getState().tasks.select({ conversationId, workspace: cwd }).filter(task => trackedTask(task) && (conversationId === undefined || task.conversationId === conversationId)
      && (cwd === undefined || (isAbsolute(cwd) && relative(task.workspace, cwd) === '')))
      .map(routerTaskView).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  function listWorkers() {
    const libraries = new Set(knowledge?.list().map(library => library.id));
    return structuredClone(permanentWorkers(getState()).map(worker => ({
      model: null, ...worker,
      ...(worker.knowledgeLibraryIds && { knowledgeLibraryIds: worker.knowledgeLibraryIds.filter(id => libraries.has(id)) }),
    })));
  }

  function sessionWorkerRow(draft: ViewState, conversationId: string, worker: RosterWorker, workspace: string | undefined, member: boolean) {
    const override = workerOverride(draft, conversationId, worker.id);
    const { model, access, reasoningEffort } = sessionWorker(worker, override);
    return { id: worker.id, name: worker.name, role: worker.role, model, access, available: Boolean(workspace), member,
      ...(worker.builtin && { builtin: true }),
      ...(worker.temporaryScope && { temporary: true }),
      ...(reasoningEffort !== 'default' && { reasoningEffort }),
      defaultAccess: worker.access === 'full-access' ? 'workspace-write' : worker.access,
      ...(worker.access === 'full-access' && { allowsFullAccess: true }), defaultModel: worker.model ?? null,
      ...(override && { override }) };
  }

  function workspaceForRoster(cwd?: string) {
    return projectWorkerWorkspace(cwd)?.path;
  }

  function workerGroupRoster(workspace?: string, sessionMembers?: readonly { id: string }[]) {
    const byId = new Map(permanentWorkers(getState()).map(worker => [worker.id, worker]));
    const joined = new Set(sessionMembers?.map(member => member.id));
    return (getState().workerGroups ?? []).map(group => {
      const members = group.workerIds.map(id => ({ id, name: byId.get(id)?.name ?? '不可用的专家' }));
      if (!sessionMembers) return { ...group, members };
      const unavailable = members.filter(member => !workspace || !byId.has(member.id));
      return { ...group, members, unavailable, remaining: members.filter(member => !joined.has(member.id)).length };
    });
  }

  function sessionWorkerRoster(conversationId: string, cwd?: string, tasks: readonly { workerId: string }[] = []) {
    const workspace = workspaceForRoster(cwd);
    const participantIds = new Set(tasks.map(task => task.workerId));
    const relationships = getState().members.filter(member => member.conversationId === conversationId);
    const memberIds = new Set(relationships.map(member => member.workerId));
    const byId = new Map(getState().workers.filter(worker => workerInScope(worker, conversationId, workspace)).map(worker => [worker.id,
      sessionWorkerRow(getState(), conversationId, worker, workspace, memberIds.has(worker.id))]));
    const workers = [...byId.values()].filter(worker => !worker.temporary && (worker.available || participantIds.has(worker.id)));
    const members = relationships.map(({ workerId, workerName }) => byId.get(workerId)
      ?? sessionWorkerRow(getState(), conversationId, { id: workerId, name: workerName, access: 'read-only' }, undefined, true));
    return { workers, members };
  }

  function resolveWorker(draft: ViewState, workerId: string) {
    return workerId === projectWorkerId ? projectWorker : draft.workers.find(item => item.id === workerId);
  }

  function workerScope(draft: ViewState, conversationId: string, workerId: string, cwd: string):
    Promise<{ worker: ViewWorker; workspace: string; records: ViewTask[] }>;
  function workerScope(draft: ViewState, conversationId: string, workerId: string, cwd: string, allowHistory: true):
    Promise<{ worker: WorkerIdentity; workspace: string; records: ViewTask[]; readOnly?: boolean }>;
  async function workerScope(draft: ViewState, conversationId: string, workerId: string, cwd: string, allowHistory = false) {
    if (workerId === projectWorkerId) {
      requiredText(conversationId, 256, '会话');
      const workspace = await usableWorkspace(cwd);
      return { worker: projectWorker, workspace, records: workerRecords(draft, conversationId, workerId, workspace) };
    }
    const worker = draft.workers.find(item => item.id === workerId && workerInScope(item, conversationId, cwd));
    if (allowHistory && !worker) {
      const workspace = await usableWorkspace(cwd);
      const records = workerRecords(draft, conversationId, workerId, workspace);
      if (records.length) return { worker: { name: records[0].workerName }, workspace, records, readOnly: true };
    }
    if (!draft.members.some(member => member.conversationId === conversationId && member.workerId === workerId)) {
      throw new WorkerError('该专家尚未加入当前会话。', 404);
    }
    const workspace = await usableWorkspace(cwd);
    if (!worker) throw new WorkerError('找不到这个专家。', 404);
    return { worker, workspace, records: workerRecords(draft, conversationId, workerId, workspace) };
  }

  function workerFocus(records: readonly ViewTask[]) {
    return records.find(record => pendingStatuses.has(record.status) && running.has(record.id))
      ?? records.find(record => record.status === 'queued')
      ?? records.reduce<ViewTask | undefined>((latest, record) => !latest || record.updatedAt >= latest.updatedAt ? record : latest, undefined);
  }

  function requireWorker(records: readonly ViewTask[], id: string) {
    if (id !== workerSessionId(records) && !records.some(record => record.id === id)) {
      throw new WorkerError('找不到这个专家会话。', 404);
    }
  }

  function projectResumeId(draft: ViewState, task?: ViewTask) {
    if (!task?.chatInputs?.length || !interruptedProjectTurn(task)) return;
    const first = task.chatInputs[0];
    if (first.planModeId !== planState(draft, task.conversationId)?.id) return;
    return task.id;
  }

  function workerSession(records: readonly ViewTask[], worker: WorkerIdentity, conversationId: string, readOnly = false) {
    const task = workerFocus(records);
    if (!task) throw new Error('Worker 数据格式无效。');
    const runtime = running.get(task.id);
    const pending = pendingStatuses.has(task.status);
    const canSend = !readOnly && !isClosed() && (pending
      ? (!runtime || runtime.input.open)
        && permitsWorkerAccess(workerAccess(getState(), task, worker, conversationId), runtime?.access ?? task.config.access)
      : eligibleForFollowUp.has(task.status));
    const origin = task.origin ?? 'task';
    return {
      id: workerSessionId(records), ...(origin === 'task' && { taskId: task.id }), workerId: task.workerId,
      title: worker.name, origin, status: task.status, phase: task.phase ?? task.status, updatedAt: task.updatedAt,
      sessionId: task.sessionId ?? latestNativeRecord(records)?.sessionId,
      execution: task.status === 'running' ? runtime?.execution : undefined,
      progress: task.progress, canSend,
      ...(canSend && projectResumeId(getState(), task) && { resumeTaskId: task.id }),
      ...(task.error && { error: task.error }),
    };
  }

  function workerEntries(records: readonly ViewTask[], workspace: string, signal: AbortSignal | undefined,
    options: { view: 'memory' | 'branch' | 'source' }): Promise<WorkerMessageRow[]>;
  function workerEntries(records: readonly ViewTask[], workspace: string, signal?: AbortSignal,
    options?: EntryOptions): Promise<WorkerHistoryRow[]>;
  function workerEntries(records: readonly ViewTask[], workspace: string, signal?: AbortSignal, options?: EntryOptions) {
    const live = records.find(record => pendingStatuses.has(record.status) && running.has(record.id));
    const runtime = live && running.get(live.id);
    const external = getState().externalSkills;
    return readWorkerEntries(records, { readTranscript, configDir, workspace, signal, live, runtime, ...options,
      externalSkillName: id => external?.enabled[id]?.name ?? external?.detached.find(item => item.id === id)?.name });
  }

  function activeWorkerProgress(conversationId: string, workspace: string, members: readonly { id: string }[]) {
    const enrolled = new Set(members.map(member => member.id));
    const result = new Map<string, ViewTask>();
    for (const task of getState().tasks.select({ conversationId, workspace, statuses: [...pendingStatuses] })) {
      if (task.conversationId !== conversationId || !pendingStatuses.has(task.status)
        || !enrolled.has(task.workerId) || relative(task.workspace, workspace) !== '') continue;
      if (task.status === 'running' || !result.has(task.workerId)) result.set(task.workerId, task);
    }
    return Object.fromEntries([...result].map(([id, task]) => {
      const runtime = running.get(task.id);
      const { status, createdAt, attemptCreatedAt, updatedAt, progress } = task;
      return [id, {
        status, phase: task.phase ?? status, createdAt, attemptCreatedAt, updatedAt, progress,
        hasToolActivity: Boolean(task.activity?.length),
        toolRunning: task.activity?.some(entry => entry.state === 'running') ?? false,
        ...(runtime?.execution && { execution: { ...runtime.execution } }),
        ...(runtime?.lastActivityAt && { lastActivityAt: runtime.lastActivityAt }),
      }];
    }));
  }

  function planState(draft: ViewState, conversationId: string) {
    return Object.hasOwn(draft.projectPlans ?? {}, conversationId) ? draft.projectPlans?.[conversationId] : undefined;
  }

  function conversationHasRecords(conversationId: string, includeProjectPreferences: boolean) {
    const belongs = (record: Conversation) => record.conversationId === conversationId;
    return getState().members.some(belongs) || getState().tasks.select({ conversationId }).length > 0 || getState().reports.some(belongs)
      || getState().overrides.some(record => belongs(record) && (includeProjectPreferences || record.workerId !== projectWorkerId))
      || Boolean(getState().projectExecutions?.some(belongs) || getState().projectDrafts?.some(belongs));
  }

  const hasConversationActivity = (id: string) => conversationHasRecords(id, true);

  async function buildWorkerConfiguration(id: string, input: WorkerConfiguration) {
    const name = requiredText(input.name, 40, '专家名称');
    if (/[\p{Cc}@，,:：]/u.test(name)) throw new WorkerError('专家名称不能包含换行、控制字符、@、逗号或冒号。');
    const selected = input.skills ?? [];
    if (!Array.isArray(selected) || selected.length > 30 || selected.some(skill => typeof skill !== 'string')) {
      throw new WorkerError('请选择有效的技能。');
    }
    const skills = [...new Set(selected)];
    if (skills.length && !(await Promise.all(skills.map(skill => skillFile(configDir, skill)))).every(Boolean)) {
      throw new WorkerError('所选技能已不可用，请重新选择。');
    }
    if (!workerAccessModes.includes(input.access)) throw new WorkerError('请选择有效的访问权限。');
    const worker: ViewWorker & { role: string } = {
      id, name, role: requiredText(input.role, 40, '岗位'), skills,
      access: input.access, prompt: optionalText(input.prompt, 8_000, '职责提示词'),
    };
    if (input.category !== undefined) worker.category = optionalText(input.category, 40, '分类');
    if (input.description !== undefined) worker.description = optionalText(input.description, 240, '卡片描述');
    if (input.tags !== undefined) {
      if (!Array.isArray(input.tags) || input.tags.length > 12) throw new WorkerError('最多可设置 12 个标签。');
      worker.tags = [...new Set(input.tags.map(tag => requiredText(tag, 24, '标签')))];
      if (worker.tags.some(tag => /[、，,\r\n]/u.test(tag))) throw new WorkerError('请用逗号或顿号分隔标签。');
    }
    return worker;
  }

  async function saveWorker(id: string | undefined, input: WorkerConfiguration, { creationId, signal }: { creationId?: string; signal?: AbortSignal } = {}) {
    if (id === skillAuthorId) throw new WorkerError('技能管理员的配置由 WorkPai 维护。', 403);
    if (id === knowledgeAdministratorId || creationId === knowledgeAdministratorId) throw new WorkerError('知识库管理员的配置由 WorkPai 维护。', 403);
    const worker = await buildWorkerConfiguration(id ?? creationId ?? randomUUID(), input);
    return transaction(async draft => {
      requireOpen();
      signal?.throwIfAborted();
      if (creationId) {
        const existing = draft.workers.find(item => item.id === creationId);
        if (existing) return existing;
        if (worker.skills.some(skill => !skillEnabled(skill, draft))) throw new WorkerError('所选技能已停用。');
      }
      const index = draft.workers.findIndex(item => item.id === id && !item.temporaryScope);
      if (id && index < 0) throw new WorkerError('找不到这个专家。', 404);
      const previous = draft.workers[index];
      if (input.knowledgeLibraryIds !== undefined) {
        const ids = input.knowledgeLibraryIds;
        const available = new Set(knowledge?.list().map(library => library.id));
        if (!Array.isArray(ids) || ids.some(id => !available.has(id))) throw new WorkerError('所选知识库已不可用。');
        worker.knowledgeLibraryIds = [...new Set(ids)];
      } else if (previous?.knowledgeLibraryIds) {
        worker.knowledgeLibraryIds = previous.knowledgeLibraryIds;
      }
      if (worker.category === undefined && previous?.category !== undefined) worker.category = previous.category;
      if (worker.description === undefined && previous?.description !== undefined) worker.description = previous.description;
      if (worker.tags === undefined && previous?.tags !== undefined) worker.tags = previous.tags;
      if (permanentWorkers(draft).some(item => item.id !== id && item.name.toLowerCase() === worker.name.toLowerCase())) {
        throw new WorkerError('已有同名专家，请换一个名称。', 409);
      }
      const previousModel = previous?.model;
      worker.model = input.model === undefined ? previousModel ?? null : null;
      if (input.model != null) {
        const provider = requiredText(input.model.provider, 256, '模型提供商');
        const model = requiredText(input.model.model, 256, '模型');
        if (previousModel?.provider !== provider || previousModel.model !== model) await models.select({ provider, model });
        signal?.throwIfAborted();
        worker.model = { provider, model };
      }
      if (index < 0) draft.workers.push(worker);
      else draft.workers[index] = worker;
      if (worker.access !== 'full-access') {
        for (const row of draft.overrides) {
          if (row.workerId === id && row.settings.access === 'full-access') delete row.settings.access;
        }
      }
      return worker;
    }, stopRevokedAccess);
  }

  const views = {
    async createPersonalWorker({ conversationId, cwd, requestId, configuration, access = 'read-only', modelRequest, signal }: PersonalWorker) {
      requireOpen();
      requireUnarchived(conversationId);
      if (access !== 'read-only' && access !== 'workspace-write') throw new WorkerError('请选择只读或工作区内修改。');
      await usableWorkspace(cwd);
      signal?.throwIfAborted();
      const request = [requiredText(conversationId, 256, '会话'), requiredText(requestId, 256, '创建请求')];
      const creationId = `worker-${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
      const existing = getState().workers.find(worker => worker.id === creationId);
      if (existing) return existing;
      const { name, role, category, description, prompt, tags, skills } = configuration;
      let model: ViewWorker['model'];
      if (modelRequest) {
        const match = normalizeCapability(requiredText(modelRequest.name, 256, '模型名称'));
        const provider = modelRequest.provider && normalizeCapability(requiredText(modelRequest.provider, 256, '模型供应商'));
        const available = (await models.list()).filter(row => !provider
          || [row.provider, row.providerLabel].some(label => label && normalizeCapability(label) === provider));
        const matches = available.filter(row => [row.model, row.label].some(label => label && normalizeCapability(label) === match));
        if (!matches.length) throw new WorkerError('找不到指定的模型，请核对「设置 → 模型」中的名称和供应商。');
        if (matches.length > 1) throw new WorkerError('有多个供应商提供这个模型，请指定供应商后再创建。', 409);
        model = matches[0];
      }
      return saveWorker(undefined, { name, role, category, description, prompt: requiredText(prompt, 8_000, '职责提示词'),
        tags, skills, access, model }, { creationId, signal });
    },
    hasPendingConversationWork: (conversationId: string) => getState().tasks.select({ conversationId }).some(task => pendingStatuses.has(task.status) || running.has(task.id) || task.chatInputs?.some(waitingFollowUp))
      || getState().reports.some(report => report.conversationId === conversationId),
    async deleteConversation(conversationId: string) {
      if (getState().tasks.select({ conversationId }).some(task => pendingStatuses.has(task.status) || running.has(task.id))) {
        throw new WorkerError('会话仍有运行中的任务。', 409);
      }
      await localServices.stop(conversationId);
      return transaction(async draft => {
        requireOpen();
        const belongs = (record: Conversation) => record.conversationId === conversationId;
        const targets = draft.tasks.select({ conversationId });
        if (targets.some(task => pendingStatuses.has(task.status) || running.has(task.id))) {
          throw new WorkerError('会话仍有运行中的任务。', 409);
        }
        const remaining = targets.length ? store.tasks.select().filter(record => !belongs(record)) : [];
        if (hasConversationActivity(conversationId) || draft.projectSkills?.[conversationId]) await store.discardBackup();
        await deleteHistory(configDir, unsharedSessionIds(targets, remaining));
        for (const task of targets) draft.tasks.remove(task.id);
        draft.workers = draft.workers.filter(worker => worker.temporaryScope?.conversationId !== conversationId);
        if (draft.reports) draft.reports = draft.reports.filter(record => !belongs(record));
        if (draft.members) draft.members = draft.members.filter(record => !belongs(record));
        if (draft.overrides) draft.overrides = draft.overrides.filter(record => !belongs(record));
        if (draft.projectExecutions) draft.projectExecutions = draft.projectExecutions.filter(record => !belongs(record));
        if (draft.projectDrafts) draft.projectDrafts = draft.projectDrafts.filter(record => !belongs(record));
        if (draft.projectSkills) delete draft.projectSkills[conversationId];
        if (draft.projectPlans) delete draft.projectPlans[conversationId];
        delete draft.conversationPermissions[conversationId];
      });
    },
    sessionWorkers: (conversationId: string, cwd: string, tasks?: readonly { workerId: string }[]) => sessionWorkerRoster(conversationId, cwd, tasks).workers,
    sessionMembers: (conversationId: string, cwd: string) => sessionWorkerRoster(conversationId, cwd).members,
    async validateWorkerModel(selection: WorkerModelSelection) {
      requireOpen();
      await models.select(selection);
    },
    projectWorkerModel(conversationId: string, cwd: string) {
      const latest = workerRecords(getState(), conversationId, projectWorkerId, cwd).findLast(record => record.sessionId && record.model);
      if (!latest?.model) return;
      const { provider, model } = latest.model;
      const reasoningEffort = latest.reasoningEffort;
      return { provider, model, ...(reasoningEffort && reasoningEffort !== 'default' && { reasoningEffort }) };
    },
    async readProjectMemoryHistory(conversationId: string, cwd: string, signal?: AbortSignal) {
      const { workspace, records } = await workerScope(getState(), conversationId, projectWorkerId, cwd);
      const freshness = JSON.stringify(records.map(({ id, status, updatedAt }) => [id, status, updatedAt]));
      const directory = worktrees?.location(conversationId, workspace) ?? workspace;
      const rows = await workerEntries(records, directory, signal, { view: 'memory' });
      const current = workerRecords(getState(), conversationId, projectWorkerId, workspace);
      if (freshness !== JSON.stringify(current.map(({ id, status, updatedAt }) => [id, status, updatedAt]))) return;
      return projectMemoryHistory(records, rows);
    },
    async listWorkerSessions({ conversationId, workerId, cwd }: SessionScope) {
      const { worker, records, readOnly } = await workerScope(getState(), conversationId, workerId, cwd, true);
      return records.length ? [workerSession(records, worker, conversationId, readOnly)] : [];
    },
    projectActivityAt(conversationId: string, cwd: string) {
      const cached = activityTimes.get(conversationId);
      if (cached && cached.cwd === cwd) return cached.at;
      const records = workerRecords(getState(), conversationId, projectWorkerId, cwd);
      let latest = Number.NEGATIVE_INFINITY;
      for (const task of records) {
        if (task.origin !== 'direct') continue;
        for (const input of task.chatInputs ?? []) {
          if (input.state === 'cancelled') continue;
          const at = Date.parse(input.at);
          if (Number.isFinite(at)) latest = Math.max(latest, at);
        }
      }
      const at = Number.isFinite(latest) ? latest : undefined;
      activityTimes.set(conversationId, { cwd, at });
      return at;
    },
    async snapshotProjectConversation(conversationId: string, cwd: string, signal?: AbortSignal, messageId?: string) {
      const { workspace, records } = await workerScope(getState(), conversationId, projectWorkerId, cwd);
      requireUnarchived(conversationId);
      if (records.some(task => pendingStatuses.has(task.status))) throw new WorkerError('请等当前会话这一轮结束后再继续。', 409);
      if (!worktrees) throw new WorkerError('项目工作树不可用。', 409);
      const directory = await worktrees.executionDirectory(conversationId, workspace);
      const inherited = worktrees.continuation?.(conversationId)?.rows ?? [];
      const entries = await workerEntries(records, directory, signal, { view: 'branch' });
      requireUnarchived(conversationId);
      return snapshotHistory(inherited, entries, messageId);
    },
    async readWorkerSession({ conversationId, workerId, cwd, id, signal, transcriptCache, metadataOnly = false, includePanel }: SessionRead) {
      // Archived transcripts are keyed by the registered session's original cwd, even after its folder is removed.
      const archived = workerId === projectWorkerId && workspaceRegistry?.archivedSessionIds?.includes(conversationId);
      const { worker, workspace, records, readOnly } = archived
        ? { worker: projectWorker, workspace: cwd, records: workerRecords(getState(), conversationId, workerId, cwd), readOnly: true }
        : await workerScope(getState(), conversationId, workerId, cwd, true);
      if (id !== undefined) requireWorker(records, id);
      if (metadataOnly) return { workerName: worker.name,
        model: records.length ? workerFocus(records)?.model : sessionWorker(worker, workerOverride(getState(), conversationId, workerId)).model };
      const inherited = workerId === projectWorkerId ? worktrees?.continuation?.(conversationId) : undefined;
      const inheritedRows = inherited?.rows.map((row, index) => ({ ...row, id: inheritedRowId(row, index), inherited: true,
        ...(row.type === 'user' && { state: 'accepted' as const }) })) ?? [];
      if (!records.length) return { session: null, entries: inheritedRows, workerName: worker.name,
        model: sessionWorker(worker, workerOverride(getState(), conversationId, workerId)).model };
      const focused = workerFocus(records);
      if (!focused) throw new Error('Worker 数据格式无效。');
      const task = taskView(focused);
      const session = workerSession(records, worker, conversationId, readOnly);
      const runtime = running.get(focused.id);
      const liveSession = runtime?.sessionId;
      const activeRequests = liveSession && runtime && [...runtime.requestSamples.values()]
        .flatMap(({ assistantId, usage }) => assistantId && usage?.complete === true
          ? [{ assistantId: assistantEntryId(assistantId, liveSession), usage }] : []);
      const latestContext = latestSessionContext(records, session.sessionId, focused.model);
      const legacyCompact = records.findLast(record => record.sessionId === session.sessionId
        && sameModel(record.model, focused.model) && record.status === 'completed'
        && record.chatInputs?.some(input => input.manualCompact)
        && !record.contextUsage && (!latestContext || record.updatedAt > latestContext.sampledAt));
      const compactRecovery: HistoryOptions['compactRecovery'] = legacyCompact?.sessionId && legacyCompact.attemptCreatedAt ? {
        sessionId: legacyCompact.sessionId, attemptCreatedAt: legacyCompact.attemptCreatedAt, updatedAt: legacyCompact.updatedAt,
      } : undefined;
      const executionDirectory = workerId === projectWorkerId ? worktrees?.location(conversationId, workspace) : undefined;
      const entries = await workerEntries(records, executionDirectory ?? workspace, signal, { compactRecovery, transcriptCache });
      const usage = records.reduce<WorkerUsage | undefined>((total, record) => record.usage ? mergeWorkerUsage(total, record.usage) : total, undefined);
      const turnMetrics = records.flatMap(record => record.turnMetrics ?? []);
      const toolMs = records.reduce((sum, record) => sum + (record.toolDurationMs ?? measuredWorkerToolTime(record.activity)), 0);
      const performance = measuredWorkerPerformance(turnMetrics.flatMap(turn => turn.requests ?? []), toolMs);
      const usedTokens = legacyCompact ? compactRecovery?.usedTokens : latestContext?.usedTokens;
      const currentWindow = usedTokens !== undefined && latestContext?.contextWindow && focused.model
        ? await models?.contextWindow?.(focused.model, latestContext.contextWindow, signal) : undefined;
      const contextUsage = usedTokens === undefined || !latestContext?.contextWindow ? undefined
        : { usedTokens, contextWindow: currentWindow ?? latestContext.contextWindow,
          ...(!legacyCompact && latestContext.breakdown && { breakdown: latestContext.breakdown }) };
      const checklist = latestWorkerChecklist(records, session.sessionId)?.items ?? [];
      const current = getTask(getState(), focused.id);
      const approvals = liveFileApprovals(current);
      const questions = liveQuestions(current);
      const mode = !readOnly && workerId === projectWorkerId && planState(getState(), conversationId);
      const review = mode && relative(mode.workspace, workspace) === '' && planReview(records, mode);
      const callId = review && entries.find(row => row.type === 'tool' && row.planReviewId === review.id)?.id;
      const panelProject = includePanel && workerId === projectWorkerId && !readOnly && !archived && projectWorkerWorkspace(workspace);
      return { session, entries: [...inheritedRows, ...entries], task, usage, turnMetrics, performance, contextUsage, model: focused.model, workerName: worker.name,
        ...(panelProject && !deps.isStandalone?.(panelProject) && { panelActivities: panelActivities(records) }),
        checklist, ...(approvals.length && { approvals }), ...(questions.length && { questions }),
        ...(review && { planReview: { id: review.id, markdown: planMarkdown(review.markdown),
          ...(callId && { callId }) } }),
        ...(activeRequests?.length && { activeRequests }) };
    },
    async snapshot(conversationId?: string, cwd?: string) {
      const list = listTasks(conversationId);
      const unfinished = list.filter(task => pendingStatuses.has(task.status));
      const terminal = list.filter(task => !pendingStatuses.has(task.status));
      if (conversationId) {
        const workspace = registeredWorkspace(cwd);
        const projectScope = projectWorkerWorkspace(cwd);
        const { workers, members } = workerOnly ? { workers: [], members: [] } : sessionWorkerRoster(conversationId, cwd, list);
        const historicalWorkers = new Map<string, { id: string; name: string; readOnly: true }>();
        if (workspace && !workerOnly) {
          const configured = new Set(getState().workers.map(worker => worker.id));
          for (const task of getState().tasks.select({ conversationId })) {
            if (task.conversationId !== conversationId || !task.workerId || task.workerId === projectWorkerId || configured.has(task.workerId)
                || typeof task.workspace !== 'string' || relative(task.workspace, workspace.path) !== '') continue;
            historicalWorkers.set(task.workerId, { id: task.workerId, name: task.workerName, readOnly: true });
          }
        }
        const workerApprovals: Record<string, ReturnType<typeof liveFileApprovals>> = {};
        const workerQuestions: Record<string, ReturnType<typeof liveQuestions>> = {};
        const workerQueues: Record<string, { id: string; title: string }[]> = {};
        const workerUsage = new Map<string, number>();
        if (workspace) {
          const rosterIds = new Set([...workers, ...members].map(worker => worker.id));
          for (const workerId of rosterIds) {
            for (const task of getState().tasks.select({ workerId })) {
              if (task.origin !== 'direct' && (task.routerSnapshot ?? task).status === 'completed') {
                workerUsage.set(workerId, (workerUsage.get(workerId) ?? 0) + 1);
              }
            }
          }
          const visibleWorkerIds = [...members.map(member => member.id), ...(projectScope ? [projectWorkerId] : [])];
          for (const id of visibleWorkerIds) {
            const records = workerRecords(getState(), conversationId, id, workspace.path);
            const approvals = records.flatMap(task => liveFileApprovals(task));
            const questions = records.flatMap(task => liveQuestions(task));
            // The scheduler also traverses these records in storage order.
            const queued = records.filter(task => trackedTask(task) && task.status === 'queued' && !running.has(task.id));
            if (approvals.length) workerApprovals[id] = approvals;
            if (questions.length) workerQuestions[id] = questions;
            if (queued.length) workerQueues[id] = queued.map(task => ({ id: task.id, title: task.title || taskTitle(undefined, task.prompt) }));
          }
        }
        const workerProgress = !workerOnly && workspace && activeWorkerProgress(conversationId, workspace.path, members);
        const workerActivity = workerProgress && Object.fromEntries(Object.entries(workerProgress).map(([id, task]) => [id, task.phase]));
        const projectWorkerRecords = projectScope ? workerRecords(getState(), conversationId, projectWorkerId, projectScope.path) : [];
        const activeProjectWorker = workerFocus(projectWorkerRecords.filter(task => pendingStatuses.has(task.status)));
        const plan = projectScope && planState(getState(), conversationId);
        return { tasks: [...unfinished, ...terminal], workers, members, historicalWorkers: [...historicalWorkers.values()], models: await models.list(),
          ...(projectScope && plan && relative(plan.workspace, projectScope.path) === '' && { projectPlan: { review: planReview(projectWorkerRecords, plan),
            busy: Boolean(activeProjectWorker) } }),
          ...(!projectScope && workspaceRegistry?.archivedSessionIds?.includes(conversationId) && { projectWorkerId }),
          ...(projectScope && { projectWorker: { id: projectWorkerId, access: projectAccess(getState(), conversationId, projectScope),
            ...(activeProjectWorker && { activeTask: routerTaskView(activeProjectWorker) }) } }),
          ...(!workerOnly && { projectExecution: projectExecutionSnapshot(getState(), conversationId, workspaceForRoster(cwd)),
            workerGroups: workerGroupRoster(workspaceForRoster(cwd), members) }),
          ...(workerProgress && { workerProgress, workerActivity }),
          ...(workspace && { workerApprovals, workerQuestions, workerQueues, workerUsage: Object.fromEntries(workerUsage) }),
          workspace: workspace ? { id: workspace.id, name: workspace.name } : null };
      }
      const recent = terminal.slice(0, 30);
      const tasks = [...unfinished, ...recent];
      const [availableModels, skills, projectWorkspaces] = await Promise.all([
        models.list(),
        listClaudeWorkerSkills(configDir),
        Promise.all(workspaces().map(item => validateWorkspace(item).then(() => item, () => undefined))),
      ]);
      return { models: availableModels, tasks, skills, skillCatalog: await skillCatalog(skills),
        ...(knowledge && { knowledgeLibraries: knowledge.list() }),
        ...(!workerOnly && { workers: listWorkers(), workerGroups: workerGroupRoster() }), workspaces: projectWorkspaces.filter(item => item !== undefined) };
    },
    async saveWorkerGroup(id: string | undefined, input: Omit<WorkerGroup, 'id'>) {
      const name = requiredText(input.name, 40, '专家团名称');
      if (/[\p{Cc}\p{Cf}]/u.test(name)) throw new WorkerError('专家团名称不能包含控制字符。');
      if (!Array.isArray(input.workerIds) || input.workerIds.some(workerId => typeof workerId !== 'string')) {
        throw new WorkerError('请选择专家团成员。');
      }
      const workerIds = [...new Set(input.workerIds)];
      if (!workerIds.length) throw new WorkerError('请选择至少一位专家。');
      const group = { id: id ?? randomUUID(), name, workerIds };
      return transaction(draft => {
        requireOpen();
        const groups = draft.workerGroups ??= [];
        const index = groups.findIndex(item => item.id === id);
        if (id !== undefined && index < 0) throw new WorkerError('找不到这个专家团。', 404);
        if (groups.some(item => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
          throw new WorkerError('已有同名专家团。', 409);
        }
        const available = new Set(permanentWorkers(draft).map(worker => worker.id));
        if (workerIds.some(workerId => !available.has(workerId))) throw new WorkerError('专家团包含不可用的专家。', 409);
        if (index < 0) groups.push(group);
        else groups[index] = group;
        return group;
      });
    },
    async removeWorkerGroup(id: string) {
      return transaction(draft => {
        requireOpen();
        const groups = draft.workerGroups ?? [];
        if (!groups.some(group => group.id === id)) throw new WorkerError('找不到这个专家团。', 404);
        draft.workerGroups = groups.filter(group => group.id !== id);
      });
    },
    async addSessionWorkerGroup(conversationId: string, groupId: string, cwd: string, signal?: AbortSignal) {
      requiredText(conversationId, 256, '会话');
      return transaction(async draft => {
        requireOpen();
        signal?.throwIfAborted();
        const group = draft.workerGroups?.find(item => item.id === groupId);
        if (!group) throw new WorkerError('找不到这个专家团。', 404);
        await usableWorkspace(cwd);
        const byId = new Map(permanentWorkers(draft).map(worker => [worker.id, worker]));
        const workers = group.workerIds.map(id => byId.get(id));
        if (!workers.every(worker => worker !== undefined)) {
          throw new WorkerError('专家团包含不可用的专家。', 409);
        }
        signal?.throwIfAborted();
        const added = workers.filter(worker => addMember(draft, { conversationId, workerId: worker.id, workerName: worker.name }));
        return { added: added.length };
      });
    },
    async addSessionMember(conversationId: string, workerId: string, cwd: string, signal?: AbortSignal) {
      requiredText(conversationId, 256, '会话');
      requiredText(workerId, 256, '专家');
      return transaction(async draft => {
        requireOpen();
        signal?.throwIfAborted();
        const worker = permanentWorkers(draft).find(item => item.id === workerId);
        if (!worker) throw new WorkerError('找不到这个专家。', 404);
        const workspace = await usableWorkspace(cwd);
        signal?.throwIfAborted();
        const added = addMember(draft, { conversationId, workerId, workerName: worker.name });
        return { member: sessionWorkerRow(draft, conversationId, worker, workspace, true), added };
      });
    },
    async saveSessionWorker(conversationId: string, workerId: string, cwd: string, input: SessionSettingsInput, patch = false) {
      if (workerId === skillAuthorId) throw new WorkerError('技能管理员的配置由 WorkPai 维护。', 403);
      if (workerId === knowledgeAdministratorId) throw new WorkerError('知识库管理员的配置由 WorkPai 维护。', 403);
      const settings: SettingsPatch = {};
      if (Object.hasOwn(input, 'access')) {
        if (!permitsWorkerAccess('full-access', input.access) && !(patch && input.access === 'inherit')) {
          throw new WorkerError('请选择有效的文件权限。');
        }
        settings.access = input.access;
      }
      if (Object.hasOwn(input, 'model')) {
        const selection = objectRecord(input.model);
        settings.model = input.model === null || (patch && input.model === 'inherit') ? input.model : {
          provider: requiredText(selection?.provider, 256, '模型提供商'),
          model: requiredText(selection?.model, 256, '模型'),
        };
      }
      return transaction(async draft => {
        requireOpen();
        const worker = patch ? (await workerScope(draft, conversationId, workerId, cwd)).worker
          : permanentWorkers(draft).find(item => item.id === workerId);
        if (!worker) throw new WorkerError('找不到这个专家。', 404);
        if (settings.access !== undefined && settings.access !== 'inherit' && !permitsWorkerAccess(worker.access, settings.access)) {
          throw new WorkerError('当前会话不能超出 Worker 已获得的权限。', 403);
        }
        if (!patch && Object.keys(settings).length > 0) await usableWorkspace(cwd);
        if (settings.model && settings.model !== 'inherit') await models.select(settings.model);
        const previous = workerOverride(draft, conversationId, workerId);
        const next: Settings = patch ? { ...previous } : {};
        if (settings.access === 'inherit') delete next.access;
        else if (settings.access !== undefined) next.access = settings.access;
        if (settings.model === 'inherit') delete next.model;
        else if (settings.model !== undefined) next.model = settings.model;
        if (Object.hasOwn(input, 'model') || input.reasoningEffort === 'default') {
          delete next.reasoningEffort;
          delete next.reasoningModel;
        }
        if (Object.hasOwn(input, 'reasoningEffort') && input.reasoningEffort !== 'default') {
          const selection = sessionWorker(worker, next).model;
          if (!selection) throw new WorkerError('跟随当前会话模型时，请在会话的模型菜单调整推理等级。');
          const model = await models.select(selection);
          const route = await models.resolve(model);
          const { efforts } = resolveWorkerReasoning(route);
          if (typeof input.reasoningEffort !== 'string' || !efforts.includes(input.reasoningEffort) && !(input.reasoningEffort === 'provider-default' && efforts.length)) {
            throw new WorkerError('所选模型不支持此推理强度。');
          }
          next.reasoningEffort = input.reasoningEffort;
          next.reasoningModel = { provider: model.provider, model: model.model, protocol: model.protocol, routeId: model.routeId };
        }
        draft.overrides = draft.overrides.filter(row => row.conversationId !== conversationId || row.workerId !== workerId);
        const stored = { ...next };
        if (workerId === projectWorkerId && settings.access !== undefined) {
          const workspace = projectWorkerWorkspace(cwd);
          if (!workspace) throw new WorkerError('当前项目已不可用。', 404);
          if (settings.access !== 'inherit') draft.lastProjectPermission = settings.access;
          draft.conversationPermissions[conversationId] = draft.lastProjectPermission;
          delete stored.access;
        }
        if (Object.keys(stored).length > 0) draft.overrides.push({ conversationId, workerId, settings: stored });
        return next;
      }, stopRevokedAccess);
    },
    saveWorker: (id: string | undefined, input: WorkerConfiguration) => saveWorker(id, input),
    removeWorker(id: string) {
      return transaction(draft => {
        requireOpen();
        if (builtinWorkerIds.has(id)) throw new WorkerError('系统内置专家无法删除。', 403);
        if (!permanentWorkers(draft).some(worker => worker.id === id)) throw new WorkerError('找不到这个专家。', 404);
        if (draft.tasks.select({ workerId: id }).some(task => pendingStatuses.has(task.status) || running.has(task.id)
            || task.chatInputs?.some(waitingFollowUp))) {
          throw new WorkerError('请等该专家的任务结束，或取消任务后再删除。', 409);
        }
        const assigned = draft.projectExecutions?.some(execution => {
          if (execution.status !== 'active' && execution.status !== 'paused') return false;
          const plan = execution.plans?.at(-1);
          return plan?.developerId === id || plan?.reviewerId === id;
        });
        if (assigned) throw new WorkerError('请先确认新版方案或结束项目，再删除该专家。', 409);
        draft.workers = draft.workers.filter(worker => worker.id !== id);
        draft.members = draft.members.filter(member => member.workerId !== id);
        draft.overrides = draft.overrides.filter(override => override.workerId !== id);
        if (draft.workerGroups) {
          draft.workerGroups = draft.workerGroups
            .map(group => ({ ...group, workerIds: group.workerIds.filter(workerId => workerId !== id) }))
            .filter(group => group.workerIds.length > 0);
        }
      });
    },
    async saveTemporaryWorker({ conversationId, cwd, taskId, reminder, signal }: TemporaryWorker) {
      if (reminder !== undefined && reminder !== 'skip' && reminder !== 'mute') {
        throw new WorkerError('请选择这次跳过或不再提醒此专家。');
      }
      const workspace = await usableWorkspace(cwd);
      return transaction(draft => {
        requireOpen();
        requireUnarchived(conversationId);
        signal?.throwIfAborted();
        const task = getDelegatedTask(draft, taskId);
        if (task.conversationId !== conversationId || relative(task.workspace, workspace) !== '') {
          throw new WorkerError('当前会话找不到这项任务。', 404);
        }
        if (!task.temporaryAssignment) throw new WorkerError('这项任务没有可保存的临时专家。', 409);
        if ((task.routerSnapshot ?? task).status !== 'completed') throw new WorkerError('任务交付后可以保存专家。', 409);
        const worker = draft.workers.find(item => item.id === task.workerId);
        if (!worker || !workerInScope(worker, conversationId, workspace)) throw new WorkerError('找不到这个专家。', 404);
        if (reminder !== undefined) {
          if (worker.temporaryScope) {
            if (reminder === 'skip') task.skippedWorkerSaveReminder = true;
            else worker.temporaryScope.muteSaveReminder = true;
          }
          return { dismissed: true };
        }
        if (worker.temporaryScope) {
          worker.name = freeWorkerName(permanentWorkers(draft), worker.name);
          worker.prompt = temporaryWorkerPrompt;
          delete worker.temporaryScope;
          for (const member of draft.members) if (member.workerId === worker.id) member.workerName = worker.name;
        }
        return worker;
      });
    },
  };

  return {
    routerTaskView, projectPhase, projectRunSummary, projectRun, projectActivity, listTasks, listWorkers,
    workspaceForRoster, resolveWorker, workerScope, workerFocus, requireWorker, projectResumeId,
    workerSession, workerEntries, planState, conversationHasRecords, buildWorkerConfiguration, views,
  };
}
