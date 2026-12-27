import { createHash, randomUUID } from 'node:crypto';
import type { AssistantStreamFrame, ModelSelection as AgentModelSelection } from '@deepseek-ai/dsh-agent';
import type { CommandDescriptor } from '@deepseek-ai/dsh-commands';
import type { SessionSelectModelValue } from '@deepseek-ai/dsh-api-session-controller/types';
import { ReasoningEffortId, type LlmRuntime } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import type { SkillSummary } from '@deepseek-ai/dsh-skill';
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent';
import { SESSION_LOG_EXPORT_PATH } from '@deepseek-ai/dsh-session-log-export';
import { createProjectActivity, type ProjectActivityContext, type ProjectActivityWorkers, type ProjectActivityView } from './native-project.js';
import { handleWorkerRequest } from './native-requests.js';
import { createNativeWorkerHistory, type NativeHistoryOptions, type NativeHistorySnapshot } from './native-history.js';
import { healthEvent, retryEvent, type RetryReason } from './native-input.js';
import { syncProjectResume, syncProjectTasks } from './native-conversation.js';
import { syncWorkerMetrics } from './native-metrics.js';
import { syncPanelActivities, type panelActivities } from './panel-activities.js';
import type { WorkerModelSelection } from './models.js';
import type { WorkerTaskStatus } from './worker-session.js';
import { projectWorkerName } from './worker-session.js';
import { WorkerError } from './errors.js';

const workspaceWriteWaitEvent = 'plugin:workpai/workspace-write-wait';
const worktreeProjectionEvent = 'plugin:workpai/worktree-directory';
const uploadMethod = 'session/uploadFileBinary';

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [workspaceWriteWaitEvent]: { waiting: boolean };
    [worktreeProjectionEvent]: { worktree: string };
  }
}

type Scope = { conversationId: string; workerId: string; cwd: string };
type Model = WorkerModelSelection | undefined;
type History = ReturnType<typeof createNativeWorkerHistory>;
type PlanReview = { id: string; markdown: string; callId?: string };
interface AgentLike {
  id: string; session: Session; ctx: LifecycleContext; options: Record<string, never>;
  model: { current(): WorkerModelSelection | undefined };
  inbox: { nextTurn: never[]; nextStep: never[] };
  readonly status: 'running' | 'idle'; whenIdle(): Promise<void>; cancel(): void;
}
type NativeView = ProjectActivityView & {
  scope: Scope;
  session: Session;
  fallbackModel?: Model;
  model?: Model;
  contextProvider?: string;
  publishedTasks: Set<string>;
  uploads: Map<string, FileAttachmentRef>;
  tail: Promise<void>;
  running: boolean;
  idleWaiters: (() => void)[];
  controller: AbortController;
  transcriptCache: Map<string, unknown>;
  agent: AgentLike;
  history: History;
  dispose(): void;
  disposed?: boolean;
  dirty?: boolean;
  refreshing?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  health?: string;
  panelKey?: string;
  retry?: string;
  waitingForWrite?: boolean;
  resumeTaskId?: string;
  projectActivityAt?: number;
  planReview?: { id: string; lifetime: AbortController };
};

interface FileAttachmentRef { type: 'file' | 'image'; [key: string]: unknown }

