import { createWorkerDelivery, finishActivities, finishInputs, publicTask, queueReport } from '../generated/worker/service-delivery.js';
import { createWorkerInteractions } from '../generated/worker/service-interactions.js';
import { getTask, getDelegatedTask } from '../generated/worker/service-task.js';
import { taskTitle } from '../generated/worker/service-values.js';
import { conflictsWithRun, eligibleForFollowUp, pendingRecovery, retryableInput, waitingFollowUp } from '../generated/worker/worker-scheduler.js';
import { createWorkerWorkspace, pruneKnowledgeGrants } from '../generated/worker/service-workspace.js';
import { createServiceSkills } from '../generated/worker/service-skills.js';
import { createWorkerViews } from '../generated/worker/service-views.js';
import { createWorkerAdmission } from '../generated/worker/service-admission.js';
import { createTaskExecutor } from '../generated/worker/service-execute.js';
import { createProjectExecutionService } from '../generated/worker/service-project-execution.js';
import { normalizeCapability, addMember, permanentWorkers, workerInScope, freeWorkerName, workerRecords, attemptReasoning, workerOverride, sessionWorker, createWorkerDelegation } from '../generated/worker/service-delegation.js';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { sidebarBrowserHandoffMs } from '../../../plugins/browser-control/tools.mjs';
import { operateWindowTool, playwrightApproval, playwrightInput, playwrightRunMs, presentScreenshotsTool, windowCheckApproval, windowCheckTool, windowScreenshotApproval, windowScreenshotTool } from '../../../plugins/playwright-check/tools.mjs';
import { runPlaywrightCheck } from '../../../plugins/playwright-check/run.mjs';
import { verifyWindowScreenshot } from '../../../plugins/playwright-check/screenshots.mjs';
import { createWindowCheck } from './window-check.mjs';
import { workerDataDirectory } from '../data-directory.mjs';
import { advanceAutomaticProject, applyProjectAction, nextAutomaticProject, prepareProjectDraft, projectExecutionDetails, projectExecutionSnapshot } from '../project-execution.mjs';
import { createRunHealth, reviewInterval, waitingForAction } from './run-health.mjs';
import { createDeliveryEvidence } from './delivery-evidence.mjs';
import { createLocalServices } from './claude-services.mjs';
import { interruptBackground } from './background-state.mjs';
import { createWorkerOutput, recordChatEvent, saveGatewayReasoning, workerTurnMetrics } from './worker-output.mjs';
import { createChatInput } from './chat-input.mjs';
import { pendingStatuses, projectWorkerId, projectWorkerName, sameModel } from './worker-session.mjs';
import { workerAccessModes } from './access.mjs';
import { browserCheckAction, browserCheckApprovalMs, browserCheckRunMs, browserFingerprint, normalizeBrowserCheck, readBrowserResource } from './browser-check.mjs';
import { listClaudeWorkerSkills, runClaudeWorker } from './claude.mjs';
import { WorkerError } from './errors.mjs';
import { startWorkerGateway } from './gateway.mjs';
import { parseWorkerHandoff } from './handoff.mjs';
import { prepareWindowsDiagnosis, runWindowsDiagnosis, slashSkillNames, windowsDiagnosisApproval } from './native-skills.mjs';
import { measuredWorkerPerformance, measuredWorkerToolTime } from './performance.mjs';
import { skillFile } from './skill-files.mjs';
import { skillAuthorId, skillAuthoringGuide } from './skill-authoring.mjs';
import { knowledgeAdministratorId, manageKnowledgeGuidance, managePersonalKnowledge, prepareKnowledgeOperation, readPersonalKnowledge } from '../knowledge-tools.mjs';
import { readClaudeTranscript } from './transcript.mjs';
import { deleteClaudeHistory } from './claude-history-delete.mjs';
import { normalizeWorkerAnswers, normalizeWorkerQuestions } from './user-questions.mjs';
import { initializeProjectInstructions, prepareProjectInstructions } from './project-instructions.mjs';
import { createWorkspaceWrites } from './workspace-writes.mjs';
import { openWorkerState, readLegacyWorkerState } from './worker-state.mjs';

export { WorkerError } from './errors.mjs';
export { projectWorkerId, projectWorkerName };

const approvalCollection = 'fileApprovals';
const sidebarBrowserApproval = 'SidebarBrowser';
const windowOperationApproval = 'WindowOperation';
const windowHandoff = 'WindowHandoff';
const questionCollection = 'userQuestions';
const temporaryWorkerPrompt = '依据用户原话、附件和工作区内可引用的资料，在授权范围内独立处理交办。自行决定执行和验证方式，交付实际结果和关键证据。';
const projectWorker = {
  id: projectWorkerId, name: projectWorkerName, model: null, access: 'full-access', skills: [],
  prompt: '你是本项目会话的执行助手。按用户原话和附件理解目标，自行安排执行和验证。只要求讨论、分析或复核时按该范围交付。'
    + '需要用户决定时直接提问。提交已经完成的改动、产物和关键验证证据。普通聊天直接回答。',
};
const projectKnowledgeGuidance = '知识库工具与工作区文件权限独立。知识库是知识库页面可切换的顶层资料库，库内文件夹和笔记是它的条目，项目文件夹是当前工作区。'
  + '回答权限问题时，分别说明可创建和重命名知识库及库内文件夹、可在确认后删除单篇笔记，以及库内文件夹和整库的删除由用户在知识库页面操作。只读工作区也可发起知识库管理。'
  + '经确认新建的知识库自动授权给当前项目。结合对话确定操作对象。对象不明确时先询问。只在用户交办时调用管理工具，由确认卡展示实际操作。日常检索用项目范围，明确需要查个人库时才请求个人范围。';
