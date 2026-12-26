import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { permitsWorkerAccess } from './access.js';
import { writeTools } from './claude-permissions.js';
import { WorkerError } from './errors.js';
import type {
  ActiveApproval, AnswerInput, Answers, ApprovalPayload, BrowserCheckOutcome, CaptureInput, Collection, DecisionScope, Entries, FileRequest, FileTool,
  InteractionPolicy, InteractionReadFrame, InteractionRequest, InteractionRuntime, InteractionState, InteractionTask,
  InteractionWindowCheck, QuestionPayload, QuestionRequest, Receipts, WorkerInteractionDependencies,
} from './service-interactions-types.js';
import { pendingStatuses, projectWorkerId } from './worker-session.js';
import { workspaceCommandApproval, workspaceCommandApprovalMs, type RequestCommandAccess } from './workspace-mcp.js';

export type {
  ApprovalPayload, InteractionPolicy, InteractionReadFrame, InteractionRequest, InteractionRuntime,
  InteractionState, InteractionTask, InteractionWindowCheck, QuestionPayload, WorkerInteractionDependencies,
} from './service-interactions-types.js';

const approvalCollection = 'fileApprovals';
const questionCollection = 'userQuestions';
const fileApprovalTools = new Set(writeTools);
function isFileTool(tool: string): tool is FileTool {
  return fileApprovalTools.has(tool);
}

type PendingInteraction = {
  signal: AbortSignal;
  taskId: string;
  getPolicy: InteractionPolicy;
  policy: string;
  preview?: InteractionRequest['preview'];
} & (
  | { collection: 'fileApprovals'; response: PromiseWithResolvers<boolean | undefined> }
  | { collection: 'userQuestions'; response: PromiseWithResolvers<Answers | undefined> }
);

function isPendingFor<K extends Collection>(live: PendingInteraction | undefined, collection: K):
  live is Extract<PendingInteraction, { collection: K }> {
  return live?.collection === collection;
}

function entries<K extends Collection>(task: Receipts, collection: K): Entries[K][] {
  return task[collection] ?? [];
}

function interactionSignal(...signals: (AbortSignal | undefined)[]) {
  return AbortSignal.any(signals.filter((signal): signal is AbortSignal => Boolean(signal)));
}

