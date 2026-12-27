import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill';
import { limitWorkerAccess } from './access.js';
import { taskFileAccess } from './attachments.js';
import { createChatInput } from './chat-input.js';
import { ClaudeContextWindowError } from './claude-failures.js';
import { helpTool } from './claude-help.js';
import type { WorkerImage } from './claude-inputs.js';
import { diagnoseAclTool, loadOfficeSkillTool, readSkillResourceTool, skillToolActions } from './claude-skill-tools.js';
import type { ProjectSkills } from './claude-skills.js';
import type { ClaudeWorkerOptions } from './claude-worker.js';
import type { MeasuredRequestContext } from './context-usage.js';
import { WorkerError } from './errors.js';
import { createExecutionStatus } from './execution-status.js';
import type { WorkerGateway } from './gateway.js';
import { createResponsesReplay } from './gateway-responses-replay.js';
import { reasoningRejectionMessage } from './gateway-errors.js';
import { resolveWorkerReasoning } from './models.js';
import { officeToolNames } from './office.js';
import { completedSourceEvidence, openingPrompt, promptWithSourceEvidence, promptWithUserRequests,
  recoveryPrompt, uniqueAttachments, workerRecords } from './service-delegation.js';
import type { ExecutionTask, Knowledge, KnowledgeChange, KnowledgeScope, ProjectReply, RequestSample, RunOutput,
  SkillResult, Speech, TaskExecutorDependencies, TaskMetrics, TaskRuntime, TaskUpdate, WindowCheck } from './service-execute-types.js';
import { boundedText, executionMessage } from './service-values.js';
import { hasInstallCommand, marketInstallTargets, marketNames, requestedSkillActions, skillAuthorId } from './skill-authoring.js';
import { skillFile } from './skill-files.js';
import { isExternalSkillId, projectSkillReferences } from './external-skills.js';
import { skillTurnReceipts } from './skill-receipts.js';
import { isOfficeSkill, isSystemNativeSkill, windowsDiagnosisSkill } from './system-skills.js';
import { requestsIndependentReview, requestsTaskSettings, taskSettingsContext } from './task-assistants.js';
import { mergeWorkerUsage, sdkTurnUsage, type WorkerUsage } from './usage.js';
import { completedReplies, type WorkerTurnMetric } from './worker-history.js';
import { updateGroupChecklist, updateWorkerChecklist, updateWorkerSubagent } from './worker-progress.js';
import { assistantEntryId, interruptedAttempts, latestSessionContext, projectWorkerId, projectWorkerName,
  resumeSessionId, sameModel, sessionFields } from './worker-session.js';
import { historySaveTool, unavailableOfficeTools, workspaceCommandApprovalMs } from './workspace-mcp.js';
import { authorizeComputerUseAction } from './computer-use-policy.js';

function canRetryFreshSession(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error.code === 'CLAUDE_CONTEXT_WINDOW_EXCEEDED' || error.code === 'CLAUDE_SESSION_UNAVAILABLE')
    && 'canRetryFreshSession' in error && error.canRetryFreshSession;
}

// Keep listing saved files when the store is unavailable. The existing attachment
// reader converts stream failures into the usual "please upload again" result.
const unavailableFiles = { readFileStream(): never { throw new Error('附件存储不可用。'); } };

