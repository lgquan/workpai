import { randomUUID, type UUID } from 'node:crypto';
import { relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ModelSelection, QueueAction } from '@deepseek-ai/dsh-api-session-controller/types';
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import { limitWorkerAccess, permitsWorkerAccess, workerAccessModes, type ProjectPermissions, type WorkerAccess } from './access.js';
import type { ChatInput, ChatInputMessage } from './chat-input.js';
import type { ClaudeWorkerEvent } from './claude-worker.js';
import { WorkerError } from './errors.js';
import type { ExecutionState } from './execution-status.js';
import { displaySkillReferences } from './external-skills.js';
import type { createWorkerModels, WorkerModelBinding } from './models.js';
import type { ExternalSettings } from './service-external-skills.js';
import { chatInput, requiredText, taskTitle } from './service-values.js';
import type { WorkerHistoryRecord } from './worker-history.js';
import { cancellationFields, conflictsWithRun, eligibleForFollowUp } from './worker-scheduler.js';
import { latestNativeRecord, pendingStatuses, projectWorkerId, projectWorkerName, sameModel, workerSessionId,
  type WorkerTaskStatus } from './worker-session.js';
import type { TaskScope } from './worker-state.js';

type Scope = { conversationId: string; cwd: string };
type WorkerScope = Scope & { workerId: string };
type ResolveModel = (conversationId: string) => ModelSelection | undefined | Promise<ModelSelection | undefined>;
type Options = { resolveModel?: ResolveModel; signal?: AbortSignal };
type Message = {
  id: string;
  text?: string;
  imageAttachments?: readonly ImageAttachmentRef[];
  fileAttachments?: readonly FileAttachmentRef[];
  replyGuidance?: string;
  fromProjectComposer?: boolean;
};
type Delegation = {
  workspaceId: string;
  steerRunId?: string;
  access?: WorkerAccess;
  model?: ModelSelection;
  checkAdmission?: () => void;
};
type Plan = { id: string; workspace: string };
type PlanChange = Scope & { signal?: AbortSignal; reviewId?: string; action: 'enter' | 'exit' | 'cancel' | 'revise' };
type ReviewAction = 'approve' | 'feedback';
type Review = { id: string; markdown: string; action: ReviewAction };
type PlanRequest = PlanChange | (Scope & { signal?: AbortSignal; reviewId: string } & (
  { action: 'approve' } | { action: 'feedback'; feedback: string }
));
type Input = ChatInputMessage & NonNullable<WorkerHistoryRecord['chatInputs']>[number] & {
  resumeLanguage?: 'en' | 'zh';
  reviewedPlan?: Review;
};
type Submission = WorkerScope & Options & {
  input: Input; id?: string; liveVoice?: boolean; enterPlan?: boolean;
  planDecision?: { action: ReviewAction; reviewId: string };
  accessLimit?: WorkerAccess; mode?: 'queue' | 'steer'; delegation?: Delegation;
};
type SessionRequest = WorkerScope & Options & Omit<Message, 'replyGuidance'> & Pick<Submission, 'accessLimit' | 'mode' | 'delegation'> & {
  resumeFrom?: string; resumeLanguage?: string;
};
type VoiceUpdate = { type: 'text'; id: string; text: string } | { type: 'reset' };
type VoiceRequest = WorkerScope & Options & Pick<Message, 'id' | 'text' | 'imageAttachments' | 'replyGuidance'> & {
  onAccepted?: (queued: boolean) => void; onSpeech?: (update: VoiceUpdate) => void;
};
type VoiceTask = Scope & { taskId: string; signal: AbortSignal };
type Reply = { status: 'failed'; message?: string; text?: string; replyId?: string }
  | ({ status: 'completed'; text: string; replyId: string; taskId?: string }
    & Pick<Extract<ClaudeWorkerEvent, { type: 'chat-turn' }>, 'fileChanges' | 'presentedFiles'>);
type PendingReply = PromiseWithResolvers<Reply> & (
  { cwd: string; input: Input; onSpeech?: never } | { cwd?: never; input?: never; onSpeech?: VoiceRequest['onSpeech'] }
);