const analysisScope = '本次交办范围为只读分析。可以查资料、向用户确认需求、交付结论和供实施专家接手的材料。文件实现属于后续任务。用户答复需求问题后，按本次范围交付。';
const starterWorkers = [
  {
    id: 'default-development', name: '开发专家', role: '软件开发', category: '技术开发',
    access: 'workspace-write', skills: [], model: null,
    description: '在授权的工作区实施功能、修复问题和自测，交付改动与验证结果。',
    tags: ['代码开发', '功能实现', '问题定位', '改动验证'],
    prompt: '从用户原话、已确认方案和现有代码确定交付范围。在授权的工作区内自行安排实现、调试和检查。'
      + '按项目约定复用已有功能，保留用户要求的行为。涉及改变范围、验收条件或权限的决定时先向用户确认。'
      + '交付时列出实际改动、已运行的检查和证据。缺少环境或权限的检查标明待验证。',
  },
  {
    id: 'default-product', name: '产品经理', role: '产品规划与需求分析', category: '产品设计',
    access: 'read-only', skills: [], model: null,
    description: '梳理用户需求、范围和交付条件，可以担任项目负责人，准备开工方案。',
    tags: ['产品规划', '需求分析', '项目方案', '交互设计'],
    prompt: '以用户原话和材料为依据，明确目标用户、使用场景、这次要交付的内容和可核对的条件。'
      + '只追问会改变范围、关键取舍或验收的事项。把用户已确认的决定和待确认事项写清楚。'
      + '担任项目负责人时，把关键意见汇总为一版可审阅的开工方案和逐项验收条件。技术不确定性用具体问题说明，供相应专家核对。',
  },
  {
    id: 'default-quality', name: '质量专家', role: '测试验收与代码审查', category: '技术开发',
    access: 'read-only', skills: [], model: null,
    description: '按已确认的验收条件独立复核代码、实际产物和测试证据，记录问题与未验证项。',
    tags: ['质量复核', '代码审查', '测试验收', '回归检查'],
    prompt: '对照用户原话或当前已确认方案，独立核对实际产物和每项验收条件。'
      + '记录实际观察到的证据、问题影响和可用的复现方法。缺少测试或结果时标为待验证。'
      + '保留现有文件，修复工作通过原会话交给负责实施的专家。',
  },
];
const skillAuthor = {
  id: skillAuthorId, name: '技能管理员', role: '技能管理', category: '系统管理员', access: 'read-only', skills: [], model: null,
  builtin: true, description: '创建、编辑、安装、卸载和启停技能（Skill）。',
  tags: ['系统内置', '技能管理'], prompt: skillAuthoringGuide,
};
const knowledgeAdministrator = {
  id: knowledgeAdministratorId, name: '知识库管理员', role: '知识库管理', category: '系统管理员',
  access: 'read-only', skills: [], model: null, builtin: true,
  description: '读取和检索全部个人知识库，创建知识库、文件夹和 Markdown 笔记，编辑现有内容。',
  tags: ['知识库', '笔记管理'], prompt: manageKnowledgeGuidance,
};
const builtinWorkerIds = new Set([skillAuthorId, knowledgeAdministratorId]);

function interruptTasks(state, { onStartup, archived } = {}) {
  const updatedAt = new Date().toISOString();
  for (const task of state.tasks.select({ statuses: [...pendingStatuses] })) {
    if (task.recovery) {
      // Only a committed backoff with no dispatched second attempt can survive a crash.
      if (onStartup && pendingRecovery(task) && !archived?.includes(task.conversationId)) {
        Object.assign(task, { status: 'queued', phase: 'queued' });
        continue;
      }
    } else if (task.workerId === projectWorkerId && task.status === 'queued') continue;
    Object.assign(task, { status: 'interrupted', phase: 'interrupted', progress: '应用关闭时任务中断。', error: '', updatedAt });
    finishActivities(task, updatedAt);
    finishInputs(task, true);
    queueReport(state, task);
  }
}