interface ReadWorkerOptions extends Scope {
  id?: string;
  signal?: AbortSignal;
  metadataOnly?: boolean;
  includePanel?: boolean;
  transcriptCache?: Map<string, unknown>;
}
interface WorkerMetadata { workerName: string; model?: WorkerModelSelection }
type WorkerSnapshot = Omit<NativeHistorySnapshot, 'session' | 'task'> & {
  workerName: string;
  planReview?: PlanReview;
  panelActivities?: ReturnType<typeof panelActivities>;
  session?: ({ status: WorkerTaskStatus | 'starting'; resumeTaskId?: string; execution?: { stage?: string; retryReason?: RetryReason } } | null);
  model?: Model;
  task?: NativeHistorySnapshot['task'] & { backgroundTasks?: readonly { status?: string }[]; health?: { code?: string } };
  contextUsage?: Parameters<typeof syncWorkerMetrics>[1]['contextUsage'];
  performance?: Parameters<typeof syncWorkerMetrics>[1]['performance'];
};
interface WorkerServices extends ProjectActivityWorkers {
  validateWorkerModel(selection: WorkerModelSelection): Promise<void>;
  readWorkerSession(options: ReadWorkerOptions): Promise<WorkerMetadata | WorkerSnapshot>;
  createWorkerSession(options: Scope & { id: string; text?: string; imageAttachments?: readonly unknown[]; fileAttachments?: readonly unknown[]; fromProjectComposer?: true; mode?: 'queue' | 'steer'; resolveModel: (id: string) => Model | Promise<Model>; signal: AbortSignal; resumeFrom?: string; resumeLanguage?: string }): Promise<unknown>;
  stopWorker(scope: Scope): Promise<unknown>;
  onWorkerChanged(listener: (conversationId: string, workerId: string) => void): () => void;
  listTasks(conversationId: string, cwd: string): readonly { id: string; title: string; prompt: string; projectWorker?: boolean }[];
  updateProjectQueue(options: Scope & { itemId: string; action: unknown }): Promise<unknown>;
  sendWorkerVoice(options: Scope & { resolveModel: (id: string) => Promise<Model>; [key: string]: unknown }): Promise<unknown>;
  readProjectVoiceActivity(scope: Scope): Promise<unknown>;
  stopProjectVoiceTask(options: Scope & { taskId: string; signal: AbortSignal }): Promise<unknown>;
  withdrawProjectVoiceInput(options: Scope & { taskId: string; signal: AbortSignal }): Promise<unknown>;
  projectKnowledgeLibraries(cwd: string): unknown;
}
interface Worktrees { location(conversationId: string, cwd: string): string | undefined }
interface LifecycleContext extends Omit<ProjectActivityContext, 'sessionController'> {
  llm: ProjectActivityContext['llm'] & Pick<LlmRuntime, 'listConfigurableProviders'>;
  on(event: 'settings/document-updated', listener: (namespace: string) => void): () => void;
  fileUploads: {
    bindPrompt(agent: AgentLike, receipts: readonly string[], requestId: string): { commit(): void; [Symbol.dispose](): void };
    retirePrompt(agent: AgentLike, requestId: string): void;
  };
  attachments: {
    saveFileStream(input: { data: AsyncIterable<Uint8Array>; signal: AbortSignal; name?: string }): Promise<FileAttachmentRef>;
    saveImage(input: { data: Uint8Array; mediaType: string; name: string }): Promise<FileAttachmentRef>;
  };
  sessionController: ProjectActivityContext['sessionController'] & {
    selectModel(input: { provider: string; model: string; reasoningEffort?: string; sessionId: string }): Promise<SessionSelectModelValue>;
  };
  sessions: ProjectActivityContext['sessions'] & {
    enter(session: Session): () => void;
    announce(session: Session): void;
  };
  agents: { enter(agent: AgentLike): () => void };
  commands: { list(agent: AgentLike): readonly CommandDescriptor[] };
  sessionQuery: { observeSession(id: string, options: { signal: AbortSignal; projectionMode: string }): Promise<{ header: { cwd?: string } } & { [Symbol.dispose](): void }> };
  workspaceRegistry: ProjectActivityContext['workspaceRegistry'] & { list(): readonly { path: string; sessionIds: readonly string[] }[] };
  emit(event: string, ...payload: unknown[]): void;
  get(name: string): unknown;
}
interface SkillBinding {
  listNativeSkills(ctx: LifecycleContext, agent: AgentLike | undefined, cwd: string, signal: AbortSignal): Promise<SkillSummary[]>;
  readNativeSkill(ctx: LifecycleContext, agent: AgentLike | undefined, cwd: string, name: string, signal: AbortSignal, options?: { model?: boolean }): unknown;
}
export interface LifecycleBindings {
  ctx: LifecycleContext;
  workers: WorkerServices;
  resolveModel(id: string): Promise<Model>;
  projectClaudeSessionPrefix: string;
  workerSessionPrefix: string;
  projectWorkerId: string;
  worktrees?: Worktrees;
  organizerModel: () => Model;
  worktreeProjectionEvent: typeof worktreeProjectionEvent;
  workspaceWriteWaitEvent: typeof workspaceWriteWaitEvent;
  readPrompt(content: unknown, view: NativeView, ctx: LifecycleContext): Promise<{ imageReceipts: readonly string[]; text: string; imageAttachments?: readonly unknown[]; fileAttachments?: readonly unknown[] }>;
  fileChunks(request: Request): AsyncIterable<Uint8Array>;
  prepareTransientSession(ctx: LifecycleContext, id: string, options: { meta: Record<string, unknown> }): Session;
  listNativeSkills: SkillBinding['listNativeSkills'];
  readNativeSkill: SkillBinding['readNativeSkill'];
  isDirectProjectChat(shell: unknown): boolean;
  initialConversationTitle(row: ProjectActivityView extends never ? never : import('./native-project.js').PromptRow): { title: string; prompt?: string };
  appendConversationTitle(session: Session, title: string): SessionEvent<'session/title'>;
  generateConversationTitle(llm: ProjectActivityContext['llm'], model: WorkerModelSelection, prompt: string, signal: AbortSignal): Promise<string | undefined>;
  publishProjectChat(ctx: LifecycleContext, agent: AgentLike, at?: number): void;
  createNativeWorkerHistory(options: NativeHistoryOptions): History;
  streamProjectLog(session: Session, id: string, signal: AbortSignal): ReadableStream<Uint8Array>;
  sessionLogZipFilename(id: string): string;
  captureVoiceScreen?(): Promise<Uint8Array>;
}
export type NativeLifecycleContext = LifecycleContext;
export type NativeLifecycleWorkers = WorkerServices;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nativeId(scope: Scope, direct: boolean, bindings: LifecycleBindings) {
  return (direct ? bindings.projectClaudeSessionPrefix : bindings.workerSessionPrefix)
    + createHash('sha256').update(JSON.stringify([scope.conversationId, scope.workerId, scope.cwd])).digest('hex').slice(0, 32);
}
function isWorkerId(id: unknown, bindings: LifecycleBindings): id is string {
  return typeof id === 'string'
    && (id.startsWith(bindings.workerSessionPrefix) || id.startsWith(bindings.projectClaudeSessionPrefix));
}