type Worker = { id: string; name: string; prompt: string; skills: readonly string[]; access: WorkerAccess; model?: ModelSelection | null };
type Overrides = { model?: ModelSelection | null; access?: WorkerAccess; reasoningEffort?: string; reasoningModel?: WorkerModelBinding };
type EffectiveWorker = Worker & Overrides;
type Reasoning = { followModel: boolean; reasoningEffort: string };
type Workspace = { id: string; path: string };
interface Task extends WorkerHistoryRecord, Partial<Reasoning> {
  conversationId: string;
  workspace: string;
  workerId: string;
  workerName: string;
  phase?: string;
  model?: WorkerModelBinding;
  submissionId?: string;
  title?: string;
  initialAccess?: WorkerAccess;
  config: Pick<Worker, 'prompt' | 'skills' | 'access'>;
  chatInputs?: Input[];
  transferredToTaskId?: string;
  planDecision?: { action: 'revise' } | { action: ReviewAction; inputId: string };
}
type State = ExternalSettings & ProjectPermissions & {
  tasks: { get(id: string): Task | undefined; select(scope: TaskScope): Task[] };
  projectPlans?: Record<string, Plan>;
};
type Draft = State & { tasks: { put(task: Task): void; remove(id: string): void } };
type Session = {
  id: string; taskId?: string; workerId: string; title: string; origin: 'direct' | 'task'; status: WorkerTaskStatus;
  phase: string; updatedAt: string; sessionId?: string; execution?: ExecutionState; progress?: string;
  canSend: boolean; resumeTaskId?: string; error?: string;
};
type Admission = { records: Task[]; worker: Worker; duplicate?: true; queuedBehindWork?: boolean };
type Runtime = {
  skillAuthorization?: AbortController;
  workspace: string; conversationId: string; projectChat: boolean; controller: AbortController;
  input: Pick<ChatInput, 'open' | 'push'>; manualCompact?: boolean; prompt: string; planModeId?: string; access: WorkerAccess;
  primaryOutcome?: { status: 'completed' | 'failed' }; voiceToolStarted?: boolean; saveInBackground: boolean; hasAdditionalInput: boolean;
};