export function createTaskExecutor(deps: TaskExecutorDependencies) {
  const {
    getState, isClosed, getTask, transaction, requireOpen, requireUnarchived, updateTask, stopQueue, saveBackground,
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
  } = deps;
  const currentPolicy = (taskId: string) => {
    const state = getState();
    return interactionPolicy(state, getTask(state, taskId));
  };

  return async function execute(task: ExecutionTask, runtime: TaskRuntime): Promise<ExecutionTask | void> {
    const { controller } = runtime;
    const signal = controller.signal;
    const interactionLifetime = new AbortController();
    let windowCheck: WindowCheck | undefined;
    let attemptUsage: WorkerUsage | undefined;
    let gateway: WorkerGateway | undefined;
    let translated = false;
    const usageRequests: NonNullable<TaskMetrics['usageRequests']> = [];
    const requestSamples = new Map<string, RequestSample>();
    const requestContexts = new Map<string, MeasuredRequestContext>();
    let output: RunOutput | undefined;
    let started = false;
    let runError: unknown;
    let progressInputId: string | undefined;
    const speechKey = JSON.stringify([task.conversationId, task.workerId, runtime.promptId]);
    function notifyVoiceSpeech(update: Speech) {
      try { workerReplies.get(speechKey)?.onSpeech?.(update); }
      catch { /* A playback failure must not affect the Claude turn. */ }
    }
    const collectHandoff = (task.workerId === projectWorkerId || task.origin !== 'direct') && task.attemptKind !== 'chat';
    const projectPlanning = collectHandoff && Boolean(task.projectPlanning);
    const analysisOnly = task.analysisOnly === true && task.attemptKind === undefined;
    const projectChat = task.workerId === projectWorkerId;
    let readingReply = projectChat && runtime.fromProjectComposer && !runtime.manualCompact && Boolean(onProjectReply);
    function publishProjectReply(event: ProjectReply) {
      if (!readingReply || !onProjectReply) return;
      try { onProjectReply(task.conversationId, { requestId: runtime.promptId, ...event }); }
      catch { /* Playback is independent of model execution. */ }
      if (event.type === 'finish' || event.type === 'cancel') readingReply = false;
    }
    publishProjectReply({ type: 'start', ...(runtime.planModeId && { planning: true }) });
    const knowledgeAdmin = task.workerId === knowledgeAdministratorId;
    const knowledgeProjectId = projectChat && knowledge ? registeredWorkspace(task.workspace)?.id : undefined;
    let personalKnowledgeApproval: Promise<void> | undefined;
    function requireKnowledgeProject() {
      signal.throwIfAborted();
      if (!knowledgeProjectId || registeredWorkspace(task.workspace)?.id !== knowledgeProjectId) {
        throw new WorkerError('当前项目已不可用。', 403);
      }
      return knowledgeProjectId;
    }
    const knowledgeScope = () => {
      if (knowledgeAdmin) return undefined;
      if (!projectChat) return getState().workers.find(item => item.id === task.workerId)?.knowledgeLibraryIds ?? [];
      return projectKnowledgeIds(requireKnowledgeProject());
    };
    async function confirmKnowledge(toolUseId: string, question: string, header: string) {
      const answer = await requestUserQuestions(task, runtime, interactionLifetime.signal, {
        toolUseId, signal, questions: [{ question, header, options: [
          { label: '允许一次', description: '仅确认卡片中显示的请求' },
          { label: '拒绝', description: '保留当前状态' },
        ] }],
      });
      if (answer?.[0]?.selected[0] !== '允许一次') throw new WorkerError('用户未确认本次知识库操作。', 403);
      signal.throwIfAborted();
    }
    async function readKnowledgeScope(scope: KnowledgeScope) {
      const available = knowledgeScope();
      if (!projectChat || scope !== 'personal') return available;
      personalKnowledgeApproval ??= confirmKnowledge('knowledge:personal', '允许本轮查询个人知识库吗？', '知识库访问');
      await personalKnowledgeApproval;
      knowledgeScope();
      return undefined;
    }
    async function manageProjectKnowledge(knowledge: Knowledge, input: KnowledgeChange) {
      signal.throwIfAborted();
      const libraryIds = knowledgeScope();
      const withinProject = !input.libraryId || libraryIds?.includes(input.libraryId);
      if (!withinProject) {
        if (!personalKnowledgeApproval) throw new WorkerError('请先通过知识库读取工具请求个人库访问。', 403);
        await personalKnowledgeApproval;
      }
      const { operation, label, version } = prepareKnowledgeOperation(knowledge, input);
      const creating = operation.action === 'create_library';
      const question = creating ? `允许${label}并授权当前项目访问吗？` : `允许${label}吗？`;
      await confirmKnowledge(`knowledge:${browserFingerprint(JSON.stringify(operation))}`, question, '知识库操作');
      if (withinProject && operation.libraryId && !knowledgeScope()?.includes(operation.libraryId)) {
        throw new WorkerError('该知识库的项目授权已撤销。', 403);
      }
      if (prepareKnowledgeOperation(knowledge, operation).version !== version) {
        throw new WorkerError('等待确认期间目标已有变化，请重新读取后再申请。', 409);
      }
      if (!creating) return managePersonalKnowledge(knowledge, operation);

      // Grants and libraries live in separate databases. Reserve a fresh ID first
      // so a failed grant cannot leave a new library inaccessible to its project.
      const libraryId = randomUUID();
      await transaction(draft => {
        const projectId = requireKnowledgeProject();
        draft.projectKnowledge ??= {};
        draft.projectKnowledge[libraryId] = [projectId];
      });
      try {
        requireKnowledgeProject();
        return managePersonalKnowledge(knowledge, operation, libraryId);
      } catch (error) {
        // A failed directory operation can already have a committed library row.
        if (!knowledge.list().some(row => row.id === libraryId)) {
          await transaction(draft => { delete draft.projectKnowledge?.[libraryId]; });
        }
        throw error;
      }
    }
    const skillReferences = projectChat && runtime.fromProjectComposer ? projectSkillReferences() : undefined;
    const requestedSkills = skillReferences
      ? [...new Set(Array.from(runtime.prompt.matchAll(skillReferences), match => match[2]))] : [];
    const skillRequest = projectChat ? (skillReferences ? runtime.prompt.replace(skillReferences, '$1') : runtime.prompt)
      : task.workerId === skillAuthorId && (collectHandoff ? task.skillRequest : runtime.prompt);
    const skillActions = skillRequest ? requestedSkillActions(skillRequest) : [];
    const verifySkillInstall = collectHandoff && !projectChat && skillActions.includes('install');
    let selectedMarketIds: string[] | undefined;
    const skillReceipts = skillTurnReceipts();
    let catalog: ProjectSkills['catalog'] = null;
    const installs: SkillResult[] = [];
    let skillNotice: string | undefined;
    runtime.skillAuthorization = new AbortController();
    if (runtime.hasAdditionalInput) runtime.skillAuthorization.abort();
    const skillSignal = AbortSignal.any([signal, runtime.skillAuthorization.signal]);
    let skillInstallError: unknown;

    const publish = () => publishWorker(task);
    const execution = createExecutionStatus({ runtime, signal, publish, assistantEntryId });
    const messages = createWorkerOutput({
      runtime, signal, publish,
      onText: projectChat ? (event, row) => {
        notifyVoiceSpeech({ type: 'text', id: event.id, text: row.text });
        publishProjectReply({ type: 'text', id: row.id, text: row.text, partial: event.partial === true });
      } : undefined,
      saveReasoning: (sessionId, rows, replay) => transaction(draft => saveGatewayReasoning(getTask(draft, task.id), sessionId, rows, replay)),
    });

    function onStop() {
      runtime.input.close();
      notifyVoiceSpeech({ type: 'reset' });
      publishProjectReply({ type: 'cancel' });
      execution.setExecution('stopping');
    }
    signal.addEventListener('abort', onStop, { once: true });
    try {
      if (!runtime.saveInBackground) {
        await updateTask(task.id, { status: 'running', phase: 'starting', progress: `正在启动 ${projectWorkerName}。` });
      }
      signal.throwIfAborted();
      const route = await taskRoute(task);
      const reasoning = resolveWorkerReasoning(route, task.reasoningEffort, { followModel: task.followModel });
      if (task.reasoningEffort && !reasoning.acceptsLegacyEffort
        && !['default', 'provider-default', reasoning.effort].includes(task.reasoningEffort)) {
        const choices = reasoning.efforts.length ? `可用档位包括 ${reasoning.efforts.join('、')}。` : '';
        throw new WorkerError(`所选推理档位已不适用于当前模型，请重新选择。${choices}`);
      }
      const workspace = await usableWorkspace(task.workspace);
      const cwd = runtime.cwd = projectChat && worktrees ? await worktrees.executionDirectory(task.conversationId, workspace) : workspace;
      const inherited = projectChat ? worktrees?.continuation?.(task.conversationId) : undefined;
      let reservation: Promise<void> | undefined;
      const reserveWrite = (toolSignal = signal) => {
        toolSignal.throwIfAborted();
        reservation ??= reserveWorkspaceWrite(cwd, toolSignal === signal ? signal : AbortSignal.any([signal, toolSignal]), () => {
          runtime.waitingForWrite = true;
          execution.setExecution('waiting-workspace-write');
        }).then(release => {
          runtime.releaseWrite = release;
        }).finally(() => {
          if (!runtime.releaseWrite) reservation = undefined;
          if (!runtime.waitingForWrite) return;
          runtime.waitingForWrite = false;
          execution.resumeAfterWrite();
        });
        return reservation.then(() => toolSignal.throwIfAborted());
      };
      const { manualCompact } = runtime;
      const summarizing = () => manualCompact || runtime.compactingSince !== undefined;
      // SDK 0.3.332 can emit status:null just before the actual compact_boundary.
      let pendingCompactStart: string | undefined;
      const records = workerRecords(getState(), task.conversationId, task.workerId, workspace);
      const source = task.chatInputs?.[0];
      const resumeFrom = source?.resumeFrom;
      const attempts = resumeFrom ? interruptedAttempts(records.filter(
        (record): record is ExecutionTask & Required<Pick<ExecutionTask, 'chatInputs'>> => record.chatInputs !== undefined,
      ), resumeFrom) : undefined;
      const original = attempts?.[0].chatInputs[0];
      const imageRefs = runtime.imageAttachments ?? original?.imageAttachments ?? (task.attemptKind === undefined ? task.imageAttachments : undefined);
      const fileRefs = runtime.fileAttachments ?? original?.fileAttachments ?? (task.attemptKind === undefined ? task.fileAttachments : undefined);
      const visibleFiles = uniqueAttachments([...(fileRefs ?? []), ...(inherited?.rows.flatMap(row => row.fileAttachments ?? []) ?? [])]);
      const files = visibleFiles.length ? taskFileAccess(attachments ?? unavailableFiles, visibleFiles, signal) : undefined;
      const currentTask = getTask(getState(), task.id);
      const reviewPlan = Boolean(runtime.planModeId);
      const directSkills = projectChat && !manualCompact && !requestedSkills.length && runtime.prompt.trim() !== initializeProjectInstructions;
      const independentReview = directSkills && (task.projectReview === true || requestsIndependentReview(runtime.prompt));
      const restrictedTurn = reviewPlan || independentReview;
      const taskSettings = directSkills && requestsTaskSettings(runtime.prompt)
        ? await taskSettingsContext(deps.listTaskModels, {
          provider: task.model?.provider, model: route.model ?? task.model?.model,
          effort: reasoning.effort, efforts: reasoning.efforts,
        }) : undefined;
      if (reviewPlan && getState().projectPlans?.[task.conversationId]?.id !== runtime.planModeId) {
        throw new WorkerError('计划模式已退出。', 409);
      }
      const resume = resumeSessionId(task, records);
      if (resume) messages.restoreReplay(records, task.model, resume);
      const responsesReplay = route.protocol === 'openai-responses' ? createResponsesReplay(
        records.flatMap(record => resume && sameModel(record.model, task.model)
          && record.responsesReplay?.sessionId === resume ? [record.responsesReplay] : []),
        change => transaction(draft => {
          signal.throwIfAborted();
          const sessionId = runtime.sessionId;
          if (!sessionId) throw new WorkerError('当前会话尚未建立。');
          if (change.kind === 'prune') {
            for (const record of workerRecords(draft, task.conversationId, task.workerId, workspace)) {
              const replay = record.responsesReplay;
              if (replay?.sessionId !== sessionId || !sameModel(record.model, task.model)) continue;
              replay.groups = replay.groups.filter(group => group.agent || !change.discarded.has(group.assistant));
              delete replay.compacted;
              if (!replay.groups.length) delete record.responsesReplay;
            }
            return;
          }
          const current = getTask(draft, task.id);
          if (current.responsesReplay?.sessionId !== sessionId) {
            current.responsesReplay = { version: 1, sessionId, groups: [] };
          }
          if (change.kind === 'compact') current.responsesReplay.compacted = true;
          else current.responsesReplay.groups.push(change.group);
        }),
      ) : undefined;
      let continuation: ClaudeWorkerOptions['continuation'];
      if (inherited?.rows.length && !manualCompact) {
        const inheritedImages = uniqueAttachments(inherited.rows.flatMap(row => row.imageAttachments ?? []));
        const imageIds = new Map(inheritedImages.map((image, index) => [image.attachmentId, index + 1]));
        const fileIds = new Map(visibleFiles.map((file, index) => [file.attachmentId, index + 1]));
        const history = inherited.rows.map(row => JSON.stringify({ role: row.type, text: row.text,
          ...(row.imageAttachments?.length && { images: row.imageAttachments.map(image => ({ id: imageIds.get(image.attachmentId), name: image.name })) }),
          ...(row.fileAttachments?.length && { files: row.fileAttachments.map(file => ({ id: fileIds.get(file.attachmentId), name: file.name })) }),
        })).join('\n');
        const contextBudget = Math.min(24_000, Math.floor((route.contextWindow ?? 32_000) / 4));
        const recentStart = history.length > contextBudget ? history.indexOf('\n', history.length - contextBudget) + 1 : 0;
        continuation = {
          recent: recentStart ? history.slice(recentStart) : history.slice(-contextBudget),
          history: offset => ({ text: history.slice(offset, offset + 12_000),
            ...(offset + 12_000 < history.length && { nextOffset: offset + 12_000 }) }),
          ...(route.acceptsImages && inheritedImages.length && { async image(id) {
            const ref = inheritedImages[id - 1];
            if (!ref) throw new WorkerError('找不到这张来源图片。', 404);
            return (await taskImages([ref], route, signal))[0].source;
          } }),
        };
      }
      if (manualCompact && !resume) throw new WorkerError('请先用当前模型完成一轮对话，再压缩会话。');
      const previousContextWindow = manualCompact && latestSessionContext(records, resume, task.model)?.contextWindow;
      const worker = resolveWorker(getState(), task.workerId);
      if (!worker) throw new WorkerError('找不到这个专家。', 404);
      const access = independentReview ? 'read-only' : limitWorkerAccess(currentTask.config.access,
        workerAccess(getState(), currentTask, worker, currentTask.attemptConversationId, task.attemptKind === 'legacy'));
      if (task.projectExecutionId && task.attemptKind !== 'chat' && access !== task.delegatedAccess) {
        throw new WorkerError('本阶段所需的专家权限已收窄，请检查授权后重跑。', 403);
      }
      runtime.access = access;
      let dispatch: ReturnType<NonNullable<TaskExecutorDependencies['dispatchProjectWork']>> | undefined;
      const canDispatch = projectChat && dispatchProjectWork && cwd === workspace && access !== 'read-only'
        && !manualCompact && task.origin === 'direct';
      const startParallelWork: ClaudeWorkerOptions['startParallelWork'] = dispatchProjectWork && ((jobs, toolSignal) => {
        const policy = () => currentPolicy(task.id);
        const originalPolicy = policy();
        dispatch ??= dispatchProjectWork({ workspace, origin: task.conversationId, jobs, text: runtime.prompt,
          imageAttachments: imageRefs, fileAttachments: fileRefs, model: task.model, reasoningEffort: task.reasoningEffort,
          signal: AbortSignal.any(toolSignal ? [signal, toolSignal] : [signal]),
          checkAccess() {
            requireUnarchived(task.conversationId);
            if (policy() !== originalPolicy) throw new WorkerError('会话权限已变化，请重新交办。', 409);
          },
        });
        return dispatch;
      });
      const initializeInstructions = projectChat && !imageRefs?.length && !fileRefs?.length
        && runtime.prompt.trim() === initializeProjectInstructions;
      const proposeProjectInstructions: ClaudeWorkerOptions['proposeProjectInstructions'] = async (patch, beforeSave) => {
        signal.throwIfAborted();
        const proposed = prepareProjectInstructions(cwd, patch);
        if (proposed.unchanged) return { path: proposed.name, status: 'unchanged' };
        if (access === 'read-only') return { path: proposed.name, status: 'preview', message: '当前会话只读，请把差异交给用户审阅。' };
        const policy = currentPolicy(task.id);
        const approved = await requestWorkerInteraction(task, runtime, interactionLifetime.signal,
          { signal, toolUseId: `project-setup:${browserFingerprint(patch)}` }, questionCollection, {
            projectInstructionsPatch: patch,
            questions: [{
              header: '项目约定',
              question: `应用对 ${proposed.name} 的${proposed.create ? '新建' : '修改'}吗？`,
              multiSelect: false,
              options: [
                { label: '应用', description: '保存上方显示的差异' },
                { label: '取消', description: '保留工作区现状' },
              ],
            }],
          }, interactionPolicy);
        signal.throwIfAborted();
        if (approved?.[0]?.selected[0] !== '应用') return { path: proposed.name, status: 'declined' };
        await reserveWrite();
        await beforeSave?.(join(cwd, proposed.name));
        signal.throwIfAborted();
        if (policy !== currentPolicy(task.id)) throw new WorkerError('审阅后项目权限已变化，请重新发起。', 409);
        proposed.save();
        return { path: proposed.name, status: 'saved' };
      };
      const scope = { conversationId: task.conversationId, workerId: task.workerId, cwd: workspace };
      const resolveNativeSkill = (name: string, toolSignal: AbortSignal, options?: { model: true }) =>
        readProjectSkill?.(scope, cwd, name, toolSignal, options);
      const nativeSkills: SkillDefinition[] = [];
      const useProjectSkills = projectChat && !manualCompact && !initializeInstructions;
      if (useProjectSkills && runtime.fromProjectComposer && readProjectSkill) {
        for (const name of slashSkillNames(runtime.prompt)) {
          if (['plan', 'compact', 'init-project'].includes(name)) continue;
          const skill = await resolveNativeSkill(name, signal);
          if (skill && !nativeSkills.some(item => item.name === skill.name)) nativeSkills.push(skill);
        }
      }
      let defaultNativeSkills: SkillSummary[] = [];
      if (useProjectSkills && listProjectSkills) {
        // Discover tool resources once. Never load a namesake's body or block chat on a slow provider.
        const discovery = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
        try {
          const summaries = await listProjectSkills(scope, cwd, discovery);
          defaultNativeSkills = summaries.filter(skill => isSystemNativeSkill(skill) && skill.invocation.modelInvocable
            && (skill.name !== windowsDiagnosisSkill || process.platform === 'win32')
            && !nativeSkills.some(selected => selected.name === skill.name));
        } catch {
          // The built-in instructions remain available even without the optional DSH tools.
          signal.throwIfAborted();
        }
      }
      const toolSkills = [...nativeSkills, ...defaultNativeSkills];
      const diagnosis = toolSkills.find(skill => skill.name === windowsDiagnosisSkill && isSystemNativeSkill(skill));
      const historySource: ClaudeWorkerOptions['historySource'] = projectChat && !restrictedTurn && !manualCompact && !initializeInstructions && access !== 'read-only' ? {
        async read(toolSignal) {
          const current = workerRecords(getState(), task.conversationId, task.workerId, workspace);
          const rows = await workerEntries(current, cwd, toolSignal, { view: 'source' });
          return completedReplies(current, rows, inherited?.rows);
        },
        checkAccess() {
          requireUnarchived(task.conversationId);
          const latest = getTask(getState(), task.id);
          const granted = workerAccess(getState(), latest, worker);
          if (limitWorkerAccess(latest.config.access, granted) === 'read-only') throw new WorkerError('当前会话只读。', 403);
        },
      } : undefined;
      const canDiagnose = diagnosis && process.platform === 'win32' && !restrictedTurn && access !== 'read-only';
      const canVerify = projectChat && !restrictedTurn && !analysisOnly && !projectPlanning && !(collectHandoff && task.projectReview)
        && !manualCompact && !initializeInstructions && Boolean(attachments?.saveImage);
      const canCaptureWindow = canVerify && Boolean(captureTestWindow);
      const controlled = canCaptureWindow && windowTasks && !isStandalone?.(registeredWorkspace(workspace));
      const canTestWindow = canCaptureWindow && !controlled && access === 'full-access';
      function openWindowCheck() {
        const policy = currentPolicy(task.id);
        if (!policy) throw new WorkerError('当前会话的窗口授权已失效。');
        const controller = new AbortController();
        const approvals = runtime.activeApprovals ??= new Map();
        approvals.set(controller, { policy, getPolicy: interactionPolicy });
        const live = AbortSignal.any([signal, interactionLifetime.signal, controller.signal]);
        const valid = () => !live.aborted && policy === currentPolicy(task.id);
        return createWindowCheck({
          signal: live, driver: windowDriver, controlled,
          onClose: () => approvals.delete(controller),
          async approve(target, approvalSignal, step, control) {
            if (!valid()) return { allowed: false, decision: 'deny' as const };
            const authorization = authorizeComputerUseAction({ access, controlled, action: step.action, target: step.target,
              value: step.value, direction: step.direction, control });
            if (authorization.decision === 'auto') return authorization;
            if (authorization.decision === 'deny' || authorization.decision === 'handoff') return authorization;
            const approved = await requestWorkerInteraction(task, runtime, interactionLifetime.signal, {
              toolUseId: 'window:' + randomUUID(), signal: approvalSignal,
              // Only the pending card needs the value. Do not copy it to the approval log.
              preview: control && { target: step.target, role: control.role, name: control.name, automationId: control.automationId,
                value: step.value, direction: step.direction },
            }, approvalCollection, { tool: controlled ? windowOperationApproval : windowCheckApproval,
              path: target.title, scope: target.path, ...(controlled && { windowAppId: target.windowAppId, windowAction: step.action, access }) }, interactionPolicy);
            return { allowed: approved === true && !approvalSignal.aborted && valid(), decision: 'confirm' as const };
          },
          async handoff(target, waiting, uncertain) {
            if (valid()) await requestWorkerInteraction(task, runtime, interactionLifetime.signal, {
              toolUseId: 'window-handoff:' + randomUUID(), signal: waiting,
            }, approvalCollection, { tool: windowHandoff, path: target.title, uncertain }, interactionPolicy);
          },
          record(target, action, outcome, durationMs, decision) {
            const identity = target && [target.windowAppId, target.appId, target.path, target.pid, target.started, target.hwnd];
            void diagnostics?.write('info', 'app.worker.window', {
              category: 'feature', sessionId: task.conversationId, workspaceId: runtime.workspaceId, operationId: task.id,
              stage: action, outcome, durationMs, ...(decision && { decision }),
              ...(identity && { artifactId: browserFingerprint(JSON.stringify(identity)) }),
            });
          },
        });
      }
      const runWindow: WindowCheck['run'] = async (input, toolSignal) => {
        windowCheck ??= openWindowCheck();
        return windowCheck.run(input, toolSignal);
      };
      const usesOfficeSkill = toolSkills.some(isOfficeSkill);
      // The SDK reports synthetic Messages usage for translated protocols. Only count the upstream receipts.
      translated = route.protocol === 'openai-completions' || route.protocol === 'openai-responses';
      if (route.baseUrl) {
        // Claude resume may advertise previous MCP schemas even when the SDK now denies those tools.
        const officeNames = manualCompact ? [] : officeToolNames({ officeKit: restrictedTurn || initializeInstructions ? undefined : officeKit,
          access, acceptsImages: route.acceptsImages, presentFiles: restrictedTurn ? undefined : presentFiles });
        gateway = await startGateway({
          ...route, signal, onReceipt, responsesReplay, onModelActivity: execution.onModelActivity, reasoning: reasoning.gateway, reasoningReplay: messages.reasoningReplay,
          excludedTools: new Set([...unavailableOfficeTools(officeNames),
            ...(!useProjectSkills ? [helpTool] : []),
            ...(canTestWindow ? [] : [windowCheckTool]),
            ...(controlled ? [] : [operateWindowTool]),
            ...(canCaptureWindow ? [] : [windowScreenshotTool]),
            ...(canVerify && attachments?.readImage ? [] : [presentScreenshotsTool]),
            ...(historySource ? [] : [historySaveTool]),
            ...(!canDiagnose ? [diagnoseAclTool] : []),
            ...(!usesOfficeSkill ? [loadOfficeSkillTool] : []),
            ...(!usesOfficeSkill && !toolSkills.some(skill => skill.name !== windowsDiagnosisSkill && skill.resourceBase?.kind === 'directory')
              ? [readSkillResourceTool] : []),
          ]),
          onReasoningRejection(message = reasoningRejectionMessage) { execution.onReasoningRejection(message); },
          onReasoning(event) {
            if (!summarizing()) return messages.onGatewayReasoning(event);
          },
          onReasoningEnd(event) {
            if (!summarizing()) return messages.onReasoningEnd(event);
            // Tool replay is protocol data, independent of the text displayed in the chat.
            if (event.replay) return messages.onReasoningEnd({ ...event, text: '' });
          },
          onRequest({ context, ...sample }) {
            if (context && sample.assistantId) requestContexts.set(sample.assistantId, context);
            requestSamples.set(sample.requestId, sample);
            runtime.requestSamples.set(sample.requestId, sample);
            publishWorker(task);
          },
          onUsage(usage) {
            const row = { ...usage, requests: 1, recordedAt: new Date().toISOString() };
            usageRequests.push(row);
            attemptUsage = mergeWorkerUsage(attemptUsage, row);
          },
        });
      }
      started = true;
      const rememberedSkills = (draft = getState()) => Object.hasOwn(draft.projectSkills ?? {}, task.conversationId)
        ? draft.projectSkills?.[task.conversationId] ?? [] : [];
      // Build once per turn, including a possible fresh-session retry. Visibility never grants a mount.
      if (useProjectSkills) catalog = await availableWorkerSkills(signal).catch(() => {
        signal.throwIfAborted();
        return null;
      });
      const personalIds = new Set(catalog?.filter(skill => skill.source === 'personal').map(skill => skill.id));
      const availableSkills = useProjectSkills ? rememberedSkills().filter(id => personalIds.has(id) && skillEnabled(id)) : [];
      const mountProjectSkill: ProjectSkills['mount'] = async (id, prepare) => {
        signal.throwIfAborted();
        if (!id || !skillEnabled(id) || (!isExternalSkillId(id) && !await skillFile(configDir, id))) {
          throw new WorkerError('该技能未启用或尚未安装。', 404);
        }
        const mounted = await prepare(id);
        requireUnarchived(task.conversationId);
        signal.throwIfAborted();
        if (!skillEnabled(id)) throw new WorkerError('该技能已停用。', 409);
        if (isExternalSkillId(id) || rememberedSkills().includes(id)) return mounted;
        await transaction(async draft => {
          requireOpen();
          requireUnarchived(task.conversationId);
          signal.throwIfAborted();
          if (!skillEnabled(id, draft) || !await skillFile(configDir, id)) throw new WorkerError('该技能未启用或尚未安装。', 404);
          draft.projectSkills = { ...draft.projectSkills, [task.conversationId]: [...new Set([...rememberedSkills(draft), id])] };
        });
        return mounted;
      };
      if (projectChat && !manualCompact && !restrictedTurn && !initializeInstructions) {
        runtime.evidence = createDeliveryEvidence(task, original?.text);
      }
      const ledger = projectChat && !manualCompact && !initializeInstructions
        ? await openProjectLedger?.(task.conversationId, signal) : undefined;
      const writeLedger = !restrictedTurn && ledger?.write && ledger.write.bind(ledger);
      const invokeWorker = (sessionId: string | undefined, prompt: string, images: WorkerImage[]) => run({
        reviewPlan, independentReview, resolveExternalSkill,
        connectors: projectChat && !restrictedTurn && !analysisOnly && !projectPlanning && !manualCompact && !initializeInstructions
          ? openConnectors?.(registeredWorkspace(workspace)?.id, task.conversationId, signal, route.acceptsImages === true) : undefined,
        ...(ledger && { projectLedger: { read: ledger.read,
          write: writeLedger && (input => writeLedger(progressInputId ?? runtime.promptId, input)) } }),
        prompt: initializeInstructions ? '请初始化当前工作区的项目约定。' : prompt,
        promptId: task.recovery?.attemptId ?? runtime.promptId, messages: manualCompact ? undefined : runtime.input, manualCompact,
        projectWorker: projectChat,
        ...(projectChat && access === 'full-access' && !restrictedTurn && !manualCompact && !initializeInstructions
          && { localServices: localServices.scope(task.conversationId, task.id) }),
        ...(nativeSkills.length && { nativeSkills }),
        ...(defaultNativeSkills.length && { defaultNativeSkills }),
        ...(usesOfficeSkill && { resolveNativeSkill, officePython }),
        ...(canDiagnose && { async diagnoseWindows(path, toolSignal) {
          const { target, script } = await prepareWindowsDiagnosis(diagnosis, cwd, path);
          const policy = currentPolicy(task.id);
          const approved = await requestWorkerInteraction(task, runtime, interactionLifetime.signal, {
            toolUseId: 'windows-acl:' + browserFingerprint(target),
            signal: AbortSignal.any([toolSignal, AbortSignal.timeout(workspaceCommandApprovalMs)]),
          }, approvalCollection, { tool: windowsDiagnosisApproval, path: target, scope: cwd }, interactionPolicy);
          if (approved !== true) throw new WorkerError('本次 Windows 目录权限诊断未获批准。');
          await reserveWrite(toolSignal);
          if (policy !== currentPolicy(task.id)) throw new WorkerError('会话权限已变更，请重新发起诊断。');
          return runWindowsDiagnosis({ workspace: cwd, target, script, dataDirectory, signal: toolSignal });
        } }),
        ...(continuation && { continuation }),
        ...(initializeInstructions && { proposeProjectInstructions }),
        ...(!restrictedTurn && !initializeInstructions && canDispatch && { startParallelWork }),
        ...(projectChat && !restrictedTurn && controlBrowser && !initializeInstructions && !manualCompact && {
          sidebarBrowser: async (operation, input, toolSignal) => {
            const live = AbortSignal.any([signal, interactionLifetime.signal, ...(toolSignal ? [toolSignal] : [])]);
            const control = async (operation: string, input: Record<string, unknown>, lifetime = live, timeout = 120_000) => {
              const controller = new AbortController();
              const activeApprovals = runtime.activeApprovals ??= new Map();
              try {
                return await controlBrowser({
                  operation, input, access: runtime.access, runId: task.id, sessionId: task.conversationId, target: runtime.browserTarget,
                }, AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(timeout)]),
                async ({ action, origin, title, label, preview }, approvalSignal) => {
                  const policy = currentPolicy(task.id);
                  const approved = await requestWorkerInteraction(task, runtime, interactionLifetime.signal, {
                    toolUseId: `sidebar-browser:${randomUUID()}`, signal: approvalSignal, preview,
                  }, approvalCollection, { tool: sidebarBrowserApproval, path: origin,
                    browserAction: action, browserTitle: title, browserLabel: label }, interactionPolicy);
                  if (approved !== true || policy !== currentPolicy(task.id)) return false;
                  activeApprovals.set(controller, { policy, getPolicy: interactionPolicy });
                  return true;
                });
              } finally {
                activeApprovals.delete(controller);
              }
            };
            const result = operation === 'handoff' ? undefined : await control(operation, input);
            if (result && result.status !== 'needs_user') return result;

            const { id, tab, origin } = await control('handoff', result
              ? { tab: result.tab, origin: result.origin } : input, live, 20_000);
            const completed = result?.completed;
            try {
              const waiting = AbortSignal.timeout(sidebarBrowserHandoffMs);
              const answer = await requestUserQuestions(task, runtime, interactionLifetime.signal, {
                toolUseId: `browser-handoff:${id}`, signal: AbortSignal.any([live, waiting]),
                questions: [{
                  header: '浏览器登录或验证',
                  question: `请在右侧浏览器标签中完成 ${origin} 的登录或验证，然后选择继续。请直接在网页输入凭据。`,
                  options: [
                    { label: '继续', description: '重新查看原标签页并继续本轮任务' },
                    { label: '取消', description: '结束本次等待' },
                  ],
                }],
              });
              live.throwIfAborted();
              if (answer?.[0]?.selected[0] !== '继续') {
                return { tab, status: waiting.aborted ? 'timed_out' : 'cancelled', completed };
              }
              const resumed = await control('resume', { tab, id, query: input.query });
              return resumed.status === 'needs_user'
                ? { ...resumed, status: 'authentication_pending', completed }
                : { ...resumed, status: 'resumed', completed };
            } finally {
              await control('cancel_handoff', { tab, id }, AbortSignal.timeout(2000)).catch(() => {});
            }
          },
        }),
        verbatimPrompt: !manualCompact && (task.origin === 'direct' || task.attemptKind === 'chat'),
        collectHandoff: collectHandoff && !reviewPlan && !initializeInstructions, projectPlanning, projectReview: collectHandoff && task.projectReview === true,
        systemPrompt: [projectChat ? task.config.prompt : worker.builtin ? worker.prompt : worker.temporaryScope ? temporaryWorkerPrompt : task.config.prompt,
          projectChat && knowledge && projectKnowledgeGuidance, profilePrompt(), taskSettings,
          independentReview && '本轮为独立审查，按 independent-review 的要求只读复核。'].filter(Boolean).join('\n\n'),
        ...(projectChat && !manualCompact && !initializeInstructions && lookupMemory && {
          lookupMemory: input => lookupMemory(task.conversationId, workspace, input, signal),
        }),
        ...(!manualCompact && !initializeInstructions && knowledge && {
          projectKnowledge: projectChat,
          async lookupKnowledge({ scope, libraryId, ...input }) {
            const libraryIds = await readKnowledgeScope(scope);
            signal.throwIfAborted();
            if (libraryId && libraryIds && !libraryIds.includes(libraryId)) {
              throw new WorkerError('该知识库尚未授权给当前项目。', 403);
            }
            return knowledge.search(input, { libraryIds: libraryId ? [libraryId] : libraryIds, signal });
          },
          ...((projectChat || knowledgeAdmin) && {
            async readKnowledge({ scope, ...input }) {
              const libraryIds = await readKnowledgeScope(scope);
              signal.throwIfAborted();
              return readPersonalKnowledge(knowledge, input, libraryIds);
            },
          }),
          ...(projectChat && !restrictedTurn && { manageKnowledge: input => manageProjectKnowledge(knowledge, input) }),
          ...(knowledgeAdmin && !restrictedTurn && {
            manageKnowledge: input => {
              signal.throwIfAborted();
              return managePersonalKnowledge(knowledge, input);
            },
          }),
        }),
        ...(!manualCompact && !initializeInstructions && (projectChat || (!restrictedTurn && skillActions.length > 0)) && {
          skillManager: async input => {
            const targets = input.ids ?? (input.id ? [input.id] : []);
            try {
              // A resumed client can still send an action from the previous tool contract.
              if (!skillToolActions(restrictedTurn, projectChat).some(action => action === input.action)) {
                if (independentReview) throw new WorkerError('独立审查期间只读，不能修改技能。', 403);
                if (reviewPlan) throw new WorkerError('计划模式只允许查找和加载技能。', 403);
                throw new WorkerError('技能操作无效或已停用，请使用当前工具提供的操作。');
              }
              if (projectChat && input.action === 'list' && input.scope === 'market') {
                if (input.ids || input.source !== undefined || input.resources || input.id !== undefined) {
                  throw new WorkerError('查市场请使用 query 和分页参数。');
                }
                return listSkills(input);
              }
              if (input.scope === 'market' && input.action !== 'install') throw new WorkerError('市场只支持查询和安装。');
              if (input.action === 'install' && input.ids && !projectChat) {
                throw new WorkerError('委托只支持单项安装。请在项目会话或临时聊天中批量安装。');
              }
              if (projectChat && input.action === 'list' && (restrictedTurn || !skillActions.includes('list'))) {
                if (input.query?.trim() && !skillActions.includes('list')) {
                  throw new WorkerError('仅在用户要求查询技能清单时才可按关键词筛选个人库。');
                }
                return { ...await listSkills(input, { enabledOnly: restrictedTurn }), scope: 'library' };
              }
              if (projectChat && input.action === 'read') {
                if (!input.id || (!skillEnabled(input.id) && (restrictedTurn || !skillActions.includes('read')))) {
                  throw new WorkerError('该技能未启用。', 404);
                }
                return skillDetails(input.id);
              }
              if (restrictedTurn) throw new WorkerError('计划模式只允许查找和加载技能。', 403);
              skillSignal.throwIfAborted();
              if (input.action === 'install' && selectedMarketIds?.length === 0) {
                throw new WorkerError('本轮未确认安装目标，请重新选择。', 403);
              }
              if (selectedMarketIds && input.action === 'install' && input.scope !== 'market') {
                throw new WorkerError('本轮仅确认了市场技能，不可换用其他来源。', 403);
              }
              const request = input.action === 'install' && input.scope === 'market' && selectedMarketIds
                ? '从市场安装 ' + selectedMarketIds.join('、') : skillRequest;
              if (input.source && (input.action === 'create' || input.action === 'install')) {
                const root = await usableWorkspace(task.workspace);
                const current = projectChat && worktrees ? await worktrees.executionDirectory(task.conversationId, root) : root;
                if (current !== cwd) throw new WorkerError('执行目录已变更，请重新确认来源。', 409);
              }
              const result = await manageSkills(input, { request, workspace, executionDirectory: cwd, signal: skillSignal, skillTarget: task.skillTarget });
              if (input.action === 'install') installs.push(result);
              if (projectChat) skillReceipts.record(input.action, targets, result);
              return result;
            } catch (error) {
              if (projectChat) skillReceipts.record(input.action, targets);
              if (input.action === 'install' && error && typeof error === 'object' && 'message' in error) {
                skillInstallError = error.message;
              }
              throw error;
            }
          },
        }),
        ...(useProjectSkills && {
          onHelpLookup: skillReceipts.onHelpLookup,
          projectSkills: { catalog, enabled: skillEnabled, requested: requestedSkills, async mount(id, prepare) {
            try {
              const skill = await mountProjectSkill(id, prepare);
              skillReceipts.mounted(id, true);
              return skill;
            } catch (error) {
              skillReceipts.mounted(id, false);
              throw error;
            }
          } },
        }),
        skills: initializeInstructions ? [] : projectChat ? availableSkills
          : restrictedTurn ? [] : (worker.builtin ? worker.skills : task.config.skills).filter(name => skillEnabled(name)),
        access: initializeInstructions ? 'read-only' : access, cwd, configDir, apiKey: gateway?.apiKey ?? route.apiKey,
        baseUrl: gateway?.baseUrl,
        setSkillFilter: gateway?.setSkillFilter,
        gatewayMode: translated, model: route.model, sessionId, signal, contextWindow: route.contextWindow, requestContexts,
        subscribeModelActivity: execution.subscribeModelActivity,
        reasoning: reasoning.claude,
        previousContextWindow,
        ...(!manualCompact && { requestUserQuestions: async request => {
          const marketQuestion = projectChat && !restrictedTurn && !request.agentId && skillRequest && hasInstallCommand(skillRequest)
            ? request.questions.findIndex(question => question.question === '要安装哪些市场技能？') : -1;
          // A pending, cancelled or qualified choice cannot fall back to the original request.
          if (marketQuestion >= 0) selectedMarketIds = [];
          const answers = await requestUserQuestions(task, runtime, interactionLifetime.signal, request);
          if (marketQuestion >= 0 && skillRequest) {
            const named = marketInstallTargets(skillRequest);
            const answer = answers?.[marketQuestion];
            const question = request.questions[marketQuestion];
            if (answer?.selected.length && !answer.custom && answer.selected.every(id =>
              marketNames.get(id) === id && (!named.size || named.has(id)) && question.options.some(option => option.label === id))) {
              selectedMarketIds = answer.selected;
            }
          }
          return answers;
        } }),
        ...(!restrictedTurn && !manualCompact && !initializeInstructions && typeof checkBrowser === 'function' && {
          checkBrowser: (input, toolSignal) => requestBrowserCheck(task, runtime, interactionLifetime.signal, input, toolSignal),
        }),
        ...(canVerify && {
          checkSite: (input, toolSignal) => requestPlaywrightCheck(task, runtime, interactionLifetime.signal, input, toolSignal),
          screenshotAttachments: attachments,
          ...(canTestWindow && { checkTestWindow: runWindow }),
          ...(controlled && { operateWindow: runWindow, isWindowRevoked: () => windowCheck?.revoked === true }),
          ...(captureTestWindow && { async captureTestWindow(input, toolSignal) {
            if (controlled && !windowCheck) throw new WorkerError('请先用 inspect 确认目标窗口。');
            return requestWindowScreenshot(task, runtime, interactionLifetime.signal, input, toolSignal, windowCheck);
          } }),
        }),
        ...(access === 'read-only' && !restrictedTurn && !initializeInstructions && !analysisOnly && !task.projectExecutionId && !task.projectPlanning && !manualCompact && {
          requestFileApproval: request => requestFileApproval(task, runtime, interactionLifetime.signal, request),
        }),
        ...(workspaceTools && !restrictedTurn && access === 'workspace-write' && !manualCompact && !initializeInstructions
          && (!projectChat || runtime.fromProjectComposer) && commandApprovalPolicy(getState(), currentTask) && {
          requestCommandAccess: (input, execute) => requestCommandApproval(task, runtime, interactionLifetime.signal, input, execute),
        }),
        replyGuidance: runtime.replyGuidance, images, files, beginFileChanges: restrictedTurn ? undefined : beginFileChanges,
        historySource, workspaceTools: restrictedTurn ? undefined : workspaceTools, reserveWrite: restrictedTurn ? undefined : reserveWrite,
        ...(projectChat && { onToolStart() {
          runtime.toolStarted = true;
          if (!runtime.replyGuidance) return;
          runtime.voiceToolStarted = true;
          notifyVoiceSpeech({ type: 'reset' });
        } }),
        officeKit: initializeInstructions || restrictedTurn ? undefined : officeKit, presentFiles: restrictedTurn ? undefined : presentFiles,
        acceptsImages: route.acceptsImages === true,
        async onInputSubmitted(id) {
          const input = getTask(getState(), task.id).chatInputs?.find(input => input.id === id);
          if (input?.followUpRequestId) await transaction(draft => {
            signal.throwIfAborted();
            const record = getTask(draft, task.id).chatInputs?.find(row => row.id === id);
            if (!record) throw new TypeError('找不到该输入。');
            record.sentAt ??= new Date().toISOString();
          });
        },
        async onEvent(event) {
          if (runtime.retired) return;
          if (event.type === 'chat-turn' && windowCheck) {
            await windowCheck.close();
            windowCheck = undefined;
          }
          if (task.recovery) {
            const { attemptId } = task.recovery;
            const originalId = (id: string) => id === attemptId ? runtime.promptId : id;
            if (event.type === 'chat-input') {
              const sameTurnAs = 'sameTurnAs' in event ? event.sameTurnAs : undefined;
              event = { ...event, id: event.id && originalId(event.id), sameTurnAs: sameTurnAs && originalId(sameTurnAs) };
            }
            if ('inputIds' in event && event.inputIds) event = { ...event, inputIds: event.inputIds.map(originalId) };
          }
          if (signal.aborted && getTask(getState(), task.id).transferredToTaskId) return;
          if (event.type === 'watchdog-rejection') {
            if (signal.aborted) return;
            const previous = runtime.health?.alert;
            runtime.health?.beginTool(event.id);
            runtime.health?.finishTool(event.id, event);
            if (previous !== runtime.health?.alert) publishWorker(task);
            return;
          }
          if (event.type === 'watchdog-activity') {
            const previous = runtime.health?.alert;
            runtime.health?.activity(event.toolId);
            if (previous && !runtime.health?.alert) publishWorker(task);
            return;
          }
          if (!signal.aborted) runtime.evidence?.observe(event);
          if (event.type === 'activity') {
            if (event.state === 'running') runtime.health?.beginTool(event.id, 'agentId' in event ? event.agentId : undefined);
            else runtime.health?.finishTool(event.id, event);
          } else if (event.type !== 'execution') runtime.health?.activity();
          if (event.type === 'chat-input') runtime.health?.resetFailures('input');
          if (event.type === 'background' && projectChat) {
            await saveBackground(task.id, event);
            return;
          }
          if (event.type === 'chat-text' || event.type === 'chat-reasoning' || event.type === 'chat-interrupted') {
            if (event.type !== 'chat-reasoning' || !summarizing()) messages.onMessage(event);
            return;
          }
          if (event.type === 'chat-input' || event.type === 'chat-turn') {
            const ids = event.type === 'chat-input' ? [event.id] : event.inputIds;
            if (event.type === 'chat-turn' && event.status === 'failed') runtime.input.close();
            if (!ids?.length) return;
            if (event.type === 'chat-input') progressInputId = event.id;
            let turnMetrics: WorkerTurnMetric | undefined;
            if (event.type === 'chat-turn') {
              runtime.health?.resetFailures(event.status);
              skillNotice = skillReceipts.finish(event.output ?? '', ids.includes(runtime.promptId) ? runtime.prompt : undefined);
              if (skillNotice && event.status === 'completed') event = { ...event, output: skillNotice };
              turnMetrics = workerTurnMetrics({ ...event, ...(projectChat && !manualCompact && { memoryTurn: new Date().toISOString() }) },
                requestSamples, runtime.sessionId, translated);
              if (turnMetrics && skillNotice && event.status === 'completed') turnMetrics.skillNotice = skillNotice;
              if (!ids.includes(runtime.promptId) && runtime.primaryOutcome) runtime.separateTurn = true;
              if (ids.includes(runtime.promptId)) {
                publishProjectReply({ type: event.status === 'completed' ? 'finish' : 'cancel' });
                const handoff = collectHandoff && parseWorkerHandoff(event.handoff);
                runtime.primaryOutcome = event.status === 'completed'
                  ? { status: 'completed', progress: '任务已完成。', error: '', result: boundedText(event.output, 30_000),
                    ...(handoff && { handoff }) }
                  : { status: 'failed', progress: '任务执行失败。', error: '未能完成原任务。', result: '' };
              }
            }
            const chatEvent = event;
            await transaction(draft => {
              recordChatEvent(getTask(draft, task.id), runtime, chatEvent, ids, turnMetrics);
            }, () => {
              if (event.type === 'chat-turn') runtime.input.settle(event.inputIds);
            });
            if (event.type === 'chat-turn') {
              runtime.replyCount = (runtime.replyCount ?? 0) + 1;
              if (task.workerId !== projectWorkerId) publishWorkerReply(task, event.inputIds, { status: event.status, text: event.output,
                replyId: `${runtime.promptId}:${runtime.replyCount}` });
            }
            publishWorker(task);
            return;
          }
          if (event.type === 'subagent' || event.type === 'checklist') {
            if (signal.aborted || !runtime.sessionId) return;
            const at = new Date().toISOString();
            const changed = await transaction(draft => {
              const { sessionId } = runtime;
              if (!sessionId) return false;
              const record = getTask(draft, task.id);
              const reportedInputIds = [...new Set(event.inputIds)];
              const inputIds = reportedInputIds.filter(id => id === runtime.promptId
                || record.chatInputs?.some(input => input.id === id));
              if (!inputIds.length) inputIds.push(progressInputId ?? runtime.promptId);
              const dispatchInput = reportedInputIds.length ? reportedInputIds.length === 1 && reportedInputIds[0] === runtime.promptId
                : !runtime.hasAdditionalInput;
              const groupDispatch = collectHandoff && !runtime.primaryOutcome && dispatchInput
                && (!event.inferredInputIds || !runtime.hasAdditionalInput);
              const scope = { sessionId, promptId: runtime.promptId, inputIds, at, groupDispatch };
              if (event.type === 'subagent') return updateWorkerSubagent(record, event, scope);
              const groupChanged = groupDispatch && updateGroupChecklist(record, event, sessionId);
              const workerChanged = updateWorkerChecklist(record, workerRecords(draft, task.conversationId, task.workerId, cwd), event, scope);
              return groupChanged || workerChanged;
            });
            if (changed) publishWorker(task);
            return;
          }
          if (event.type === 'execution') {
            if (!manualCompact && !signal.aborted) {
              pendingCompactStart = event.stage === null ? runtime.compactingSince : undefined;
              if (event.stage === 'compacting') runtime.compactingSince ??= new Date().toISOString();
              else if (event.stage !== 'retrying-model') runtime.compactingSince = undefined;
            }
            execution.onExecution(event);
            return;
          }
          if (event.type === 'auto-compact') {
            if (manualCompact || signal.aborted || runtime.autoCompactions?.some(row => row.id === event.id)) return;
            const finishedAt = new Date().toISOString();
            const at = runtime.compactingSince ?? pendingCompactStart ?? finishedAt;
            (runtime.autoCompactions ??= []).push({ id: event.id, at, finishedAt });
            pendingCompactStart = runtime.compactingSince = undefined;
            await responsesReplay?.compact(signal);
            // Replace the full pre-compaction sample while the next model request runs.
            // Its eventual sample will supply a fresh token breakdown.
            const { sessionId } = runtime;
            const previous = latestSessionContext(workerRecords(getState(), task.conversationId, task.workerId, workspace), sessionId, task.model);
            const contextWindow = route.contextWindow ?? previous?.contextWindow;
            if (sessionId && event.usedTokens !== undefined && contextWindow && (!previous || previous.sampledAt < finishedAt)) {
              await updateTask(task.id, { contextUsage: { sessionId, sampledAt: finishedAt, usedTokens: event.usedTokens, contextWindow } });
            } else publishWorker(task);
            return;
          }
          if (event.type === 'usage') {
            if (!translated) attemptUsage = mergeWorkerUsage(attemptUsage, sdkTurnUsage(event.usage, event.complete));
            if (event.contextUsage !== undefined && runtime.sessionId && !signal.aborted) {
              await updateTask(task.id, { contextUsage: {
                ...(event.contextUsage ?? (previousContextWindow ? { contextWindow: previousContextWindow } : {})),
                sessionId: runtime.sessionId, sampledAt: new Date().toISOString(),
              } });
            }
            return;
          }
          if (event.type === 'activity' && !signal.aborted && typeof event.id === 'string' && event.id.length <= 256) {
            const assistantId = execution.toolAssistantId(event.id);
            const changed = await updateTask(task.id, {}, { event: { ...event, assistantId } });
            const row = changed.activity?.find(item => item.id === event.id);
            if (row) messages.onActivity(row);
            return;
          }
          const fields: TaskUpdate = {};
          if (event.type === 'started') {
            if (runtime.sessionId === event.sessionId) return;
            runtime.sessionId = event.sessionId;
            Object.assign(fields, sessionFields(getTask(getState(), task.id), event.sessionId));
            fields.phase = 'running';
            fields.progress = `${projectWorkerName} 已开始执行。`;
          } else if (event.type === 'progress') {
            fields.progress = event.tool ? `正在使用 ${boundedText(event.tool, 48)}。` : boundedText('text' in event ? event.text : undefined, 300);
          }
          if (fields.progress && !signal.aborted) {
            const updated = updateTask(task.id, fields);
            if (event.type === 'started' && runtime.saveInBackground) void updated.catch(stopQueue);
            else await updated;
          }
          if (event.type === 'started') await messages.persistReasoning(runtime.sessionId);
        },
      });
      const runWorker = async (sessionId: string | undefined, prompt: string) => {
        const needsHandoff = attempts && (!sessionId || attempts.at(-1)?.sessionId !== sessionId);
        if (needsHandoff) {
          const entries = await workerEntries(attempts, cwd, signal);
          prompt = recoveryPrompt(attempts, entries) + '\n\n' + prompt;
        }
        const images = await taskImages(original && !needsHandoff ? undefined : imageRefs, route, signal);
        if (task.recovery && sessionId) {
          const history = await readTranscript({ configDir, workspace: cwd, sessionId, signal, recoveryInputId: runtime.promptId });
          if (history.some(row => row.id === 'user:' + runtime.promptId)) {
            return invokeWorker(sessionId, '继续处理上一条用户请求。上次连接中断，尚未开始执行工具。', []);
          }
        }
        return invokeWorker(sessionId, prompt, images);
      };
      // A queued follow-up can read the delivery once the preceding task finishes.
      const evidence = task.attemptKind === undefined && (task.sourceEvidence
        ?? (task.continuationTaskId && completedSourceEvidence(getState().tasks.get(task.continuationTaskId))));
      const assignmentBrief = task.projectPlanning || task.projectExecutionId ? runtime.prompt : analysisOnly ? analysisScope : undefined;
      let prompt = task.attemptKind === undefined && task.sourceRequests?.length
        ? promptWithUserRequests(task.sourceRequests, assignmentBrief)
        : runtime.prompt;
      if (attempts && source) {
        prompt = source.resumeLanguage === 'en' || source.text === 'Continue'
          ? 'Resume the interrupted task. Verify progress and finish only the remaining work. Check uncertain writes, commits and sends before repeating them.'
          : '继续上次中断的任务。先核对当前进度和实际结果，只完成剩余工作。写入、提交、发送等操作若结果不明，请先验证，避免重复执行。';
      }
      if (runtime.reviewedPlan) {
        const { markdown, action } = runtime.reviewedPlan;
        prompt += action === 'approve'
          ? '\n\n用户已批准以下方案，请按此范围执行并核验。\n\n' + markdown
          : '\n\n按上述反馈修改此前方案，提交完整新版。\n\n' + markdown;
      }
      if (task.attemptKind === undefined && task.takeoverProgress) {
        prompt += '\n\n以下是已转交的原核查任务进度，仅供定位。请直接核对附件并完成本轮核查。\n'
          + JSON.stringify(task.takeoverProgress);
      }
      if (evidence) prompt = promptWithSourceEvidence(prompt, evidence);
      try {
        signal.throwIfAborted();
        output = await runWorker(resume, prompt);
        if (manualCompact) await responsesReplay?.compact(signal);
      } catch (error) {
        const recoverable = canRetryFreshSession(error) && !runtime.hasAdditionalInput && !runtime.entries.size;
        if (!resume || manualCompact || !recoverable || signal.aborted) throw error;

        const previous = records.filter(record => record.result && sameModel(record.model, task.model))
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
        runtime.input.close();
        runtime.input = createChatInput({ id: runtime.promptId }, [], controller.signal);
        progressInputId = undefined;
        runtime.primaryOutcome = undefined;
        pendingCompactStart = runtime.compactingSince = undefined;
        runtime.autoCompactions = undefined;
        messages.resetReplay();
        responsesReplay?.reset();
        requestSamples.clear();
        requestContexts.clear();
        runtime.requestSamples.clear();
        execution.continueInNewSession();
        await updateTask(task.id, { progress: '正在接续会话。' });
        output = await runWorker(undefined, attempts ? prompt : openingPrompt(prompt, previous));
      }
      signal.throwIfAborted();
    } catch (error) {
      runError = error;
    } finally {
      publishProjectReply({ type: runError || signal.aborted ? 'cancel' : 'finish' });
      interactionLifetime.abort();
      if (task.workerId === projectWorkerId && controlBrowser) {
        void controlBrowser({ operation: 'end', runId: task.id }, AbortSignal.timeout(1500)).catch(() => {});
      }
      runtime.input.close();
      if (windowCheck) await windowCheck.close().catch((error: unknown) => {
        runtime.cleanupFailed = true;
        runError ??= error;
      });
      if (gateway) await gateway.close().catch((error: unknown) => {
        runtime.cleanupFailed = true;
        runError ??= error;
      });
      signal.removeEventListener('abort', onStop);
    }
    const skillInstallReceipt = installs.length > 1 ? installs : installs[0];
    if (output) output.text = skillNotice ?? skillReceipts.finish(output.text, runtime.prompt) ?? output.text;
    await messages.persistReasoning(output?.sessionId ?? runtime.sessionId).catch((error: unknown) => { runError ??= error; });

    if (!translated && !attemptUsage && output?.usage) attemptUsage = sdkTurnUsage(output.usage, !runError);
    if (started && !attemptUsage && (runError || translated)) attemptUsage = { complete: false };
    const metrics: TaskMetrics = attemptUsage ? { usage: mergeWorkerUsage(task.usage, attemptUsage) } : {};
    if (usageRequests.length) metrics.usageRequests = [...(task.usageRequests ?? []), ...usageRequests];
    const verification = runtime.evidence?.summary();
    const terminal = verification ? { ...metrics, verification } : metrics;
    const finalSession = output?.sessionId && output.sessionId !== runtime.sessionId
      ? sessionFields(getTask(getState(), task.id), output.sessionId) : undefined;
    const delegatedOutcome = !projectPlanning && !verifySkillInstall
      && (runtime.separateTurn || (runError && runtime.primaryOutcome?.status === 'completed'))
      ? runtime.primaryOutcome : undefined;
    if (projectChat && (runError || signal.aborted)) await localServices.stop(task.conversationId, task.id);
    if (controller.signal.aborted) {
      const closed = isClosed();
      await updateTask(task.id, { ...terminal, status: closed ? 'interrupted' : 'cancelled',
        ...(skillInstallReceipt && { result: boundedText('WorkPai 技能库安装回执：' + JSON.stringify(skillInstallReceipt), 30_000) }),
        progress: closed ? '应用关闭时任务中断。' : '任务已取消。', error: '' }, { delegatedOutcome });
    } else if (runError && !skillInstallReceipt) {
      const modelError = execution.failure(runError);
      const candidate = execution.retryCandidate();
      if (candidate && !task.recovery && !runtime.cleanupFailed && !runtime.toolStarted
          && !runtime.hasAdditionalInput && !runtime.entries.size && !runtime.releaseWrite
          && !runtime.browserTarget && !runtime.saveInBackground && runtime.primaryOutcome?.status !== 'completed'
          && retryableInput(getTask(getState(), task.id))) {
        const workspace = registeredWorkspace(task.workspace);
        if (workspace && workspace.id === runtime.workspaceId && resolveProjectModel) {
          const recovery = { ...candidate, attempt: 1 as const, attemptId: randomUUID(), resumeFrom: task.id,
            workspaceId: workspace.id, directory: runtime.cwd, access: runtime.access,
            retryAt: new Date(Date.now() + (candidate.reason === 'HTTP_429' ? 10_000 : 2000)).toISOString() };
          return updateTask(task.id, { ...metrics, recovery, progress: '模型暂时不可用，正在等待重试。' });
        }
      }
      const message = runError instanceof ClaudeContextWindowError && catalog?.length
        ? runError.message + '可切换到支持更大上下文的模型，或在「技能 → 已安装」中停用暂时不用的技能后重试。'
        : executionMessage(runError);
      await updateTask(task.id, { ...terminal,
        status: 'failed', progress: '任务执行失败。',
        error: modelError?.error ?? message, errorCode: modelError?.errorCode,
      }, { delegatedOutcome });
    } else if (!output && !skillInstallReceipt) {
      throw new TypeError('Worker 未返回运行结果。');
    } else if (verifySkillInstall && !skillInstallReceipt) {
      await updateTask(task.id, { ...metrics, status: 'failed', progress: '技能安装未完成。',
        error: skillInstallError ? `技能安装失败。${boundedText(skillInstallError, 400)}` : '未取得技能安装回执，请查看专家原始回复。',
        result: boundedText(output?.text, 30_000), ...finalSession });
    } else if (projectPlanning && !runtime.primaryOutcome?.handoff?.projectPlan) {
      await updateTask(task.id, { ...metrics, status: 'failed', progress: '开工方案未提交。',
        error: '专家未提交可用于确认开工的方案和验收条件。', result: boundedText(output?.text, 30_000),
        ...finalSession });
    } else {
      const result = skillInstallReceipt ? `WorkPai 技能库安装回执：${JSON.stringify(skillInstallReceipt)}${output?.text ? `\n\n${output.text}` : ''}` : output?.text;
      await updateTask(task.id, { ...terminal, status: 'completed', progress: '任务已完成。', error: '',
        result: boundedText(result, 30_000),
        ...(runtime.planModeId && output?.proposedPlan && { planProposal: output.proposedPlan }),
        ...((projectPlanning || !runtime.separateTurn) && runtime.primaryOutcome?.handoff && { handoff: runtime.primaryOutcome.handoff }),
        ...finalSession,
      }, { delegatedOutcome });
    }
  };
}