function archivedSessionIds(ctx: LifecycleContext): readonly string[] {
  return ctx.workspaceRegistry?.archivedSessionIds ?? [];
}

function agentModel(model: Model): AgentModelSelection | undefined {
  if (!model) return;
  return {
    provider: model.provider,
    model: model.model,
    ...(model.reasoningEffort && { reasoningEffort: ReasoningEffortId(model.reasoningEffort) }),
  };
}

export interface NativeConversations {
  prepare(input: Scope & { taskId?: string; messageId?: string; signal?: AbortSignal; direct?: boolean; preview?: boolean }): Promise<{ sessionId: string; anchor?: unknown }>;
  handleRequest(request: Request): Promise<Response | undefined>;
  listProjectSkills(scope: Scope, cwd: string, signal: AbortSignal): Promise<SkillSummary[]>;
  readProjectSkill(scope: Scope, cwd: string, name: string, signal: AbortSignal, options?: { model?: boolean }): unknown;
  readAloudConversation(id: string): string;
  readAloudMessage(sessionId: string, messageId: string): string;
  isWorker(id: unknown): id is string;
  projectVoice: {
    matches(id: string): boolean;
    readActivity(id: string): Promise<unknown>;
    stop(id: string, taskId: string, signal: AbortSignal): Promise<unknown>;
    withdraw(id: string, taskId: string, signal: AbortSignal): Promise<unknown>;
  };
  allowsScreenSharing(id: string): boolean;
  disposeConversation(conversationId: string): Promise<void>;
  submitVoice(id: string, input: Record<string, unknown> & { captureSignal?: AbortSignal; signal?: AbortSignal }): Promise<unknown>;
  verifyVoice(id: string): void;
  close(): Promise<void>;
}