export function createWorkerInteractions(deps: WorkerInteractionDependencies) {
  const {
    getState, isClosed, running, localServices, workspaceTools, diagnostics, attachments, registeredWorkspace, usableWorkspace,
    projectAccess, resolveWorker, sessionWorker, workerOverride, workerAccess, transaction, requireOpen, getTask, publishWorker,
    normalizeWorkerQuestions, normalizeWorkerAnswers, browserCheckAction, browserCheckApprovalMs, browserCheckRunMs,
    browserFingerprint, normalizeBrowserCheck, readBrowserResource, checkBrowser, playwrightInput, playwrightApproval,
    playwrightRunMs, runPlaywrightCheck, captureTestWindow, verifyWindowScreenshot, windowScreenshotApproval,
    windowCheckApproval, windowsDiagnosisApproval, sidebarBrowserApproval, windowOperationApproval, windowHandoff,
  } = deps;
  const pendingWorkerInteractions = new Map<string, PendingInteraction>();

  function currentPolicy(id: string, getPolicy: InteractionPolicy = interactionPolicy) {
    const state = getState();
    return getPolicy(state, getTask(state, id));
  }

  function fileApprovalPolicy(draft: InteractionState, task: InteractionTask) {
    return task.projectExecutionId || task.projectPlanning || (task.analysisOnly && task.attemptKind === undefined)
      ? undefined : interactionPolicy(draft, task);
  }

  function interactionPolicy(draft: InteractionState, task: InteractionTask) {
    const workspace = registeredWorkspace(task.workspace);
    if (task.status !== 'running' || !workspace) return;
    if (task.workerId === projectWorkerId) return JSON.stringify([workspace.id, projectAccess(draft, task.conversationId, workspace)]);
    if (!draft.members.some(member => member.conversationId === task.conversationId && member.workerId === task.workerId)) return;
    const worker = resolveWorker(draft, task.workerId);
    if (!worker) return;
    const origin = sessionWorker(worker, workerOverride(draft, task.conversationId, task.workerId));
    const current = workerOverride(draft, task.attemptConversationId ?? task.conversationId, task.workerId);
    return JSON.stringify([workspace.id, worker.access, origin.access, sessionWorker(worker, current).access]);
  }

  async function requestFileApproval(task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, request: FileRequest) {
    const { tool, path, overwrite } = request;
    if (runtime.access !== 'read-only' || !isFileTool(tool)
        || typeof path !== 'string' || !path || path.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(path)) return false;
    return await requestWorkerInteraction(task, runtime, lifetime, request, approvalCollection,
      { tool, path, ...(typeof overwrite === 'boolean' && { overwrite }) }, fileApprovalPolicy) === true;
  }

  async function requestBrowserCheck(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, input: unknown, toolSignal?: AbortSignal,
  ) {
    const check = normalizeBrowserCheck(input);
    if (!check) return { status: 'skipped', reason: '请选择工作区内的 HTML 文件及有效的视口宽度。' };
    const { path, widths, recheck } = check;
    const signal = interactionSignal(runtime.controller.signal, lifetime, toolSignal);
    const workspace = runtime.cwd ?? await realpath(task.workspace);
    const fingerprint = browserFingerprint(await readBrowserResource(workspace, path, signal));
    const approvalPolicy = currentPolicy(task.id);
    const key = `browser:${browserFingerprint(process.platform === 'win32' ? path.toLowerCase() : path)}`;
    const outcomes = runtime.browserCheckOutcomes ??= new Map<string, BrowserCheckOutcome>();
    const previous = outcomes.get(key);
    const followUp = previous && (previous.failed || previous.fingerprint !== fingerprint || recheck);
    const toolUseId = followUp ? `${key}:follow-up` : key;
    const approved = runtime.access === 'full-access'
      ? approvalPolicy && reserveInteraction(task, runtime, toolUseId, signal)
      : await requestWorkerInteraction(task, runtime, lifetime, {
        toolUseId, signal: AbortSignal.any([signal, AbortSignal.timeout(browserCheckApprovalMs)]),
      }, approvalCollection, { tool: browserCheckAction, path, widths }, interactionPolicy);
    if (approved !== true || signal.aborted || approvalPolicy !== currentPolicy(task.id)) {
      return { status: 'skipped', reason: '本次浏览器检查未获批准、已取消或已请求过。请报告验收缺项，避免重复申请。' };
    }

    const controller = new AbortController();
    const activeApprovals = runtime.activeApprovals ??= new Map<AbortController, ActiveApproval>();
    activeApprovals.set(controller, { policy: approvalPolicy, getPolicy: interactionPolicy });
    const runSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(browserCheckRunMs)]);
    try {
      if (!checkBrowser) throw new Error('浏览器检查服务不可用。');
      const { frames = [], ...result } = await checkBrowser({ workspace, input: check, fingerprint }, runSignal);
      const screenshots = attachments?.saveImage ? await Promise.all(frames.map(async ({ base64, width }) => {
        runSignal.throwIfAborted();
        const data = Buffer.from(base64, 'base64');
        const mediaType = 'image/jpeg';
        const attachment = await attachments.saveImage({ data, mediaType, name: `网页检查-${width}x900.jpg` });
        return { data, mediaType, attachment };
      })) : [];
      runSignal.throwIfAborted();
      if (!followUp) outcomes.set(key, { fingerprint, failed: result.status !== 'checked' });
      return { ...result, frames: screenshots };
    } catch (error) {
      if (!followUp && !signal.aborted && !controller.signal.aborted) outcomes.set(key, { fingerprint, failed: true });
      throw error;
    } finally {
      activeApprovals.delete(controller);
    }
  }

  async function requestPlaywrightCheck(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, input: unknown, toolSignal?: AbortSignal,
  ) {
    const check = playwrightInput(input);
    if (!check) return { status: 'skipped', reason: '请提供带端口的本机项目网址和有效的验收步骤。' };
    const signal = interactionSignal(runtime.controller.signal, lifetime, toolSignal);
    const approvalPolicy = currentPolicy(task.id);
    const key = `playwright:${browserFingerprint(JSON.stringify(check))}`;
    const outcomes = runtime.browserCheckOutcomes ??= new Map<string, BrowserCheckOutcome>();
    const followUp = outcomes.get(key)?.failed;
    const approved = approvalPolicy && !signal.aborted && (runtime.access === 'full-access' || await requestWorkerInteraction(task, runtime, lifetime, {
      toolUseId: followUp ? `${key}:follow-up` : key,
      signal: AbortSignal.any([signal, AbortSignal.timeout(browserCheckApprovalMs)]),
    }, approvalCollection, { tool: playwrightApproval, path: check.url,
      viewports: check.viewports, stepCount: check.steps.length, screenshot: check.screenshot }, interactionPolicy));
    if (approved !== true || signal.aborted || approvalPolicy !== currentPolicy(task.id)) {
      return { status: 'skipped', reason: '本次网页验收未获批准、已取消或已申请过。' };
    }

    const controller = new AbortController();
    const activeApprovals = runtime.activeApprovals ??= new Map<AbortController, ActiveApproval>();
    activeApprovals.set(controller, { policy: approvalPolicy, getPolicy: interactionPolicy });
    try {
      const runSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(playwrightRunMs)]);
      if (!attachments) throw new Error('截图存储不可用。');
      const result = await runPlaywrightCheck(check, runSignal, image => attachments.saveImage(image));
      if (!followUp && result.status === 'failed' && !runSignal.aborted) outcomes.set(key, { failed: true });
      return result;
    } catch (error) {
      if (!followUp && !signal.aborted && !controller.signal.aborted) outcomes.set(key, { failed: true });
      throw error;
    } finally {
      activeApprovals.delete(controller);
    }
  }

  async function requestWindowScreenshot(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, input: CaptureInput,
    toolSignal?: AbortSignal, windowCheck?: InteractionWindowCheck,
  ) {
    const policy = currentPolicy(task.id);
    if (!policy) return { status: 'skipped', reason: '当前项目会话的截图授权已失效。' };
    const controller = new AbortController();
    const signal = interactionSignal(runtime.controller.signal, lifetime, toolSignal, controller.signal,
      AbortSignal.timeout(browserCheckApprovalMs + 15_000));
    const activeApprovals = runtime.activeApprovals ??= new Map<AbortController, ActiveApproval>();
    activeApprovals.set(controller, { policy, getPolicy: interactionPolicy });
    try {
      const controlled = windowCheck?.controlled;
      if (!captureTestWindow || !attachments) throw new Error('测试窗口截图不可用。');
      const readFrame: InteractionReadFrame = (expectedHwnd, live, verifyBeforeCapture) => captureTestWindow({ ...input, expectedHwnd }, live,
        async ({ title, region }, approvalSignal) => {
          const approved = (!controlled && runtime.access === 'full-access') || await requestWorkerInteraction(task, runtime, lifetime, {
            toolUseId: 'window-screenshot:' + (controlled ? randomUUID() : browserFingerprint(JSON.stringify(input))),
            signal: AbortSignal.any([live, approvalSignal, AbortSignal.timeout(browserCheckApprovalMs)]),
          }, approvalCollection, { tool: windowScreenshotApproval, path: title, region, ...(controlled && { controlled }) }, interactionPolicy);
          if (approved !== true || live.aborted || policy !== currentPolicy(task.id)) return false;
          // Fail closed on the IPC approval channel. The driver reports the
          // original failure locally, including sensitive-window handoffs.
          try { await verifyBeforeCapture?.(); } catch { return false; }
          return !live.aborted && policy === currentPolicy(task.id);
        });
      const capture = controlled ? await windowCheck.capture(input.title, signal, readFrame)
        : await readFrame(windowCheck?.screenshotTarget(input.title), signal);
      const { png, ...result } = capture;
      if (!png) return result;
      signal.throwIfAborted();
      const data = Buffer.from(png, 'base64');
      await verifyWindowScreenshot(data, capture.width, capture.height, input.region);
      signal.throwIfAborted();
      windowCheck?.screenshotTarget(input.title);
      const mediaType = 'image/png';
      const attachment = await attachments.saveImage({ data, mediaType, name: `测试窗口-${capture.width}x${capture.height}.png` });
      signal.throwIfAborted();
      return { ...result, preview: `${capture.title} · ${capture.width} × ${capture.height} px`, frames: [{ data, mediaType, attachment }] };
    } finally {
      activeApprovals.delete(controller);
    }
  }

  function commandApprovalPolicy(draft: InteractionState, task: InteractionTask) {
    // The desktop project Worker is virtual and has no row in draft.workers.
    if (resolveWorker(draft, task.workerId)?.access !== 'full-access') return;
    return fileApprovalPolicy(draft, task);
  }

  async function requestCommandApproval(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, ...[input, execute]: Parameters<RequestCommandAccess>
  ) {
    const getPolicy = commandApprovalPolicy;
    const signal = AbortSignal.any([runtime.controller.signal, lifetime, input.signal]);
    const { command, cwd, timeoutMs, justification } = input;
    const approvalPolicy = currentPolicy(task.id, getPolicy);
    const request = {
      toolUseId: `command:${browserFingerprint(JSON.stringify([command, cwd, timeoutMs]))}`,
      signal: AbortSignal.any([signal, AbortSignal.timeout(workspaceCommandApprovalMs)]),
    };
    const allowed = runtime.access === 'workspace-write' && await requestWorkerInteraction(task, runtime, lifetime, request,
      approvalCollection, { tool: workspaceCommandApproval, path: cwd, command, justification }, getPolicy);
    if (allowed !== true || signal.aborted || approvalPolicy !== currentPolicy(task.id, getPolicy)) {
      throw new Error('此命令未获单次授权、已取消或已申请过。');
    }
    const controller = new AbortController();
    const activeApprovals = runtime.activeApprovals ??= new Map<AbortController, ActiveApproval>();
    activeApprovals.set(controller, { policy: approvalPolicy, getPolicy });
    try {
      return await execute(AbortSignal.any([signal, controller.signal]));
    } finally {
      activeApprovals.delete(controller);
    }
  }

  async function requestUserQuestions(task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, request: QuestionRequest) {
    const questions = normalizeWorkerQuestions(request.questions);
    if (!questions) return undefined;
    return requestWorkerInteraction(task, runtime, lifetime, request, questionCollection, { questions }, interactionPolicy);
  }

  function reserveInteraction(task: InteractionTask, runtime: InteractionRuntime, toolUseId: string, signal: AbortSignal) {
    if (signal.aborted || isClosed() || running.get(task.id) !== runtime) return false;
    const requestedTools = runtime.requestedInteractionTools ??= new Set<string>();
    if (requestedTools.has(toolUseId)) return false;
    requestedTools.add(toolUseId);
    return true;
  }

  function requestWorkerInteraction(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, request: InteractionRequest,
    collection: 'fileApprovals', payload: ApprovalPayload, getPolicy: InteractionPolicy,
  ): Promise<boolean | undefined>;
  function requestWorkerInteraction(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, request: InteractionRequest,
    collection: 'userQuestions', payload: QuestionPayload, getPolicy: InteractionPolicy,
  ): Promise<Answers | undefined>;
  async function requestWorkerInteraction(
    task: InteractionTask, runtime: InteractionRuntime, lifetime: AbortSignal, request: InteractionRequest,
    ...[collection, payload, getPolicy]: ['fileApprovals', ApprovalPayload, InteractionPolicy] | ['userQuestions', QuestionPayload, InteractionPolicy]
  ) {
    const { toolUseId } = request;
    if (typeof toolUseId !== 'string' || !/^[-\w.:]{1,256}$/u.test(toolUseId)) return undefined;
    const signal = interactionSignal(runtime.controller.signal, lifetime, request.signal);
    const id = randomUUID();
    const live = await transaction<PendingInteraction | undefined>(draft => {
      const record = getTask(draft, task.id);
      const policy = getPolicy(draft, record);
      if (!policy || !reserveInteraction(record, runtime, toolUseId, signal)) return;
      const owner = { id, taskId: task.id, attemptInputId: runtime.promptId, workerId: task.workerId, workerName: task.workerName, toolUseId };
      const pending = { createdAt: new Date().toISOString(), status: 'pending' as const,
        ...((task.workerId === projectWorkerId || task.origin !== 'direct') && task.attemptKind !== 'chat' && !runtime.primaryOutcome && !runtime.hasAdditionalInput
          && { group: true }) };
      const context = { signal, taskId: task.id, getPolicy, policy, preview: request.preview };
      if (collection === approvalCollection) {
        (record.fileApprovals ??= []).push({ ...owner, ...payload, ...pending });
        return { ...context, collection, response: Promise.withResolvers<boolean | undefined>() };
      }
      (record.userQuestions ??= []).push({ ...owner, ...payload, ...pending });
      return { ...context, collection, response: Promise.withResolvers<Answers | undefined>() };
    }, pending => {
      if (pending) pendingWorkerInteractions.set(id, pending);
    });
    if (!live) return undefined;

    runtime.health?.resetFailures('interaction');
    publishWorker(task);
    try {
      if (signal.aborted) return undefined;
      using listener = addAbortListener(signal, () => live.response.resolve(undefined));
      const answer = await live.response.promise;
      return !signal.aborted && currentPolicy(task.id, getPolicy) === live.policy ? answer : undefined;
    } finally {
      pendingWorkerInteractions.delete(id);
      if (entries(getTask(getState(), task.id), collection).find(entry => entry.id === id)?.status === 'pending') {
        await transaction(draft => {
          const entry = entries(getTask(draft, task.id), collection).find(item => item.id === id);
          if (entry?.status === 'pending') Object.assign(entry, { status: 'cancelled', decidedAt: new Date().toISOString() });
        });
      }
      publishWorker(task);
    }
  }

  function liveFileApprovals(task: InteractionTask, groupOnly = false) {
    return liveInteractions(task, approvalCollection, groupOnly).map(entry => {
      const { id, taskId, workerId, workerName, tool, path, createdAt } = entry;
      return {
        id, taskId, workerId, workerName, tool, path, createdAt,
        ...('overwrite' in entry && typeof entry.overwrite === 'boolean' && { overwrite: entry.overwrite }),
        ...('widths' in entry && Array.isArray(entry.widths) && { widths: entry.widths }),
        ...(tool === playwrightApproval && { viewports: entry.viewports, stepCount: entry.stepCount, screenshot: entry.screenshot }),
        ...(tool === windowScreenshotApproval && entry.region && { region: entry.region }),
        ...(tool === windowScreenshotApproval && entry.controlled && { controlled: entry.controlled }),
        ...(tool === windowOperationApproval && { scope: entry.scope, windowAppId: entry.windowAppId, windowAction: entry.windowAction,
          access: entry.access, preview: pendingWorkerInteractions.get(id)?.preview }),
        ...(tool === windowHandoff && { uncertain: entry.uncertain }),
        ...(tool === workspaceCommandApproval && { command: entry.command, justification: entry.justification }),
        ...((tool === windowsDiagnosisApproval || tool === windowCheckApproval) && { scope: entry.scope }),
        ...(tool === sidebarBrowserApproval && { browserAction: entry.browserAction, browserTitle: entry.browserTitle,
          browserLabel: entry.browserLabel, preview: pendingWorkerInteractions.get(id)?.preview }),
      };
    });
  }

  function liveQuestions(task: InteractionTask, groupOnly = false) {
    return liveInteractions(task, questionCollection, groupOnly).map(({ id, taskId, workerId, workerName, questions, createdAt, projectInstructionsPatch }) => ({
      id, taskId, workerId, workerName, questions: structuredClone(questions), createdAt,
      ...(projectInstructionsPatch && { projectInstructionsPatch }),
    }));
  }

  function liveInteractions<K extends Collection>(task: InteractionTask, collection: K, groupOnly = false) {
    return entries(task, collection).filter(entry => entry.status === 'pending' && (!groupOnly || entry.group)
      && pendingWorkerInteractions.get(entry.id)?.signal.aborted === false);
  }

  function getPendingInteraction<K extends Collection>(
    draft: InteractionState, collection: K, id: string, conversationId: string, workspace: string, message: string,
  ) {
    const task = draft.tasks.select({ conversationId, workspace }).find(item => relative(item.workspace, workspace) === ''
      && entries(item, collection).some(entry => entry.id === id));
    if (!task) throw new WorkerError(`当前会话没有这项${message}。`, 404);
    const entry = entries(task, collection).find(item => item.id === id);
    const live = pendingWorkerInteractions.get(id);
    if (entry?.status !== 'pending' || !isPendingFor(live, collection) || live.signal.aborted || live.getPolicy(draft, task) !== live.policy) {
      throw new WorkerError(`这项${message}已经处理或失效。`, 409);
    }
    return { task, entry, live };
  }

  function stopRevokedAccess() {
    const state = getState();
    for (const owner of state.activeServiceRuns ?? []) {
      const task = state.tasks.get(owner);
      if (!task || projectAccess(state, task.conversationId, registeredWorkspace(task.workspace)) === 'full-access') continue;
      void localServices.stop(task.conversationId, owner).catch((error: Error) => {
        void diagnostics?.write('warn', 'app.worker.service-stop', { category: 'feature', outcome: error.name });
      });
    }
    for (const live of pendingWorkerInteractions.values()) {
      if (live.getPolicy(state, getTask(state, live.taskId)) !== live.policy) live.response.resolve(undefined);
    }
    for (const [id, runtime] of running) {
      const task = getTask(state, id);
      for (const [controller, { policy, getPolicy }] of runtime.activeApprovals ?? []) {
        if (getPolicy(state, task) !== policy) controller.abort();
      }
      if (runtime.approvedFilePolicy && fileApprovalPolicy(state, task) !== runtime.approvedFilePolicy) {
        runtime.controller.abort();
        continue;
      }
      const projectAssignment = task.projectExecutionId && task.attemptKind !== 'chat';
      const requiresActiveGrant = runtime.access === 'full-access'
        || ((workspaceTools || task.workerId === projectWorkerId) && runtime.access === 'workspace-write');
      const required = projectAssignment ? task.delegatedAccess : requiresActiveGrant ? runtime.access : undefined;
      if (!required) continue;
      const worker = resolveWorker(state, task.workerId);
      const access = worker && workerAccess(state, task, worker, task.attemptConversationId, task.attemptKind === 'legacy');
      if (!permitsWorkerAccess(access, required)) runtime.controller.abort();
    }
  }

  function pendingInteractionCounts(conversationId: string, cwd: string) {
    if (!registeredWorkspace(cwd)) return { approvals: 0, questions: 0 };
    const tasks = getState().tasks.select({ conversationId, workspace: cwd, statuses: [...pendingStatuses] }).filter(task => running.has(task.id)
      && relative(task.workspace, cwd) === '');
    return {
      approvals: tasks.reduce((count, task) => count + liveFileApprovals(task, true).length, 0),
      questions: tasks.reduce((count, task) => count + liveQuestions(task, true).length, 0),
    };
  }

  async function decideFileApproval({ id, conversationId, cwd, decision, signal }: DecisionScope & { decision?: unknown }):
    Promise<{ decision: 'allow' | 'deny' }> {
    if (decision !== 'allow' && decision !== 'deny') throw new WorkerError('请选择允许一次或拒绝。');
    const workspace = await usableWorkspace(cwd);
    await transaction(draft => {
      requireOpen();
      signal?.throwIfAborted();
      const { task, entry, live } = getPendingInteraction(draft, approvalCollection, id, conversationId, workspace, '权限申请');
      Object.assign(entry, { status: decision === 'allow' ? 'allowed' : 'denied', decidedAt: new Date().toISOString() });
      return { task, entry, live };
    }, ({ task, entry, live }) => {
      const runtime = running.get(task.id);
      if (fileApprovalTools.has(entry.tool) && decision === 'allow' && runtime && !live.signal.aborted) {
        runtime.approvedFilePolicy = live.policy;
      }
      live.response.resolve(decision === 'allow');
      publishWorker(task);
    });
    return { decision };
  }

  async function answerUserQuestions({ id, conversationId, cwd, answers, cancel, signal, expectedRunId }: AnswerInput):
    Promise<{ status: 'cancelled' | 'answered' }> {
    const workspace = await usableWorkspace(cwd);
    await transaction(draft => {
      requireOpen();
      signal?.throwIfAborted();
      const { task, entry, live } = getPendingInteraction(draft, questionCollection, id, conversationId, workspace, '会话提问');
      if (expectedRunId && (task.id !== expectedRunId || entry.projectInstructionsPatch)) throw new WorkerError('请在原会话确认该问题。', 409);
      const normalized = cancel ? undefined : normalizeWorkerAnswers(answers, entry.questions);
      if (!cancel && !normalized) throw new WorkerError('请核对每道题的选项和答案。');
      Object.assign(entry, { status: cancel ? 'cancelled' : 'answered', decidedAt: new Date().toISOString(),
        ...(normalized && { answers: normalized }) });
      return { task, live, normalized };
    }, ({ task, live, normalized }) => {
      live.response.resolve(normalized);
      publishWorker(task);
    });
    return { status: cancel ? 'cancelled' : 'answered' };
  }

  return {
    interactionPolicy, requestFileApproval, requestBrowserCheck, requestPlaywrightCheck, requestWindowScreenshot,
    commandApprovalPolicy, requestCommandApproval, requestUserQuestions, requestWorkerInteraction,
    liveFileApprovals, liveQuestions, liveInteractions, stopRevokedAccess,
    pendingInteractionCounts, decideFileApproval, answerUserQuestions,
  };
}

export type WorkerInteractions = ReturnType<typeof createWorkerInteractions>;