export interface WorkerAdmissionDependencies {
  getState(): State;
  isClosed(): boolean;
  workerOnly: boolean;
  transaction<T>(change: (draft: Draft) => T | Promise<T>, committed?: (value: T) => void,
    prepareBackgroundSave?: (draft: Draft, value: T) => (() => void) | undefined, checkAdmission?: () => void): Promise<T>;
  requireOpen(): void;
  requireUnarchived(conversationId: string): void;
  workerScope(state: State, conversationId: string, workerId: string, cwd: string): Promise<{
    worker: Worker; workspace: string; records: Task[];
  }>;
  workerRecords(state: State, conversationId: string, workerId: string, workspace: string): Task[];
  workerFocus(records: Task[]): Task | undefined;
  workerSession(records: Task[], worker: Worker, conversationId: string): Session;
  requireWorker(records: Task[], id: string): void;
  projectResumeId(state: State, task?: Task): string | undefined;
  planState(state: State, conversationId: string): Plan | undefined;
  getTask(state: State, id: string): Task;
  finishInputs(task: Task): void;
  finishWorkerReplies(task: Task): void;
  running: ReadonlyMap<string, Runtime>;
  workerReplies: Map<string, PendingReply>;
  publishWorker(task: Pick<Task, 'conversationId' | 'workerId'> | undefined,
    event?: { type: 'submitted'; runId: string; directory: string; desktop: boolean }): void;
  initializeProjectInstructions: string;
  slashSkillNames(text: string): readonly string[];
  browserTargets: { delete(id: string): void };
  bindBrowser(conversationId: string, input: Input, signal?: AbortSignal): Promise<void>;
  projectAccess(state: State, conversationId: string, workspace?: Workspace): WorkerAccess;
  registeredWorkspace(path: string): Workspace | undefined;
  usableWorkspace(cwd: string): Promise<string>;
  projectWorkerWorkspace(cwd: string): Workspace | undefined;
  workspaceRegistry?: { get(id: string): { sessionIds: readonly string[] } | undefined };
  workerOverride(state: State, conversationId: string, workerId: string): Overrides | undefined;
  sessionWorker(worker: Worker, override?: Overrides): EffectiveWorker;
  workerAccess(state: State, task: Task, worker: Worker, conversationId?: string): WorkerAccess;
  attemptReasoning(effective: EffectiveWorker, model?: WorkerModelBinding, selection?: ModelSelection): Reasoning;
  models: Pick<ReturnType<typeof createWorkerModels>, 'select' | 'resolve'>;
  taskRoute(task: Pick<Task, 'model'>): Promise<{ acceptsImages?: boolean }>;
  resolveProjectModel?: ResolveModel;
  queueContinuation(draft: Draft, task: Task, worker: Worker, input: Input, conversationId: string, selection?: ModelSelection): void;
  queueReport(draft: Draft, task: Task): void;
  stopRevokedAccess(): void;
  startDrain(): void;
  startTask(task: Task, saveInBackground: boolean): void;
  projectPhase(task: Task): WorkerTaskStatus | 'stopping' | 'waiting-workspace-write' | 'approval' | 'question' | 'background' | 'tool' | 'model';
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

function isUuid(value: string): value is UUID {
  return uuid.test(value);
}

function inputId(id: unknown): UUID {
  if (typeof id !== 'string') throw new WorkerError('消息标识无效。');
  const normalized = id.toLowerCase();
  if (!isUuid(normalized)) throw new WorkerError('消息标识无效。');
  return normalized;
}

function workerInput({ id, text = '', imageAttachments, fileAttachments, replyGuidance, fromProjectComposer }: Message,
  verbatim = false): Input {
  if (verbatim && (typeof text !== 'string' || text.length > 16_000)) throw new WorkerError('消息不能超过 16000 个字符。');
  const hasAttachments = Boolean(imageAttachments?.length || fileAttachments?.length);
  const prompt = hasAttachments && !text.trim() ? '请查看附上的材料。' : requiredText(text, 16_000, '消息');
  return { ...chatInput(inputId(id), verbatim && text.trim() ? text : prompt),
    ...(imageAttachments?.length && { imageAttachments }), ...(fileAttachments?.length && { fileAttachments }),
    ...(replyGuidance && { replyGuidance }), ...(fromProjectComposer && { fromProjectComposer: true }),
    ...(!hasAttachments && prompt === '/compact' && { manualCompact: true }) };
}

function projectInputTitle(input: Input, draft: Draft) {
  if (!input.fromProjectComposer) return taskTitle(input.text, input.text);
  const names: Record<string, string> = {};
  const text = displaySkillReferences(input.text, id => {
    const name = draft.externalSkills?.enabled[id]?.name ?? input.externalSkillNames?.[id];
    if (name) names[id] = name;
    return name;
  });
  // Keep only the names referenced by this submission, including after a queue edit.
  if (Object.keys(names).length) input.externalSkillNames = names;
  else delete input.externalSkillNames;
  return taskTitle(text, text);
}

function sameWorkerInput(left: Input, right: Input) {
  return left.text === right.text && left.resumeFrom === right.resumeFrom && Boolean(left.manualCompact) === Boolean(right.manualCompact)
    && isDeepStrictEqual(left.imageAttachments, right.imageAttachments) && isDeepStrictEqual(left.fileAttachments, right.fileAttachments)
    && isDeepStrictEqual(left.replyGuidance, right.replyGuidance);
}

function firstInput(task: Task) {
  const input = task.chatInputs?.[0];
  if (!input) throw new Error('Worker 数据格式无效。');
  return input;
}

function textEdit(content: unknown): content is Extract<QueueAction, { kind: 'edit' }>['content'] {
  return Array.isArray(content) && content.every((part: unknown) => typeof part === 'object' && part !== null
    && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string');
}

export function createWorkerAdmission(deps: WorkerAdmissionDependencies) {
  const {
    getState, isClosed,
    workerOnly, transaction, requireOpen, requireUnarchived, workerScope, workerRecords, workerFocus,
    workerSession, requireWorker, projectResumeId, planState, getTask, finishInputs, finishWorkerReplies,
    running, workerReplies, publishWorker, initializeProjectInstructions, slashSkillNames, browserTargets, bindBrowser,
    projectAccess, registeredWorkspace, usableWorkspace, projectWorkerWorkspace, workspaceRegistry, workerOverride,
    sessionWorker, workerAccess, attemptReasoning, models, taskRoute, resolveProjectModel, queueContinuation, queueReport,
    stopRevokedAccess, startDrain, startTask, projectPhase,
  } = deps;

  function planReview(records: readonly Task[], mode?: Plan) {
    if (!mode || records.some(task => pendingStatuses.has(task.status))) return;
    const task = records.findLast(task => task.chatInputs?.[0]?.planModeId === mode.id);
    if (task?.status !== 'completed' || !task.planProposal || task.planDecision) return;
    return { id: task.id, markdown: task.planProposal };
  }

  function enablePlan(draft: Draft, conversationId: string, workspace: string, records: readonly Task[]) {
    const current = planState(draft, conversationId);
    if (current) return current;
    if (records.some(record => pendingStatuses.has(record.status))) {
      throw new WorkerError('请在当前会话空闲时开启计划模式。', 409);
    }
    const mode = { id: randomUUID(), workspace };
    draft.projectPlans = { ...draft.projectPlans, [conversationId]: mode };
    return mode;
  }

  async function setProjectPlan({ conversationId, cwd, action, reviewId, signal }: PlanChange) {
    await transaction<{ mode?: Plan; cancelled?: Task[] }>(async draft => {
      requireOpen();
      requireUnarchived(conversationId);
      const { workspace, records } = await workerScope(draft, conversationId, projectWorkerId, cwd);
      signal?.throwIfAborted();
      const mode = planState(draft, conversationId);
      if (mode && relative(mode.workspace, workspace) !== '') throw new WorkerError('计划不属于当前工作区。', 409);
      if (action === 'enter') {
        enablePlan(draft, conversationId, workspace, records);
        return {};
      }
      if (reviewId && planReview(records, mode)?.id !== reviewId) throw new WorkerError('方案已更新，请重新查看。', 409);
      if (!mode) return {};
      if (action === 'revise') {
        if (!reviewId) throw new WorkerError('请先选择要修改的方案。');
        const source = getTask(draft, reviewId);
        source.planDecision = { action };
        return {};
      }
      delete draft.projectPlans?.[conversationId];
      const cancelled = records.filter(task => task.status === 'queued' && task.chatInputs?.[0]?.planModeId === mode.id);
      for (const task of cancelled) {
        Object.assign(task, { status: 'cancelled', phase: 'cancelled', progress: '计划模式已退出。', updatedAt: new Date().toISOString() });
        finishInputs(task);
      }
      return { mode, cancelled };
    }, ({ mode, cancelled }) => {
      for (const task of cancelled ?? []) finishWorkerReplies(task);
      for (const runtime of running.values()) {
        if (runtime.conversationId === conversationId && runtime.planModeId === mode?.id && mode) runtime.controller.abort();
      }
    });
    publishWorker({ conversationId, workerId: projectWorkerId });
  }

  function steerProjectInput(draft: Draft, records: Task[], submission: Task) {
    const input = firstInput(submission);
    const active = records.find(record => record.status === 'running' && running.has(record.id));
    if (!active) return;
    const runtime = running.get(active.id);
    if (!runtime?.input.open || runtime.manualCompact || runtime.prompt.trim() === initializeProjectInstructions) return;
    // The live SDK stream accepts text. File tools and explicit skills are prepared at turn start.
    if (!input.fromProjectComposer || input.manualCompact || input.reviewedPlan || input.imageAttachments?.length
        || input.fileAttachments?.length || slashSkillNames(input.text).length || /(^|\s)@技能:/u.test(input.text)) return;
    if (input.planModeId !== runtime.planModeId || !sameModel(submission.model, active.model)
        || submission.reasoningEffort !== active.reasoningEffort || submission.config.access !== runtime.access
        || projectAccess(draft, active.conversationId, registeredWorkspace(active.workspace)) !== runtime.access) return;
    input.steered = true;
    if (!active.chatInputs) throw new Error('Worker 数据格式无效。');
    active.chatInputs.push(input);
    active.updatedAt = new Date().toISOString();
    return active;
  }

  function deliverAdditionalInput(taskId: string, input: Input) {
    const runtime = running.get(taskId);
    if (!runtime?.input.open) return;
    runtime.hasAdditionalInput = true;
    runtime.skillAuthorization?.abort(new WorkerError('用户已补充要求，请在新的回合确认技能操作。', 409));
    runtime.input.push(input);
    browserTargets.delete(input.id);
  }

  async function submitWorkerMessage({ conversationId, workerId, cwd, id, input, resolveModel, signal, liveVoice = false,
    enterPlan, planDecision, accessLimit, mode, delegation }: Submission) {
    const hasAttachments = Boolean(input.imageAttachments?.length || input.fileAttachments?.length);
    const earlyAdmission = liveVoice && workerOnly && workerId === projectWorkerId && !input.manualCompact && !planState(getState(), conversationId)
      ? Promise.withResolvers<Admission>() : undefined;
    let appendTo: string | undefined;
    const saved = transaction<Admission>(async draft => {
      requireOpen();
      requireUnarchived(conversationId);
      const { worker, workspace, records } = await workerScope(draft, conversationId, workerId, cwd);
      if (id !== undefined) requireWorker(records, id);
      const previous = records.flatMap(record => record.chatInputs ?? []).find(message => message.id === input.id);
      if (previous) {
        if (!sameWorkerInput(previous, input)) {
          throw new WorkerError('消息标识已被使用。', 409);
        }
        if (delegation?.steerRunId) {
          const owner = records.find(row => row.chatInputs?.includes(previous));
          if (owner?.id !== delegation.steerRunId) throw new WorkerError('这条补充已用于其他执行。', 409);
        }
        return { records, worker, duplicate: true };
      }

      function createDirect(model: WorkerModelBinding | undefined, effective: EffectiveWorker, selection?: ModelSelection): Admission {
        if (draft.tasks.get(input.id)) throw new WorkerError('消息标识已被使用。', 409);
        const queuedBehindWork = workerId === projectWorkerId
          && ([...running.values()].some(runtime => conflictsWithRun({ workspace, conversationId, workerId }, runtime))
            || draft.tasks.select({ conversationId, workerId: projectWorkerId, workspace, statuses: [...pendingStatuses] }).some(record => pendingStatuses.has(record.status)
              && record.conversationId === conversationId && relative(workspace, record.workspace) === ''));
        const record: Task = {
          id: input.id, workerSessionId: workerSessionId(records) ?? input.id, workerId, workerName: worker.name, conversationId,
          origin: 'direct', workspace, model, prompt: input.text, initialAccess: effective.access,
          ...(workerId === projectWorkerId && { submissionId: input.id, title: projectInputTitle(input, draft), queuedBehindWork }),
          config: { prompt: worker.prompt, skills: worker.skills, access: effective.access },
          ...attemptReasoning(effective, model, selection),
          chatInputs: [input], attemptInputId: input.id, status: 'queued', phase: 'queued',
          progress: '等待 Worker 接话。',
          createdAt: input.at, attemptCreatedAt: input.at, updatedAt: input.at,
        };
        if (workerId === projectWorkerId && mode === 'steer' && !enterPlan) {
          const active = steerProjectInput(draft, records, record);
          if (delegation?.steerRunId && active?.id !== delegation.steerRunId) throw new WorkerError('该轮已变化或暂时无法插话，请重新检查进度。', 409);
          if (active) {
            appendTo = active.id;
            return { records, worker, queuedBehindWork: false };
          }
        }
        draft.tasks.put(record);
        records.push(record);
        return { records, worker, queuedBehindWork };
      }

      const task = workerFocus(records);
      if (input.resumeFrom && (projectResumeId(draft, task) !== input.resumeFrom || records.some(row => pendingStatuses.has(row.status)))) {
        throw new WorkerError('会话进度已更新，请查看最新消息。', 409);
      }
      if (delegation) {
        const project = projectWorkerWorkspace(workspace);
        requireUnarchived(conversationId);
        if (workerId !== projectWorkerId || !project || project.id !== delegation.workspaceId
            || !workspaceRegistry?.get(project.id)?.sessionIds.includes(conversationId)) throw new WorkerError('项目范围已变化。', 409);
        if (delegation.access) {
          if (!workerAccessModes.includes(delegation.access)) throw new WorkerError('无效的项目权限。');
          draft.conversationPermissions[conversationId] = delegation.access;
        }
      }
      const override = workerOverride(draft, conversationId, workerId);
      const effective = sessionWorker(worker, override);
      if (workerId === projectWorkerId) {
        effective.access = limitWorkerAccess(projectAccess(draft, conversationId, registeredWorkspace(workspace)), accessLimit);
        const plan = enterPlan ? enablePlan(draft, conversationId, workspace, records) : planState(draft, conversationId);
        if (plan && relative(plan.workspace, workspace) !== '') throw new WorkerError('计划不属于当前工作区。', 409);
        if (planDecision) {
          const review = planReview(records, plan);
          if (!plan || !review || review.id !== planDecision.reviewId) throw new WorkerError('方案已更新，请重新查看。', 409);
          if (records.some(record => pendingStatuses.has(record.status))) throw new WorkerError('请等当前会话处理完排队消息。', 409);
          const source = getTask(draft, review.id);
          const selectedModel = effective.model ?? await resolveModel?.(conversationId);
          const model = selectedModel ? await models.select(selectedModel) : source.model;
          if (!model || !sameModel(source.model, model)) throw new WorkerError('模型已更换，请重新生成方案后审核。', 409);
          await taskRoute({ model });
          signal?.throwIfAborted();
          input.reviewedPlan = { ...review, action: planDecision.action };
          if (planDecision.action === 'approve') delete draft.projectPlans?.[conversationId];
          else input.planModeId = plan.id;
          source.planDecision = { action: planDecision.action, inputId: input.id };
          return createDirect(model, effective, selectedModel);
        }
        if (plan) {
          if (input.manualCompact || input.text.trim() === '/init-project') throw new WorkerError('请先退出计划模式再使用此命令。', 409);
          input.planModeId = plan.id;
        }
      }
      if (input.manualCompact && !latestNativeRecord(records)) throw new WorkerError('请先完成一轮对话，再压缩会话。');
      if (input.manualCompact && records.some(record => pendingStatuses.has(record.status))) {
        throw new WorkerError('当前会话正在处理消息，请在本轮结束后压缩。', 409);
      }
      if (workerId === projectWorkerId || task?.projectExecutionId || task?.projectPlanning || task?.transferredToTaskId || hasAttachments || input.manualCompact
          || task?.chatInputs?.some(message => message.id === task.attemptInputId && message.manualCompact)) {
        const selection = delegation?.model ?? effective.model ?? await resolveModel?.(conversationId);
        if (resolveModel && !selection && override?.model === null) throw new WorkerError('请先为当前会话选择模型。');
        const model = selection ? await models.select(selection) : task?.model;
        if (!model) throw new WorkerError('请为会话选择已配置的模型。');
        const route = await taskRoute({ model });
        if (input.imageAttachments?.length && !route.acceptsImages) {
          throw new WorkerError('当前模型未启用图片输入，请切换到支持图片的模型。');
        }
        if (input.manualCompact && !sameModel(latestNativeRecord(records)?.model, model)) {
          throw new WorkerError('请先用当前模型完成一轮对话，再压缩会话。');
        }
        signal?.throwIfAborted();
        return createDirect(model, effective, selection);
      }
      if (task) {
        if (pendingStatuses.has(task.status)) {
          const runtime = running.get(task.id);
          if (runtime && !runtime.input.open) throw new WorkerError('Worker 正在结束本轮，请稍后重试。', 409);
          if (!permitsWorkerAccess(workerAccess(draft, task, worker, conversationId), runtime?.access ?? task.config.access)) {
            throw new WorkerError('当前会话没有此运行任务所需的权限。', 403);
          }
          signal?.throwIfAborted();
          appendTo = task.id;
          task.chatInputs ??= [];
          task.chatInputs.push(input);
          task.updatedAt = input.at;
        } else {
          const selection = effective.model ?? await resolveModel?.(conversationId);
          const model = selection ? await models.select(selection) : task.model;
          if (resolveModel && !selection && override?.model === null) throw new WorkerError('请先为当前会话选择模型。');
          await taskRoute({ ...task, model });
          signal?.throwIfAborted();
          const previousAccess = workerAccess(draft, task, worker);
          const access = effective.access;
          if (!sameModel(model, task.model) || access !== previousAccess) return createDirect(model, effective, selection);
          queueContinuation(draft, task, worker, input, conversationId, selection);
        }
        return { records, worker };
      }

      const selection = effective.model ?? await resolveModel?.(conversationId);
      if (!selection) throw new WorkerError('请为会话选择已配置的模型。');
      const model = await models.select(selection);
      await models.resolve(model);
      signal?.throwIfAborted();
      return createDirect(model, effective, selection);
    }, () => {
      if (delegation?.access) stopRevokedAccess();
      if (appendTo) deliverAdditionalInput(appendTo, input);
    }, earlyAdmission && ((_draft, value) => {
      if (value.queuedBehindWork !== false || input.planModeId || signal?.aborted || isClosed()) return;
      const task = value.records.at(-1);
      if (!task) return;
      Object.assign(task, { status: 'running', phase: 'starting', progress: `正在启动 ${projectWorkerName}。` });
      return () => {
        startTask(task, true);
        earlyAdmission.resolve(value);
      };
    }), delegation?.checkAdmission);
    const { records, worker, duplicate, queuedBehindWork } = await (earlyAdmission
      ? Promise.race([saved, earlyAdmission.promise]) : saved);
    startDrain();
    const submitted = workerId === projectWorkerId && !duplicate && !appendTo;
    publishWorker(workerFocus(records), submitted ? {
      type: 'submitted', runId: input.id, directory: cwd,
      desktop: !delegation && !input.manualCompact && !input.planModeId && Boolean(input.fromProjectComposer || liveVoice),
    } : undefined);
    return { session: workerSession(records, worker, conversationId), duplicate, queuedBehindWork };
  }

  async function stopWorkerTask(task?: Task) {
    if (!task || !pendingStatuses.has(task.status)) return;
    const runtime = running.get(task.id);
    if (runtime) {
      runtime.controller.abort();
      return;
    }
    const cancelled = await transaction(draft => {
      const current = getTask(draft, task.id);
      const active = running.get(current.id);
      if (active || current.status !== 'queued') {
        if (pendingStatuses.has(current.status)) active?.controller.abort();
        return current;
      }
      Object.assign(current, cancellationFields());
      finishInputs(current);
      queueReport(draft, current);
      return current;
    });
    publishWorker(cancelled);
    finishWorkerReplies(cancelled);
  }

  async function runProjectWorker({ conversationId, cwd, resolveModel, signal, ...message }: Scope & Options & Message) {
    signal?.throwIfAborted();
    const input = workerInput(message, true);
    const key = JSON.stringify([conversationId, projectWorkerId, input.id]);
    const previous = workerReplies.get(key);
    if (previous) {
      if (previous.cwd !== cwd || !previous.input || !sameWorkerInput(previous.input, input)) throw new WorkerError('消息标识已被使用。', 409);
      return previous.promise;
    }
    const result = { ...Promise.withResolvers<Reply>(), cwd, input };
    workerReplies.set(key, result);
    const record = () => workerRecords(getState(), conversationId, projectWorkerId, cwd).find(task => task.id === input.id);
    const onAbort = () => { void stopWorkerTask(record()).catch(() => result.resolve({ status: 'failed' })); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await submitWorkerMessage({ conversationId, workerId: projectWorkerId, cwd, input, resolveModel, signal });
      const task = record();
      if (signal?.aborted) await stopWorkerTask(task);
      if (!task) throw new Error('Worker 数据格式无效。');
      if (eligibleForFollowUp.has(task.status)) finishWorkerReplies(task);
      return await result.promise;
    } catch (error) {
      result.reject(error);
      return await result.promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      workerReplies.delete(key);
    }
  }

  return {
    planReview, runProjectWorker,
    async steerProjectRun({ conversationId, cwd, workspaceId, runId, resolveModel, signal, checkAdmission, ...message }:
      Scope & Options & Message & Pick<Delegation, 'workspaceId' | 'checkAdmission'> & { runId: string }) {
      const input = workerInput({ ...message, fromProjectComposer: true }, true);
      if (input.manualCompact || input.imageAttachments || input.fileAttachments) throw new WorkerError('插话仅支持文字。');
      const { duplicate } = await submitWorkerMessage({ conversationId, workerId: projectWorkerId, cwd, input,
        mode: 'steer', resolveModel, signal, delegation: { workspaceId, steerRunId: runId, checkAdmission } });
      return { duplicate: Boolean(duplicate), runId };
    },
    async stopProjectRun({ conversationId, cwd, runId, signal }: Scope & { runId: string; signal: AbortSignal }) {
      const workspace = await usableWorkspace(cwd);
      requireUnarchived(conversationId);
      signal.throwIfAborted();
      const task = getState().tasks.get(runId);
      if (task?.workerId !== projectWorkerId || task.conversationId !== conversationId || relative(task.workspace, workspace)
          || !pendingStatuses.has(task.status)) throw new WorkerError('该轮已经结束或已变化。', 409);
      await stopWorkerTask(task);
    },
    async delegateProjectMessage({ conversationId, cwd, workspaceId, access, model, resolveModel, signal, checkAdmission, ...message }:
      Scope & Options & Message & Omit<Delegation, 'steerRunId'>) {
      const input = workerInput({ ...message, fromProjectComposer: true }, true);
      const { duplicate } = await submitWorkerMessage({ conversationId, workerId: projectWorkerId, cwd, input,
        resolveModel, signal, delegation: { workspaceId, access, model, checkAdmission } });
      return { duplicate: Boolean(duplicate), runId: input.id, access: projectAccess(getState(), conversationId, registeredWorkspace(cwd)) };
    },
    async createWorkerSession({ conversationId, workerId, cwd, id, text, imageAttachments, fileAttachments,
      fromProjectComposer, resolveModel, signal, accessLimit, mode, resumeFrom, resumeLanguage, delegation }: SessionRequest) {
      const planCommand = workerId === projectWorkerId ? /^\/plan(?:[\t ]+([\s\S]+))?\s*$/u.exec(text?.trim() ?? '') : null;
      if (planCommand && !imageAttachments?.length && !fileAttachments?.length && (!planCommand[1] || planCommand[1] === 'off')) {
        await setProjectPlan({ conversationId, cwd, action: planCommand[1] === 'off' ? 'exit' : 'enter', signal });
        return;
      }
      if (planCommand?.[1] === 'off') throw new WorkerError('退出计划模式时，请先移除附件。');
      if (planCommand) text = planCommand[1] ?? '';
      const input: Input = resumeFrom === undefined
        ? workerInput({ id, text, imageAttachments, fileAttachments, fromProjectComposer }, workerId === projectWorkerId)
        : { ...chatInput(inputId(id), ''), fromProjectComposer, resumeFrom: inputId(resumeFrom),
          resumeLanguage: resumeLanguage === 'en' ? 'en' : 'zh' };
      if (workerId === projectWorkerId && !planCommand && !planState(getState(), conversationId)) await bindBrowser(conversationId, input, signal);
      const { session } = await submitWorkerMessage({ conversationId, workerId, cwd, input, resolveModel, signal, accessLimit, mode,
        enterPlan: Boolean(planCommand), delegation });
      return session;
    },
    async changeProjectPlan(request: PlanRequest) {
      const { conversationId, cwd, action, reviewId, signal } = request;
      if (action === 'enter' || action === 'exit' || action === 'cancel' || action === 'revise') {
        return setProjectPlan({ conversationId, cwd, action, reviewId, signal });
      }
      if (action !== 'approve' && action !== 'feedback') throw new WorkerError('请选择方案操作。');
      const text = action === 'approve' ? '批准并执行已审核的方案。' : requiredText(request.feedback, 12_000, '方案反馈');
      const input = workerInput({ id: randomUUID(), text, fromProjectComposer: true }, true);
      await submitWorkerMessage({ conversationId, workerId: projectWorkerId, cwd, input,
        resolveModel: resolveProjectModel, signal, planDecision: { action, reviewId } });
    },
    async sendWorkerMessage({ conversationId, workerId, cwd, id, messageId, text, resolveModel, signal }:
      WorkerScope & Options & { id: string; messageId: string; text: string }) {
      const input = workerId === projectWorkerId ? workerInput({ id: messageId, text }, true)
        : chatInput(inputId(messageId), requiredText(text, 16_000, '消息'));
      const { session } = await submitWorkerMessage({ conversationId, workerId, cwd, id, input, resolveModel, signal });
      return session;
    },
    async sendWorkerVoice({ conversationId, workerId, cwd, id, text, imageAttachments, replyGuidance,
      resolveModel, signal, onAccepted, onSpeech }: VoiceRequest): Promise<Reply> {
      signal?.throwIfAborted();
      const uuid = inputId(id);
      const key = JSON.stringify([conversationId, workerId, uuid]);
      if (workerReplies.has(key)) throw new WorkerError('此条语音已提交。', 409);
      const result = Promise.withResolvers<Reply>();
      workerReplies.set(key, { ...result, onSpeech });
      const onAbort = () => result.resolve({ status: 'failed' });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const input = workerInput({ id: uuid, text, imageAttachments, replyGuidance }, workerId === projectWorkerId);
        if (workerId === projectWorkerId) await bindBrowser(conversationId, input, signal);
        const { duplicate, queuedBehindWork } = await submitWorkerMessage({ conversationId, workerId, cwd, input, resolveModel, signal, liveVoice: true });
        if (duplicate) return { status: 'failed', message: '此条语音已提交。' };
        onAccepted?.(queuedBehindWork === true);
        return await result.promise;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        workerReplies.delete(key);
      }
    },
    async stopWorker({ conversationId, workerId, cwd }: WorkerScope) {
      const { records } = await workerScope(getState(), conversationId, workerId, cwd);
      await stopWorkerTask(workerFocus(records));
    },
    async readProjectVoiceActivity({ conversationId, cwd }: Scope) {
      const workspace = await usableWorkspace(cwd);
      requireUnarchived(conversationId);
      const record = workerFocus(workerRecords(getState(), conversationId, projectWorkerId, workspace));
      if (!record || !pendingStatuses.has(record.status)) return;
      return { id: record.id, phase: projectPhase(record), question: record.prompt.slice(0, 600) };
    },
    async stopProjectVoiceTask({ conversationId, cwd, taskId, signal }: VoiceTask) {
      const workspace = await usableWorkspace(cwd);
      signal.throwIfAborted();
      requireUnarchived(conversationId);
      const task = workerRecords(getState(), conversationId, projectWorkerId, workspace).find(record => record.id === taskId);
      const runtime = running.get(taskId);
      if (task?.status !== 'running' || !runtime || runtime.controller.signal.aborted) return false;
      runtime.controller.abort();
      return true;
    },
    async withdrawProjectVoiceInput({ conversationId, cwd, taskId, signal }: VoiceTask) {
      const workspace = await usableWorkspace(cwd);
      function withdrawRunning(task: Task | undefined, runtime: Runtime) {
        if (!task || !pendingStatuses.has(task.status)
            || !task.chatInputs?.some(input => input.id === taskId && input.replyGuidance)
            || runtime.primaryOutcome || runtime.voiceToolStarted || task.activity?.length || runtime.controller.signal.aborted) return false;
        runtime.controller.abort();
        return true;
      }
      const activeRuntime = running.get(taskId);
      if (activeRuntime?.saveInBackground) {
        signal.throwIfAborted();
        requireOpen();
        requireUnarchived(conversationId);
        const task = workerRecords(getState(), conversationId, projectWorkerId, workspace).find(record => record.id === taskId);
        return withdrawRunning(task, activeRuntime);
      }
      const withdrawn = await transaction(draft => {
        signal.throwIfAborted();
        requireOpen();
        requireUnarchived(conversationId);
        const task = workerRecords(draft, conversationId, projectWorkerId, workspace).find(record => record.id === taskId);
        if (!task?.chatInputs?.some(input => input.id === taskId && input.replyGuidance)) return;
        const runtime = running.get(taskId);
        if (runtime) return withdrawRunning(task, runtime) ? { task, stopped: true } : undefined;
        if (task.status !== 'queued') return;
        Object.assign(task, { status: 'cancelled', phase: 'cancelled', progress: '语音续说已撤回这条消息。', updatedAt: new Date().toISOString() });
        finishInputs(task);
        return { task, stopped: false };
      });
      if (!withdrawn) return false;
      if (!withdrawn.stopped) {
        publishWorker(withdrawn.task);
        finishWorkerReplies(withdrawn.task);
      }
      return true;
    },
    async updateProjectQueue({ conversationId, cwd, itemId, action }: Scope & { itemId: string; action: QueueAction }) {
      if (typeof itemId !== 'string' || !itemId.startsWith('user:') || !['edit', 'remove', 'steer'].includes(action?.kind)) {
        throw new WorkerError('项目会话按顺序处理排队消息。');
      }
      let steering: Input | undefined;
      const task = await transaction(async draft => {
        requireOpen();
        requireUnarchived(conversationId);
        const { records } = await workerScope(draft, conversationId, projectWorkerId, cwd);
        const queued = records.find(record => `user:${record.attemptInputId}` === itemId);
        if (queued?.status !== 'queued' || running.has(queued.id)) {
          // The native dock can repeat a click before it receives the inbox update.
          if (action.kind === 'steer') return;
          throw new WorkerError('这条排队消息已经开始处理。', 409);
        }
        const input = firstInput(queued);
        if (action.kind === 'steer') {
          const active = steerProjectInput(draft, records, queued);
          if (!active) return;
          draft.tasks.remove(queued.id);
          steering = input;
          return active;
        }
        if (action.kind === 'remove') {
          Object.assign(queued, { status: 'cancelled', phase: 'cancelled', queueRemoved: true, progress: '排队消息已删除。', updatedAt: new Date().toISOString() });
          finishInputs(queued);
        } else {
          if (input.manualCompact || input.reviewedPlan || input.imageAttachments?.length || input.fileAttachments?.length
              || !textEdit(action.content)) {
            throw new WorkerError('只能编辑纯文字的排队消息。');
          }
          const text = requiredText(action.content.map(part => part.text).join('\n'), 16_000, '消息');
          input.text = text;
          queued.prompt = text;
          queued.title = projectInputTitle(input, draft);
        }
        return queued;
      }, active => {
        if (steering && active) deliverAdditionalInput(active.id, steering);
      });
      if (!task) return;
      publishWorker(task);
      finishWorkerReplies(task);
      startDrain();
    },
  };
}