export function createNativeWorkerConversations(bindings: LifecycleBindings): NativeConversations {
  const { ctx, workers, resolveModel } = bindings;
  const worktrees: Worktrees | undefined = bindings.worktrees;
  const organizerModel = bindings.organizerModel;
  const views = new Map<string, NativeView>();
  const controller = new AbortController();
  function getView(id: string): NativeView {
    const view = views.get(id);
    if (!view) throw new WorkerError('此会话入口已失效，请重新打开。', 404);
    return view;
  }
  function requireActiveView(id: string) {
    const view = getView(id);
    if (archivedSessionIds(ctx).includes(view.scope.conversationId)) throw new WorkerError('请先恢复归档会话。', 409);
    return view;
  }
  const schedule = (view: NativeView) => {
    if (controller.signal.aborted || view.disposed) return;
    view.dirty = true;
    if (view.timer || view.refreshing) return;
    view.timer = setTimeout(() => {
      view.timer = undefined;
      view.dirty = false;
      view.refreshing = true;
      void synchronize(view).catch(error => {
        if (!(error instanceof WorkerError) && !controller.signal.aborted && !view.disposed) ctx.logger.warn('Unable to refresh worker conversation: %s', String(error));
      }).finally(() => {
        view.refreshing = false;
        if (view.dirty) schedule(view);
      });
    }, 100);
    view.timer.unref?.();
  };
  async function submitPrompt(view: NativeView, content: unknown, requestId: string, signal: AbortSignal, mode: 'queue' | 'steer' = 'queue') {
    const { imageReceipts, ...prompt } = await bindings.readPrompt(content, view, ctx);
    const binding = imageReceipts.length ? ctx.fileUploads.bindPrompt(view.agent, imageReceipts, requestId.toLowerCase()) : undefined;
    try {
      await workers.createWorkerSession({ ...view.scope, id: requestId, ...prompt, ...(view.direct ? { fromProjectComposer: true, mode } : {}), resolveModel, signal });
      binding?.commit();
    } finally {
      binding?.[Symbol.dispose]();
    }
    schedule(view);
  }
  const activity = createProjectActivity({
    ctx, workers, controller, organizerModel, schedule,
    initialConversationTitle: bindings.initialConversationTitle,
    appendConversationTitle: bindings.appendConversationTitle,
    generateConversationTitle: bindings.generateConversationTitle,
    publishProjectChat: bindings.publishProjectChat,
  });
  async function synchronize(view: NativeView, id?: string, requestSignal?: AbortSignal): Promise<WorkerSnapshot> {
    const operation = view.tail.then(async () => {
      const signal = requestSignal ? AbortSignal.any([requestSignal, view.controller.signal, controller.signal]) : AbortSignal.any([view.controller.signal, controller.signal]);
      signal.throwIfAborted();
      const raw = await workers.readWorkerSession({ ...view.scope, id, signal, transcriptCache: view.transcriptCache,
        ...(view.direct && { includePanel: true }) });
      if ('entries' in raw === false) throw new Error('Worker snapshot missing entries.');
      const snapshot = raw as WorkerSnapshot;
      const model = view.direct ? await resolveModel(view.scope.conversationId) : snapshot.model ?? view.fallbackModel;
      signal.throwIfAborted();
      if (model?.provider && model.model && (view.model?.provider !== model.provider || view.model?.model !== model.model || view.model.reasoningEffort !== model.reasoningEffort)) {
        view.model = { provider: model.provider, model: model.model, ...(model.reasoningEffort && { reasoningEffort: model.reasoningEffort }) };
        const selection = agentModel(view.model);
        if (selection) view.session.append('model/selection', selection);
      }
      const wasRunning = view.running;
      view.running = ['queued', 'running', 'starting'].includes(snapshot.session?.status ?? '');
      if (wasRunning !== view.running) ctx.emit('agent/status', { agent: view.agent, status: view.agent.status });
      view.history.sync(snapshot);
      if (view.direct) {
        const archived = archivedSessionIds(ctx).includes(view.scope.conversationId);
        syncPanelActivities(view, archived ? undefined : snapshot.panelActivities);
        activity.synchronizePlanReview(view, archived ? undefined : snapshot.planReview);
        syncProjectResume(view, snapshot.session?.resumeTaskId);
        const execution = snapshot.session?.execution;
        const background = snapshot.task?.backgroundTasks?.some(row => row.status === 'running');
        const health = snapshot.task?.health?.code ?? (background ? 'background' : undefined);
        if (health !== view.health) {
          view.health = health;
          appendPluginRecord(view.session, healthEvent, { code: health ?? null });
        }
        const retry = execution?.stage === 'retrying-model' ? execution.retryReason ?? 'retry' : undefined;
        if (retry !== view.retry) {
          view.retry = retry;
          appendPluginRecord(view.session, retryEvent, { reason: retry ?? null });
        }
        const waiting = execution?.stage === 'waiting-workspace-write';
        if (waiting !== Boolean(view.waitingForWrite)) {
          view.waitingForWrite = waiting;
          appendPluginRecord(view.session, bindings.workspaceWriteWaitEvent, { waiting });
        }
        syncProjectTasks(view, workers.listTasks(view.scope.conversationId, view.scope.cwd), projectWorkerName);
        await activity.publishProjectActivity(view, snapshot.entries).catch(error => ctx.logger.warn('Unable to publish project conversation activity: %s', String(error)));
      }
      view.contextProvider = snapshot.contextUsage ? snapshot.model?.provider ?? model?.provider : undefined;
      syncWorkerMetrics(view, snapshot);
      if (!view.running) for (const resolve of view.idleWaiters.splice(0)) resolve();
      return snapshot;
    });
    view.tail = operation.then(() => undefined, () => undefined);
    return operation;
  }
  function activeProjectView(id: string) {
    const view = views.get(id);
    if (!view?.direct || archivedSessionIds(ctx).includes(view.scope.conversationId)) throw new WorkerError('请重新打开当前项目会话。', 404);
    return view;
  }
  function readAloudConversation(id: string) { return activeProjectView(id).scope.conversationId; }
  const unsubscribe = workers.onWorkerChanged((conversationId, workerId) => {
    for (const view of views.values()) if (view.scope.conversationId === conversationId && view.scope.workerId === workerId) schedule(view);
  });
  const unsubscribeSettings = ctx.on?.('settings/document-updated', namespace => {
    if (!views.size) return;
    const providers = new Set(ctx.llm.listConfigurableProviders()
      .filter(entry => entry.settingsNs === namespace).map(entry => entry.provider));
    for (const view of views.values()) if (view.contextProvider && providers.has(view.contextProvider)) schedule(view);
  });
  async function exportProjectLog(request: Request, url: URL, id: string): Promise<Response> {
    if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
    const includeDescendants = url.searchParams.get('includeDescendants');
    if (includeDescendants !== null && includeDescendants !== 'true' && includeDescendants !== 'false') {
      return new Response(null, { status: 400 });
    }
    const view = views.get(id);
    if (!view?.direct) return new Response(null, { status: 404 });
    try {
      request.signal.throwIfAborted();
      await synchronize(view);
      request.signal.throwIfAborted();
      if (view.disposed) return new Response(null, { status: 404 });
      const headers = {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${bindings.sessionLogZipFilename(id)}"`,
        'cache-control': 'no-store',
      };
      if (request.method === 'HEAD') return new Response(null, { headers });
      return new Response(bindings.streamProjectLog(view.session, id, request.signal), { headers });
    } catch {
      request.signal.throwIfAborted();
      return new Response('session log export failed to read the project conversation', { status: 500 });
    }
  }
  const nativeConversations: NativeConversations = {
    listProjectSkills(scope, cwd, signal) {
      const view = views.get(nativeId(scope, true, bindings));
      return bindings.listNativeSkills(ctx, view?.agent, cwd, signal);
    },
    readProjectSkill(scope, cwd, name, signal, options) {
      const view = views.get(nativeId(scope, true, bindings));
      if (view && ctx.commands.list(view.agent).some(command => command.name === name)) return;
      return bindings.readNativeSkill(ctx, view?.agent, cwd, name, signal, options);
    },
    readAloudConversation,
    readAloudMessage(sessionId, messageId) {
      readAloudConversation(sessionId);
      const event = getView(sessionId).session.snapshotEvents().findLast(item => item.type === 'assistant/message' && !item.data.interrupted && item.data.message.id === messageId);
      if (!event || event.type !== 'assistant/message') return '';
      return event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    },
    isWorker: id => isWorkerId(id, bindings),
    projectVoice: {
      matches: id => views.get(id)?.direct === true,
      readActivity: id => workers.readProjectVoiceActivity(getView(id).scope),
      stop: (id, taskId, signal) => workers.stopProjectVoiceTask({ ...getView(id).scope, taskId, signal }),
      withdraw: (id, taskId, signal) => workers.withdrawProjectVoiceInput({ ...getView(id).scope, taskId, signal }),
    },
    allowsScreenSharing: id => views.get(id)?.direct === true,
    async disposeConversation(conversationId) {
      for (const [id, view] of views) {
        if (view.scope.conversationId !== conversationId) continue;
        views.delete(id); view.disposed = true; view.controller.abort(); if (view.timer) clearTimeout(view.timer);
        await Promise.all([view.tail, view.titleTask]); view.dispose();
      }
    },
    async prepare(input) {
      const { conversationId, workerId, cwd, taskId, messageId, signal, direct = false, preview = false } = input;
      if (isWorkerId(conversationId, bindings)) throw new WorkerError('请从侧栏重新打开原会话。', 404);
      const checkAccess = () => { if (!(preview && direct && taskId === undefined) && archivedSessionIds(ctx).includes(conversationId)) throw new WorkerError('请先恢复归档会话。', 409); };
      checkAccess();
      const scope = { conversationId, workerId, cwd };
      const sessionId = nativeId(scope, direct, bindings);
      let view = views.get(sessionId);
      if (!view) {
        const metadataRaw = await workers.readWorkerSession({ ...scope, id: taskId, signal, metadataOnly: true });
        const metadata = metadataRaw as WorkerMetadata;
        const fallbackModel = metadata.model ?? await resolveModel(conversationId);
        signal?.throwIfAborted(); checkAccess(); view = views.get(sessionId);
        if (!view) {
          const worktree = direct ? worktrees?.location(conversationId, cwd) : undefined;
          const session = bindings.prepareTransientSession(ctx, sessionId, { meta: direct ? { cwd: worktree ?? cwd } : { cwd, origin: 'subagent', parentSession: conversationId, delegationDepth: 1 } });
          const detachSession = ctx.sessions.enter(session);
          let detachAgent: (() => void) | undefined;
          try {
            // DSH reads the agent synchronously during announcement. Keep this same state through later refreshes.
            const state: Omit<NativeView, 'agent' | 'history' | 'dispose'> = {
              scope, session, fallbackModel, contextProvider: fallbackModel?.provider, direct, publishedTasks: new Set(), uploads: new Map(),
              tail: Promise.resolve(), running: false, idleWaiters: [], controller: new AbortController(),
              transcriptCache: new Map(),
            };
            const agent: AgentLike = {
              id: session.id, session, ctx, options: {},
              model: { current: () => state.model ?? state.fallbackModel },
              inbox: { nextTurn: [], nextStep: [] },
              get status() { return state.running ? 'running' : 'idle'; },
              whenIdle: () => state.running ? new Promise<void>(resolve => state.idleWaiters.push(resolve)) : Promise.resolve(),
              cancel: () => { void workers.stopWorker(scope).catch(() => undefined); },
            };
            detachAgent = ctx.agents.enter(agent);
            ctx.sessions.announce(session);
            if (worktree) appendPluginRecord(session, bindings.worktreeProjectionEvent, { worktree });
            if (!direct) session.append('subagent/descriptor', snapshotSubagentDescriptor({ mode: 'continuable', provider: 'workpai-worker', label: metadata.workerName }));
            const history = bindings.createNativeWorkerHistory({
              session, model: agent.model.current, projectQueue: direct,
              publishAssistantStream: (frame: AssistantStreamFrame) => ctx.emit('agent/assistant-stream', { agent, frame }),
            });
            view = Object.assign(state, {
              agent, history,
              dispose() {
                if (state.timer) clearTimeout(state.timer);
                state.transcriptCache.clear();
                history.close();
                for (const resolve of state.idleWaiters.splice(0)) resolve();
                detachAgent?.();
                ctx.emit('agent/disposed', { agent });
                detachSession();
              },
            });
            views.set(sessionId, view);
          } catch (error) { detachAgent?.(); detachSession(); throw error; }
        }
      }
      const snapshot = await synchronize(view, taskId, signal);
      checkAccess();
      const assignment = taskId && snapshot.entries.find(row => row.type === 'user' && row.taskId === taskId);
      const anchor = messageId ? view.history.turnForMessage(messageId) : taskId && (view.history.turnForTask(taskId) ?? (assignment && { messageId: assignment.id }));
      return { sessionId, ...(anchor && { anchor }) };
    },
    async handleRequest(request) {
      const url = new URL(request.url);
      const sessionId = url.searchParams.get('sessionId');
      if (request.method === 'GET' && url.pathname === '/api/project-composer/knowledge') {
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
        try {
          const view = activeProjectView(sessionId ?? '');
          return Response.json({ libraries: workers.projectKnowledgeLibraries(view.scope.cwd) }, { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          if (!(error instanceof WorkerError)) throw error;
          return Response.json({ error: error.message }, { status: error.status });
        }
      }
      if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === SESSION_LOG_EXPORT_PATH
          && sessionId?.startsWith(bindings.projectClaudeSessionPrefix)) return exportProjectLog(request, url, sessionId);
      if (request.method !== 'POST') return;
      const method = url.pathname.slice('/api/'.length);
      if (method === 'session/events' || method === 'session/page') {
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return;
        const envelope = record(await request.clone().json().catch(() => undefined));
        const payload = record(envelope?.payload);
        const args = record(payload?.args);
        const inner = record(args?.request);
        const address = record(inner?.address);
        const id = address?.sessionId;
        if (envelope?.type !== 'client-request' || envelope.method !== method || address?.kind !== 'session'
            || typeof id !== 'string' || !id.startsWith(bindings.projectClaudeSessionPrefix)) return;
        const view = views.get(id);
        if (view) {
          if (!view.planReview) schedule(view);
          return;
        }
        const archived = new Set(archivedSessionIds(ctx));
        for (const workspace of ctx.workspaceRegistry?.list?.() ?? []) {
          const conversationId = workspace.sessionIds.find(candidate => !archived.has(candidate)
            && nativeId({ conversationId: candidate, workerId: bindings.projectWorkerId, cwd: workspace.path }, true, bindings) === id);
          if (!conversationId) continue;
          try {
            using shell = await ctx.sessionQuery.observeSession(conversationId, { signal: request.signal, projectionMode: 'none' });
            const scope = { conversationId, workerId: bindings.projectWorkerId, cwd: shell.header.cwd ?? workspace.path };
            if (bindings.isDirectProjectChat(shell) && nativeId(scope, true, bindings) === id) {
              await nativeConversations.prepare({ ...scope, direct: true, signal: request.signal });
            }
          } catch (error) {
            request.signal.throwIfAborted();
            ctx.logger.warn('Unable to restore project history for the native sidebar: %s', String(error));
          }
          break;
        }
        return;
      }
      if (method === uploadMethod && isWorkerId(sessionId, bindings)) {
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
        if (request.headers.get('content-type') !== 'application/octet-stream') return new Response(null, { status: 415 });
        try {
          const view = getView(sessionId);
          if (view.direct && archivedSessionIds(ctx).includes(view.scope.conversationId)) {
            throw new WorkerError('请先恢复归档会话。', 409);
          }
          if (view.direct && url.searchParams.has('mediaType')) return;
          const file = await ctx.attachments.saveFileStream({
            data: bindings.fileChunks(request), signal: request.signal, name: url.searchParams.get('name') ?? undefined,
          });
          const receiptId = randomUUID();
          view.uploads.set(receiptId, file);
          return Response.json({ ok: true, value: { receiptId, file } });
        } catch (error) {
          return Response.json({ ok: false, error: { code: 'subagent/attachment-invalid',
            message: error instanceof WorkerError ? error.message : '无法上传此文件。', details: { reason: 'WORKER_UPLOAD_FAILED' } } });
        }
      }
      const response = await handleWorkerRequest(request, method, {
        ctx: { commands: ctx.commands, fileUploads: ctx.fileUploads, sessionController: ctx.sessionController, sessions: ctx.sessions },
        workers: { validateWorkerModel: workers.validateWorkerModel, updateProjectQueue: workers.updateProjectQueue,
          createWorkerSession: workers.createWorkerSession, stopWorker: workers.stopWorker },
        resolveModel, projectClaudeSessionPrefix: bindings.projectClaudeSessionPrefix,
        isWorker: id => isWorkerId(id, bindings), requireActiveView, schedule,
        async isProjectSession(id, signal) {
          const current = ctx.sessions.get(SessionId(id));
          if (current) return bindings.isDirectProjectChat(current);
          if (!ctx.workspaceRegistry.list?.().some(workspace => workspace.sessionIds.includes(id))) return false;
          using shell = await ctx.sessionQuery.observeSession(id, { signal, projectionMode: 'none' });
          return bindings.isDirectProjectChat(shell);
        },
        setModel: (view, model) => {
          view.model = model;
          const selection = agentModel(model);
          if (selection) view.session.append('model/selection', selection);
        },
        submitPrompt,
      });
      return response;
    },
    async submitVoice(id, input) {
      const view = requireActiveView(id);
      if (view.direct && input.captureSignal && !input.captureSignal.aborted && bindings.captureVoiceScreen) {
        try { const png = await bindings.captureVoiceScreen(); input.signal?.throwIfAborted(); if (!input.captureSignal.aborted) input.imageAttachments = [await ctx.attachments.saveImage({ data: png, mediaType: 'image/png', name: `screen-${Date.now()}.png` })]; }
        catch (error) { if (!input.captureSignal.aborted) throw error; }
      }
      return workers.sendWorkerVoice({ ...view.scope, ...input, resolveModel });
    },
    verifyVoice(id) { if (isWorkerId(id, bindings)) requireActiveView(id); },
    async close() {
      controller.abort(); unsubscribe(); unsubscribeSettings?.();
      await Promise.all([...views.values()].flatMap(view => [view.tail, view.titleTask]));
      for (const view of views.values()) view.dispose(); views.clear();
    },
  };
  return nativeConversations;
}