export async function createWorkerService({ dataRoot, credentials, workspaceRegistry, models, attachments, beginFileChanges, checkBrowser, controlBrowser, captureTestWindow, workspaceTools, officeKit, presentFiles, openConnectors, listProjectSkills, readProjectSkill, officePython,
  windowDriver = () => import('../window-session.mjs'), windowTasks = false, isStandalone,
  profilePrompt = () => '', externalSkillDirectory,
  knowledge, lookupMemory, openProjectLedger, resolveProjectModel, workerOnly = false,
  defaultProjectPermission = () => 'workspace-write',
  worktrees, dispatchProjectWork, onProjectReply, onReceipt, run = runClaudeWorker, startGateway = startWorkerGateway,
  readTranscript = readClaudeTranscript, deleteHistory = deleteClaudeHistory, beforeSave, diagnostics }) {
  const reserveWorkspaceWrite = createWorkspaceWrites();
  const directory = workerDataDirectory(dataRoot);
  const configDir = join(directory, 'claude');
  await mkdir(join(configDir, 'skills'), { recursive: true });
  const dataDirectory = await realpath(dataRoot);
  const store = await openWorkerState(directory, path => readLegacyWorkerState(path, workerOnly ? [] : starterWorkers));
  let settings = store.settings;
  let state = { ...settings, tasks: store.tasks };
  try {
    const startup = { ...settings, tasks: store.editTasks() };
    initializeState(startup);
    const { tasks, ...initialized } = startup;
    store.commit(initialized, tasks.changes());
    settings = initialized;
    state = { ...settings, tasks: store.tasks };
  } catch (error) {
    store.close();
    throw error;
  }
  function initializeState(state) {
    for (const owner of state.activeServiceRuns ?? []) {
      const previous = state.tasks.get(owner);
      if (previous) interruptBackground(previous, new Date().toISOString(), true);
    }
    delete state.activeServiceRuns;
    const retiredPreferences = ['assistantModes', 'defaultAssistantMode', 'executorConversations', 'executorPermissions']
      .filter(key => Object.hasOwn(state, key));
    for (const key of retiredPreferences) delete state[key];
    for (const definition of workerOnly ? [] : knowledge ? [skillAuthor, knowledgeAdministrator] : [skillAuthor]) {
      const index = state.workers.findIndex(worker => worker.id === definition.id);
      const name = freeWorkerName(permanentWorkers(state).filter(worker => worker.id !== definition.id), definition.name);
      const official = { ...definition, name };
      if (isDeepStrictEqual(state.workers[index], official)) continue;
      if (index === -1) state.workers.push(official);
      else state.workers[index] = official;
    }
    const clearBuiltinOverrides = state.overrides.some(override => builtinWorkerIds.has(override.workerId));
    if (clearBuiltinOverrides) state.overrides = state.overrides.filter(override => !builtinWorkerIds.has(override.workerId));
    if (workspaceRegistry && !state.conversationPermissions) {
      const fallback = defaultProjectPermission() === 'read-only' ? 'read-only' : 'workspace-write';
      // Before workspace-wide permissions, each conversation had its own override.
      const legacy = new Map();
      if (!state.projectPermissions) {
        state.overrides = state.overrides.filter(({ conversationId, workerId, settings }) => {
          if (workerId !== projectWorkerId || !Object.hasOwn(settings, 'access')) return true;
          legacy.set(conversationId, settings.access);
          delete settings.access;
          return Object.keys(settings).length > 0;
        });
      }
      // Pin the old effective level on every existing chat. Only a saved choice
      // can seed the new default, so an untouched chat cannot erase a selection.
      const candidates = new Map();
      const archived = new Set(workspaceRegistry.archivedSessionIds);
      state.conversationPermissions = {};
      for (const workspace of workspaceRegistry.list()) {
        for (const id of workspace.sessionIds ?? []) {
          const access = state.projectPermissions?.[workspace.id] ?? legacy.get(id);
          const selected = workerAccessModes.includes(access);
          state.conversationPermissions[id] = selected ? access : fallback;
          if (selected && !archived.has(id)) candidates.set(id, workspace.path);
        }
      }
      const latest = candidates.size && store.latestInputConversation(projectWorkerId, candidates);
      state.lastProjectPermission = latest ? state.conversationPermissions[latest] : fallback;
      delete state.projectPermissions;
    }
    if (workspaceRegistry && knowledge && state.projectKnowledge) {
      // Recover an interrupted project removal or an ID reserved before a crash.
      const libraries = new Set(knowledge.list().map(library => library.id));
      pruneKnowledgeGrants(state, id => libraries.has(id), workspaceRegistry);
    }
    const migrateWorkerWorkspaces = state.workers.some(worker => Object.hasOwn(worker, 'workspace'));
    if (migrateWorkerWorkspaces) {
      for (const worker of state.workers) delete worker.workspace;
    }
    const migrateMembers = state.members === undefined;
    if (migrateMembers) {
      state.members = [];
      for (const task of state.tasks.select()) {
        if (task.conversationId && task.workerId) addMember(state, task);
      }
    }
    for (const member of state.members) {
      if (!builtinWorkerIds.has(member.workerId)) continue;
      const worker = state.workers.find(item => item.id === member.workerId);
      if (worker) member.workerName = worker.name;
    }
    for (const task of state.tasks.select({ needsTitle: true })) {
      task.title = taskTitle(undefined, task.prompt);
      if (task.routerSnapshot) task.routerSnapshot.title = task.title;
    }
    interruptTasks(state, { onStartup: true, archived: workspaceRegistry?.archivedSessionIds });
  }

  const {
    workerReplies, publishWorker, publishWorkerReply, finishWorkerReplies, saveBackground, updateTask,
    pendingReports, acknowledgeReport, onWorkerChanged,
  } = createWorkerDelivery({ getState: () => state, transaction, projectExecutionSnapshot, prepareProjectDraft, workspaceRegistry });
  const running = new Map();
  const localServices = createLocalServices(saveBackground);
  const browserTargets = new Map();
  let writeTail = Promise.resolve();
  let drainScheduled = false;
  let closed = false;
  let closing;
  let healthTimer;

  function reviewRunningTasks() {
    if (closed) return;
    for (const [id, runtime] of running) {
      if (!runtime.health) continue;
      try {
        const task = state.tasks.get(id);
        if (!task || !pendingStatuses.has(task.status)) continue;
        const previous = runtime.health.alert;
        const alert = runtime.health.review(task, projectPhase(task), runtime.execution);
        if (previous !== alert) publishWorker(task);
      } catch (error) {
        void diagnostics?.write('warn', 'app.worker.review', { category: 'feature', outcome: error.name });
      }
    }
  }

  const {
    bindBrowser, workspaces, registeredWorkspace, projectKnowledgeIds, projectWorkerWorkspace, usableWorkspace,
    validateWorkspace, taskRoute, taskImages, workspaceMethods,
  } = createWorkerWorkspace({
    getState: () => state, workspaceRegistry, dataDirectory, configDir, controlBrowser, browserTargets,
    models, credentials, attachments, knowledge, transaction, finishInputs, store, deleteHistory,
    stopRevokedAccess: () => stopRevokedAccess(), startDrain: () => startDrain(),
  });
  // The sidebar and Marina share input times. Never retain the underlying chat records here.
  const activityTimes = new Map();
  function invalidateActivity(changes) {
    for (const entry of changes.values()) {
      if (!entry) {
        activityTimes.clear();
        return;
      }
      activityTimes.delete(entry.task.conversationId);
    }
  }

  function transaction(change, committed, prepareBackgroundSave, checkAdmission) {
    const operation = writeTail.then(async () => {
      const draft = { ...structuredClone(settings), tasks: store.editTasks() };
      const value = await change(draft);
      const start = prepareBackgroundSave?.(draft, value);
      const { tasks, ...nextSettings } = draft;
      const changes = tasks.changes();
      if (start) {
        // Running work may already have reached Claude when a disk write fails.
        // Keep its identity in memory and let subsequent writes persist that state.
        store.stage(changes);
        invalidateActivity(changes);
        settings = nextSettings;
        state = { ...settings, tasks: store.tasks };
        start();
        if (beforeSave) await beforeSave(draft);
        store.commit(settings, changes);
        return value;
      }
      if (beforeSave) await beforeSave(draft);
      // Recheck the live Marina turn after async model selection and any
      // pending save. Once committed, the run owns its own cancellation.
      checkAdmission?.();
      store.commit(nextSettings, changes);
      invalidateActivity(changes);
      settings = nextSettings;
      state = { ...settings, tasks: store.tasks };
      committed?.(value);
      return value;
    });
    writeTail = operation.catch(() => {});
    return operation;
  }

  function requireOpen() {
    if (closed) throw new WorkerError('WorkPai 正在退出。', 503);
  }

  function requireUnarchived(conversationId) {
    if (workspaceRegistry?.archivedSessionIds?.includes(conversationId)) throw new WorkerError('请先恢复归档会话。', 409);
  }

  const {
    skillEnabled, skillCatalog, availableWorkerSkills, findWorkerSkills, marketSkills, listSkills, skillDetails, manageSkills,
    marketSkillDetails, repairMarketSkill, removeMarketSkill, setMarketSkill,
    externalSources, restoreExternalSkill, resolveExternalSkill, desktopSkillFile,
  } = createServiceSkills({ configDir, externalSkillDirectory, getState: () => state, requireOpen, usableWorkspace, transaction, listClaudeWorkerSkills });

  const { projectAccess, workerAccess, createDelegatedTask } = createWorkerDelegation({
    defaultProjectPermission, projectWorker, registeredWorkspace, builtinWorkerIds, skillEnabled,
    running, requireOpen, requireUnarchived, usableWorkspace,
    buildWorkerConfiguration: (...args) => buildWorkerConfiguration(...args), temporaryWorkerPrompt,
    models, findWorkerSkills,
  });

  const {
    interactionPolicy, requestFileApproval, requestBrowserCheck, requestPlaywrightCheck, requestWindowScreenshot,
    commandApprovalPolicy, requestCommandApproval, requestUserQuestions, requestWorkerInteraction,
    liveFileApprovals, liveQuestions, liveInteractions, stopRevokedAccess,
    pendingInteractionCounts, decideFileApproval, answerUserQuestions,
  } = createWorkerInteractions({
    getState: () => state, isClosed: () => closed, running, localServices, workspaceTools, diagnostics,
    attachments, registeredWorkspace, usableWorkspace, projectAccess, resolveWorker: (...args) => resolveWorker(...args),
    sessionWorker, workerOverride, workerAccess, transaction, requireOpen, getTask, publishWorker,
    normalizeWorkerQuestions, normalizeWorkerAnswers, browserCheckAction, browserCheckApprovalMs, browserCheckRunMs,
    browserFingerprint, normalizeBrowserCheck, readBrowserResource, checkBrowser, playwrightInput, playwrightApproval,
    playwrightRunMs, runPlaywrightCheck, captureTestWindow, verifyWindowScreenshot, windowScreenshotApproval,
    windowCheckApproval, windowsDiagnosisApproval, sidebarBrowserApproval, windowOperationApproval, windowHandoff,
  });

  const {
    routerTaskView, projectPhase, projectRunSummary, projectRun, projectActivity, listTasks, listWorkers,
    workspaceForRoster, resolveWorker, workerScope, workerFocus, requireWorker, projectResumeId,
    workerSession, workerEntries, planState, conversationHasRecords, buildWorkerConfiguration, views,
  } = createWorkerViews({
    getState: () => state, isClosed: () => closed, planReview: (...args) => planReview(...args),
    running, waitingForAction, publicTask, liveFileApprovals, liveQuestions, liveInteractions,
    requireOpen, requireUnarchived, transaction, stopRevokedAccess, workerOnly, knowledge, permanentWorkers,
    workerOverride, sessionWorker, workerInScope, workerAccess, projectWorker, projectWorkerWorkspace, projectAccess,
    registeredWorkspace, usableWorkspace, workspaces, validateWorkspace, workspaceRegistry, workerRecords, isStandalone,
    configDir, readTranscript, deleteHistory, worktrees, localServices, store, activityTimes,
    models, skillFile, skillEnabled, skillAuthorId, knowledgeAdministratorId, builtinWorkerIds, normalizeCapability,
    listClaudeWorkerSkills, skillCatalog, measuredWorkerPerformance, measuredWorkerToolTime, getTask, getDelegatedTask,
    projectExecutionSnapshot, addMember, freeWorkerName, temporaryWorkerPrompt,
  });

  const execute = createTaskExecutor({
    listTaskModels: models?.list && (() => models.list()),
    getState: () => state, isClosed: () => closed, getTask, transaction, requireOpen, requireUnarchived, updateTask, stopQueue, saveBackground,
    run, startGateway, onReceipt, readTranscript, taskRoute, resolveProjectModel, configDir, dataDirectory,
    registeredWorkspace, usableWorkspace, resolveWorker, workerAccess, workerEntries, worktrees,
    attachments, taskImages, reserveWorkspaceWrite, dispatchProjectWork,
    localServices, workspaceTools, beginFileChanges, officeKit, presentFiles, officePython, openConnectors,
    openProjectLedger, lookupMemory, profilePrompt, projectKnowledgeGuidance, knowledge, knowledgeAdministratorId,
    projectKnowledgeIds, prepareKnowledgeOperation, managePersonalKnowledge, readPersonalKnowledge,
    skillEnabled, availableWorkerSkills, resolveExternalSkill,
    listSkills, skillDetails, manageSkills, listProjectSkills, readProjectSkill, slashSkillNames,
    windowsDiagnosisApproval, prepareWindowsDiagnosis, runWindowsDiagnosis,
    initializeProjectInstructions, prepareProjectInstructions, temporaryWorkerPrompt, analysisScope,
    createDeliveryEvidence, parseWorkerHandoff, retryableInput, workerReplies, onProjectReply, publishWorker,
    publishWorkerReply, createWorkerOutput, saveGatewayReasoning, workerTurnMetrics, recordChatEvent,
    interactionPolicy, commandApprovalPolicy, requestWorkerInteraction, requestUserQuestions, requestFileApproval,
    requestCommandApproval, requestBrowserCheck, requestPlaywrightCheck, requestWindowScreenshot,
    questionCollection, approvalCollection, checkBrowser, controlBrowser, sidebarBrowserApproval, sidebarBrowserHandoffMs,
    captureTestWindow, createWindowCheck, windowDriver, windowTasks, isStandalone, windowCheckApproval,
    windowOperationApproval, windowHandoff, windowCheckTool, operateWindowTool, windowScreenshotTool,
    presentScreenshotsTool, browserFingerprint, diagnostics,
  });

  function beginShutdown() {
    closed = true;
    clearInterval(healthTimer);
    for (const runtime of running.values()) runtime.controller.abort();
  }

  function stopQueue() {
    // Stop new work after a queue failure. Startup can recover unfinished tasks.
    beginShutdown();
    for (const pending of workerReplies.values()) pending.resolve({ status: 'failed' });
  }

  const {
    dispatchProjectStage, projectExecution, projectExecutionDetails: readProjectExecutionDetails,
    requestProjectPlanning, prepareProjectStart, updateProjectExecution,
  } = createProjectExecutionService({
    getState: () => state, transaction, requireOpen, requireUnarchived, usableWorkspace, workspaceForRoster,
    builtinWorkerIds, resolveProjectModel, createDelegatedTask, projectExecutionSnapshot, projectExecutionDetails,
    prepareProjectDraft, applyProjectAction, running, startDrain, publishWorker, routerTaskView, finishWorkerReplies,
  });

  async function recover(task, runtime) {
    const { signal } = runtime.controller;
    const recovery = task.recovery;
    runtime.input.close();
    runtime.execution = { stage: 'retrying-model', attempt: 1, maxAttempts: 1, retryAt: recovery.retryAt };
    runtime.lastActivityAt = new Date().toISOString();
    publishWorker(task);
    let claimed;
    try {
      if (closed || !pendingRecovery(task)) throw new WorkerError('自动重试已过期。', 409);
      await delay(Math.max(0, Date.parse(recovery.retryAt) - Date.now()), undefined, { signal });
      signal.throwIfAborted();
      const selection = workerOverride(state, task.conversationId, projectWorkerId)?.model
        ?? await resolveProjectModel(task.conversationId);
      const model = selection && await models.select(selection);
      const cwd = await worktrees?.executionDirectory(task.conversationId, task.workspace) ?? task.workspace;
      claimed = await transaction(draft => {
        const current = getTask(draft, task.id);
        const workspace = workspaceRegistry.get(recovery.workspaceId);
        if (closed || signal.aborted || !pendingRecovery(current) || !pendingStatuses.has(current.status)
            || workspace?.path !== task.workspace || !workspace.sessionIds?.includes(task.conversationId)
            || workspaceRegistry.archivedSessionIds?.includes(task.conversationId)
            || cwd !== recovery.directory || !sameModel(model, current.model)
            || projectAccess(draft, task.conversationId, workspace) !== recovery.access
            || planState(draft, task.conversationId)?.id !== runtime.planModeId
            || draft.tasks.select({ conversationId: task.conversationId, statuses: [...pendingStatuses] })
              .some(row => row.id !== task.id)) return;
        current.recovery.startedAt = new Date().toISOString();
        current.status = 'running';
        return current;
      });
    } catch (error) {
      if (!signal.aborted) void diagnostics?.write('warn', 'app.worker.recovery', { category: 'feature', outcome: error.name });
    }
    if (!claimed || closed || signal.aborted) {
      const stopped = signal.aborted && !closed;
      await updateTask(task.id, { status: stopped ? 'cancelled' : 'interrupted', error: '',
        progress: stopped ? '任务已取消。' : '自动重试已停止，请检查会话后继续。' });
      return;
    }
    // Replace the closed input stream and reject callbacks from the old query.
    // The original run ID continues to own cancellation, usage and subscriptions.
    const next = createRuntime(claimed, false, runtime.controller);
    next.done = runtime.done;
    next.health = runtime.health;
    running.set(task.id, next);
    await execute(claimed, next);
  }

  function createRuntime(task, saveInBackground, controller) {
    const primary = task.chatInputs?.find(input => input.id === task.attemptInputId);
    // A project follow-up only enters Claude after it becomes the next primary input.
    const pending = (task.chatInputs ?? []).filter(input => input !== primary
      && input.state === 'queued' && !input.followUpRequestId);
    const promptId = primary?.id ?? randomUUID();
    const runtime = {
      workspace: task.workspace, workspaceId: registeredWorkspace(task.workspace)?.id,
      conversationId: task.conversationId, projectChat: task.workerId === projectWorkerId,
      controller, entries: new Map(), requestSamples: new Map(),
      prompt: primary?.text ?? (task.followUp || task.prompt), promptId, replyGuidance: primary?.replyGuidance,
      fromProjectComposer: primary?.fromProjectComposer,
      planModeId: primary?.planModeId, reviewedPlan: primary?.reviewedPlan,
      imageAttachments: primary?.imageAttachments, fileAttachments: primary?.fileAttachments, manualCompact: primary?.manualCompact,
      browserTarget: browserTargets.get(promptId),
      access: task.config.access, hasAdditionalInput: pending.length > 0, saveInBackground,
      input: createChatInput({ id: promptId }, pending, controller.signal),
    };
    browserTargets.delete(promptId);
    return runtime;
  }

  function startTask(task, saveInBackground = false) {
    const runtime = createRuntime(task, saveInBackground, new AbortController());
    running.set(task.id, runtime);
    if (runtime.projectChat) {
      runtime.health = createRunHealth((code, incident, outcome) => {
        void diagnostics?.write(code ? 'warn' : 'info', 'app.worker.health', {
          category: 'feature', sessionId: task.conversationId, operationId: task.id,
          stage: incident.kind ?? incident.code, outcome: code ?? outcome ?? 'resumed',
          ...(incident.code === 'repeat' && { batchId: incident.alertId, modelCalls: 0 }),
        });
      });
      healthTimer ??= setInterval(reviewRunningTasks, reviewInterval).unref();
    }
    const first = task.recovery ? Promise.resolve(task) : execute(task, runtime);
    runtime.done = first.then(pending => {
      runtime.retired = true;
      if (pending?.recovery) return recover(pending, runtime);
    }).catch(stopQueue).finally(() => {
      const current = running.get(task.id);
      current.health?.resetFailures('ended');
      current.retired = true;
      current.releaseWrite?.();
      running.delete(task.id);
      if (healthTimer && !running.size) {
        clearInterval(healthTimer);
        healthTimer = undefined;
      }
      startDrain();
    });
  }

  function startDrain() {
    if (closed || drainScheduled) return;
    drainScheduled = true;
    const tail = writeTail;
    void tail.then(async () => {
      drainScheduled = false;
      if (closed) return;
      // Use the settled state so queued cancellations and input commits precede a new run.
      if (tail !== writeTail) return startDrain();
      const project = workerOnly ? undefined : nextAutomaticProject(state);
      if (project) {
        const task = await transaction(async draft => {
          if (closed) return;
          const current = draft.projectExecutions.find(execution => execution.id === project.id);
          if (!current) return;
          const result = await advanceAutomaticProject(draft, current, dispatchProjectStage(draft, current),
            id => workspaceRegistry?.archivedSessionIds?.includes(id));
          return result.task ?? draft.tasks.get(current.attempts.at(-1)?.taskId)
            ?? { conversationId: current.conversationId, workerId: current.plans.at(-1).developerId };
        });
        if (task) publishWorker(task);
        startDrain();
        return;
      }
      const ready = !workerOnly && state.tasks.select({ statuses: [...eligibleForFollowUp] }).find(task => eligibleForFollowUp.has(task.status) && !running.has(task.id)
        && task.chatInputs?.some(waitingFollowUp));
      if (ready) {
        const task = await transaction(draft => {
          if (closed) return;
          const task = getTask(draft, ready.id);
          const input = task.chatInputs?.find(waitingFollowUp);
          if (!input || !eligibleForFollowUp.has(task.status)) return;
          const worker = draft.workers.find(item => item.id === task.workerId);
          if (!worker || workspaceRegistry?.archivedSessionIds?.includes(task.conversationId)) {
            finishInputs(task);
            return task;
          }
          const selection = task.followModel ? { reasoningEffort: task.reasoningEffort } : undefined;
          queueContinuation(draft, task, worker, input, task.conversationId, selection, true);
          return task;
        });
        if (task) publishWorker(task);
        startDrain();
        return;
      }
      for (const task of state.tasks.select({ statuses: ['queued'] })) {
        if (task.status !== 'queued' || (workerOnly && task.workerId !== projectWorkerId) || running.has(task.id)
            || workspaceRegistry?.archivedSessionIds?.includes(task.conversationId)
            || [...running.values()].some(runtime => conflictsWithRun(task, runtime))) continue;
        startTask(task);
      }
    }).catch(stopQueue);
  }

  function queueContinuation(draft, task, worker, input, conversationId, selection, legacy = false) {
    const access = workerAccess(draft, task, worker, conversationId, legacy);
    const effective = sessionWorker(worker, workerOverride(draft, conversationId, worker.id));
    if (legacy) delete task.routerSnapshot;
    else if (task.origin !== 'direct') task.routerSnapshot ??= publicTask(task);
    task.chatInputs ??= [];
    if (!task.chatInputs.includes(input)) task.chatInputs.push(input);
    delete task.summary;
    delete task.handoff;
    task.toolDurationMs ??= measuredWorkerToolTime(task.activity);
    if (task.sessionId && !task.sessionStartedAt) task.sessionStartedAt = task.attemptCreatedAt ?? task.updatedAt;
    Object.assign(task, {
      followUp: input.text, config: { prompt: worker.prompt, skills: worker.skills, access },
      ...attemptReasoning(effective, task.model, selection),
      attemptInputId: input.id, attemptConversationId: conversationId, attemptKind: legacy ? 'legacy' : 'chat',
      status: 'queued', phase: 'queued', activity: [],
      progress: legacy ? '等待继续任务。' : '等待 Worker 回复。', error: '', attemptCreatedAt: input.at, updatedAt: input.at,
    });
    draft.tasks.put(task);
  }

  const { planReview, runProjectWorker, ...admissionMethods } = createWorkerAdmission({
    getState: () => state, isClosed: () => closed,
    workerOnly, transaction, requireOpen, requireUnarchived, workerScope, workerRecords, workerFocus,
    workerSession, requireWorker, projectResumeId, planState, getTask, finishInputs, finishWorkerReplies,
    running, workerReplies, publishWorker, initializeProjectInstructions, slashSkillNames, browserTargets, bindBrowser,
    projectAccess, registeredWorkspace, usableWorkspace, projectWorkerWorkspace, workspaceRegistry, workerOverride,
    sessionWorker, workerAccess, attemptReasoning, models, taskRoute, resolveProjectModel, queueContinuation, queueReport,
    stopRevokedAccess, startDrain, startTask, projectPhase,
  });

  return {
    ...workspaceMethods,
    marketSkills: () => marketSkills(), externalSources, restoreExternalSkill, desktopSkillFile,
    hasWorkerWorkspace: cwd => Boolean(workspaceForRoster(cwd)),
    findWorkerSkills,
    ...views,
    knowledge,
    marketSkillDetails, manageSkills, repairMarketSkill, removeMarketSkill, setMarketSkill,
    listTasks,
    usageHistory: store.usageHistory,
    projectWorkerWorkspace,
    async reviewProjectWorktree(conversationId, cwd, signal, token) {
      const workspace = await usableWorkspace(cwd);
      requireUnarchived(conversationId);
      const directory = await worktrees.executionDirectory(conversationId, workspace);
      if (directory === workspace) throw new WorkerError('这条会话没有独立工作树。', 404);
      const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const reserve = path => reserveWorkspaceWrite(path, waitSignal, () => {}).catch(error => {
        if (!signal.aborted && waitSignal.aborted) throw new WorkerError('工作目录仍有写入正在进行，请稍后重试。', 409);
        throw error;
      });
      const releaseSource = await reserve(directory);
      let releaseTarget;
      try {
        if (token !== undefined) releaseTarget = await reserve(workspace);
        signal.throwIfAborted();
        requireUnarchived(conversationId);
        if (workerRecords(state, conversationId, projectWorkerId, workspace).some(task => pendingStatuses.has(task.status))) {
          throw new WorkerError('请等当前会话完成后再审阅改动。', 409);
        }
        return await worktrees.review(conversationId, workspace, token);
      } finally {
        releaseTarget?.();
        releaseSource();
      }
    },
    runProjectWorker,
    getTask: id => routerTaskView(getDelegatedTask(state, id)),
    pendingInteractionCounts, decideFileApproval, answerUserQuestions,
    listWorkers,
    pendingReports, acknowledgeReport, onWorkerChanged,
    hasPendingTasks: () => running.size > 0 || state.tasks.select({ statuses: [...pendingStatuses] }).length > 0,
    projectActivity, projectRun,
    pendingProjectRuns() {
      return state.tasks.select({ workerId: projectWorkerId, statuses: [...pendingStatuses] })
        .map(task => ({ ...projectRunSummary(task), directory: task.workspace }));
    },
    projectWorkerRunning: conversationId => state.tasks.select({ conversationId, workerId: projectWorkerId, statuses: [...pendingStatuses] }).length > 0,
    hasConversationHistory: id => conversationHasRecords(id, false),
    projectExecution, projectExecutionDetails: readProjectExecutionDetails,
    requestProjectPlanning, prepareProjectStart, updateProjectExecution,
    ...admissionMethods,
    async dispatch(input) {
      const task = await transaction(draft => createDelegatedTask(draft, input), task => {
        if (task.takeoverProgress) running.get(task.replacementTaskId)?.controller.abort();
      });
      if (task.takeoverProgress) {
        const source = getTask(state, task.replacementTaskId);
        publishWorker(source);
        finishWorkerReplies(source);
      }
      startDrain();
      publishWorker(task);
      return routerTaskView(task);
    },
    async cancel(id) {
      requireOpen();
      const task = getDelegatedTask(state, id);
      const runtime = running.get(id);
      if (pendingStatuses.has(task.status) && runtime) {
        runtime.controller.abort();
        return publicTask(task);
      }
      if (task.status !== 'queued') throw new WorkerError('这个任务已停止。', 409);
      const cancelled = await transaction(draft => {
        const task = getDelegatedTask(draft, id);
        const runtime = running.get(id);
        if (pendingStatuses.has(task.status) && runtime) {
          runtime.controller.abort();
          return task;
        }
        if (task.status !== 'queued') throw new WorkerError('这个任务已停止。', 409);
        Object.assign(task, { status: 'cancelled', phase: 'cancelled', progress: '任务已取消。', updatedAt: new Date().toISOString() });
        finishInputs(task);
        queueReport(draft, task);
        return task;
      });
      publishWorker(cancelled);
      finishWorkerReplies(cancelled);
      return publicTask(cancelled);
    },
    beginShutdown,
    close() {
      return closing ??= (async () => {
        beginShutdown();
        const runtimes = [...running.values()];
        await Promise.all(runtimes.map(runtime => runtime.done));
        await localServices.close();
        await writeTail;
        if (state.tasks.select({ statuses: [...pendingStatuses] }).length) await transaction(interruptTasks);
      })().finally(() => {
        for (const pending of workerReplies.values()) pending.resolve({ status: 'failed' });
        store.close();
      });
    },
  };
}
