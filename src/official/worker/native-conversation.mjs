import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL, SESSION_LOG_EXPORT_PATH,
  serializeSessionLog, sessionLogExportDeps, sessionLogZipFilename, streamSessionLogZip,
} from '@deepseek-ai/dsh-session-log-export';
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent';
import { resolveFfmpeg } from 'voice/binaries';
import { captureScreen } from 'voice/capture';
import { prepareTransientSession } from './transient-session.mjs';
import { WorkerError } from './errors.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { appendConversationTitle, generateConversationTitle, initialConversationTitle } from './conversation-title.mjs';
import { workerPerformanceEvent } from './performance.mjs';
import { workerContextEvent } from './context-usage.mjs';
import { maxFileBytes } from './attachments.mjs';
import { workspaceWriteWaitEvent } from './workspace-writes.mjs';
import { isDirectProjectChat, publishProjectChat, worktreeProjectionEvent } from '../project-chat.mjs';
import { projectWorkerId, projectWorkerName } from './service.mjs';
import { projectClaudeSessionPrefix, workerSessionPrefix } from './native-composer.mjs';
import { readNativeSkill } from './native-skills.mjs';

const retryEvent = 'plugin:workpai/model-retry';
export const healthEvent = 'plugin:workpai/run-health';
const healthSchema = z.string().nullable();
export const runHealthProjection = {
  key: 'workPaiRunHealth', stateVersion: 1, stateSchema: healthSchema, init: () => null,
  apply(state, event) {
    if (event.type === 'turn/start' || event.type === 'turn/end') return null;
    return event.type === healthEvent ? event.data.code : state;
  },
  wire: { viewSchema: healthSchema, view: state => state, summary: false },
};

const retrySchema = z.enum(['retry', 'headers-timeout', 'idle-timeout', 'connection-failed', 'stream-interrupted', 'output-limit']).nullable();
export const modelRetryProjection = {
  key: 'workPaiModelRetry', stateVersion: 1, stateSchema: retrySchema, init: () => null,
  apply: (state, event) => event.type === retryEvent ? event.data.reason : state,
  wire: { viewSchema: retrySchema, view: state => state, summary: false },
};

const resumeEvent = 'plugin:workpai/project-resume';
const resumeSchema = z.string().nullable();
export const projectResumeProjection = {
  key: 'workPaiProjectResume', stateVersion: 1, stateSchema: resumeSchema, init: () => null,
  apply: (state, event) => event.type === resumeEvent ? event.data.taskId : state,
  wire: { viewSchema: resumeSchema, view: state => state, summary: false },
};

const promptMethod = 'subagents/prompt';
const stopMethod = 'subagents/interruptByUser';
const ordinaryPromptMethod = 'session/prompt';
const ordinaryCancelMethod = 'session/cancel';
const selectModelMethod = 'session/selectModel';
const updateQueueMethod = 'session/updateQueue';
const listCommandsMethod = 'commands/list';
const executeCommandMethod = 'commands/execute';
const projectPlanCommand = {
  definitionId: '@deepseek-ai/dsh-plan-mode',
  name: 'plan',
  description: 'Enter or leave plan mode',
  input: { hint: '[off|message]', attachments: true },
};
const uploadMethod = 'session/uploadFileBinary';
const nativeId = ({ conversationId, workerId, cwd }, direct) => (direct ? projectClaudeSessionPrefix : workerSessionPrefix)
  + createHash('sha256').update(JSON.stringify([conversationId, workerId, cwd])).digest('hex').slice(0, 32);
const isWorker = id => typeof id === 'string' && [workerSessionPrefix, projectClaudeSessionPrefix].some(prefix => id.startsWith(prefix));

function rpcReply(rpcId, result) {
  return Response.json({ type: 'server-response', rpcId, result }, { headers: { 'cache-control': 'no-store' } });
}

async function* fileChunks(request) {
  let bytes = 0;
  if (!request.body) throw new WorkerError('请选择要发送的文件。');
  for await (const chunk of request.body) {
    request.signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > maxFileBytes) throw new WorkerError('单个附件超过 24 MiB，请拆分后重新上传。');
    yield chunk;
  }
}

async function readPrompt(content, view, { attachments, fileUploads }) {
  if (!Array.isArray(content) || !content.length) throw new WorkerError('请输入消息或添加附件。');
  const text = [];
  const images = [];
  const files = [];
  const imageReceipts = new Set();
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') text.push(part.text);
    else if (part?.type === 'image' && typeof part.data === 'string' && typeof part.mediaType === 'string') images.push(part);
    else if (part?.type === 'file' && typeof part.receiptId === 'string') {
      const file = view.uploads.get(part.receiptId);
      if (file) files.push(file);
      else {
        const staged = view.direct && fileUploads.resolve(view.agent, part.receiptId);
        if (staged?.type !== 'image') throw new WorkerError('找不到当前会话的附件，请重新添加。');
        images.push(staged);
        imageReceipts.add(part.receiptId);
      }
    } else throw new WorkerError('消息包含无效的附件或格式。');
  }
  let admitted = [];
  if (images.length) {
    try { admitted = await attachments.admitPromptContent(images); }
    catch (error) {
      if (!attachments.isAttachmentError(error)) throw error;
      throw new WorkerError('图片无法上传，请检查格式和大小后重新添加。');
    }
  }
  return { imageReceipts: [...imageReceipts], text: text.join('\n'),
    ...(admitted.length && { imageAttachments: admitted.map(part => part.attachment) }),
    ...(files.length && { fileAttachments: files }),
  };
}

export function createNativeWorkerConversations(ctx, workers, resolveModel, worktrees, organizerModel = () => null) {
  const views = new Map();
  async function submitPrompt(view, content, requestId, signal, mode = 'queue') {
    const { imageReceipts, ...prompt } = await readPrompt(content, view, ctx);
    using binding = imageReceipts.length
      ? ctx.fileUploads.bindPrompt(view.agent, imageReceipts, requestId.toLowerCase())
      : undefined;
    await workers.createWorkerSession({ ...view.scope, id: requestId,
      ...prompt, ...(view.direct && { fromProjectComposer: true, mode }), resolveModel, signal });
    binding?.commit();
    schedule(view);
  }
  const controller = new AbortController();

  function synchronizePlanReview(view, review) {
    if (view.planReview?.id === review?.id) return;
    view.planReview?.lifetime.abort();
    view.planReview = undefined;
    if (!review) return;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, view.controller.signal, controller.signal]);
    const pending = { id: review.id, lifetime };
    view.planReview = pending;
    const approve = 'Approve plan';
    let decided = false;
    const ask = async () => {
      let action;
      try {
        const answer = await ctx.userQuestions.ask({
          agent: view.agent, signal, questions: [{
            id: 'plan-review', header: '计划审核', question: '审核本次方案',
            detail: review.markdown, options: [{ label: approve }],
            intent: { kind: 'plan-review', approve, ...(review.callId && { callId: review.callId }) },
          }],
        });
        const item = answer.answers.find(entry => entry.id === 'plan-review');
        if (item?.selected.length === 1 && item.selected[0] === approve && item.custom === undefined) action = 'approve';
      } catch (error) {
        if (signal.aborted) return;
        if (error.code === 'ASK_CANCELLED') action = 'revise';
        else if (error.code !== 'NO_PROVIDER') throw error;
      }
      if (action && !signal.aborted) {
        try {
          await workers.changeProjectPlan({ ...view.scope, action, reviewId: review.id, signal });
          decided = true;
        } catch (error) {
          if (signal.aborted) return;
          ctx.emit('api-session/error', view.agent.id, error instanceof WorkerError ? error.message : '暂时无法处理计划审核。');
          schedule(view);
        }
      }
    };
    void ask().catch(error => {
      if (!signal.aborted) ctx.logger.warn('Unable to present project plan review: %s', String(error));
    }).finally(() => {
      if (!decided && view.planReview === pending) view.planReview = undefined;
    });
  }

  function setModel(view, model) {
    if (!model?.provider || !model.model || (view.model?.provider === model.provider && view.model?.model === model.model
      && view.model?.reasoningEffort === model.reasoningEffort)) return;
    const { provider, model: name, reasoningEffort } = model;
    view.model = { provider, model: name, ...(reasoningEffort && { reasoningEffort }) };
    view.session.append('model/selection', view.model);
  }

  async function updateTitle(view, agent, fallback, prompt) {
    const { session } = agent;
    const signal = AbortSignal.any([controller.signal, view.controller.signal, AbortSignal.timeout(60_000)]);
    const isCurrent = expected => !signal.aborted && ctx.sessions.get(session.id) === session
      && !ctx.workspaceRegistry.archivedSessionIds.includes(session.id)
      && session.snapshotEvents().findLast(event => event.type === 'session/title')?.seq === expected.seq;
    if (!isCurrent(fallback)) return;
    const model = organizerModel() ?? view.agent.model.current();
    const result = await generateConversationTitle(ctx.llm, model, prompt, signal);
    // Compare event sequences so a manual rename to the same text still wins.
    if (!result || result === fallback.data.title || !isCurrent(fallback)) return;
    const accepted = appendConversationTitle(session, result);
    if (!await ctx.sessions.flush(session)) throw new Error('Could not persist conversation title');
    if (isCurrent(accepted)) publishProjectChat(ctx, agent, view.projectActivityAt);
  }

  async function publishProjectActivity(view, entries) {
    const conversationId = view.scope.conversationId;
    const isArchived = () => ctx.workspaceRegistry?.archivedSessionIds?.includes(conversationId);
    const isPrompt = row => row.type === 'user' && !row.inherited && row.state !== 'cancelled';
    const updatedAt = Date.parse(entries.findLast(row => isPrompt(row) || row.type === 'resume')?.at);
    if (isArchived() || view.disposed || updatedAt <= view.projectActivityAt) return;
    if (!Number.isFinite(updatedAt)) {
      // Only a transition from an empty chat may start a paid title request.
      view.awaitingFirstPrompt = true;
      return;
    }

    if (view.projectActivityAt === undefined) {
      const { agent } = await ctx.sessionController.resolveAgent(conversationId);
      const session = agent?.session;
      if (!session || isArchived() || view.disposed) return;
      const first = entries.find(isPrompt);
      let fallback;
      let prompt;
      if (first && !session.snapshotEvents().some(event => event.type === 'session/title')) {
        const initial = initialConversationTitle(first);
        fallback = appendConversationTitle(session, initial.title);
        if (view.awaitingFirstPrompt) prompt = initial.prompt;
      }
      if (!await ctx.sessions.flush(session)) throw new Error('项目会话标题尚未保存。');
      if (isArchived() || view.disposed) return;
      // The sidebar is keyed by the registered session, while Claude owns the actual turn.
      publishProjectChat(ctx, agent, updatedAt);
      if (prompt) {
        view.titleTask = updateTitle(view, agent, fallback, prompt).catch(error => {
          if (!controller.signal.aborted && !view.disposed) ctx.logger.warn('Conversation title unavailable: %s', error.name);
        });
      }
    }
    ctx.emit('api-session/activity', conversationId, updatedAt);
    view.projectActivityAt = updatedAt;
  }

  function schedule(view) {
    if (controller.signal.aborted || view.disposed) return;
    view.dirty = true;
    if (view.timer || view.refreshing) return;
    view.timer = setTimeout(() => {
      view.timer = undefined;
      view.dirty = false;
      view.refreshing = true;
      void synchronize(view).catch(error => {
        if (!(error instanceof WorkerError) && !controller.signal.aborted && !view.disposed) {
          ctx.logger.warn('Unable to refresh worker conversation: %s', String(error));
        }
      }).finally(() => {
        view.refreshing = false;
        if (view.dirty) schedule(view);
      });
    }, 100);
    view.timer.unref();
  }

  function synchronize(view, id, requestSignal) {
    const operation = view.tail.then(async () => {
      const signal = requestSignal
        ? AbortSignal.any([requestSignal, view.controller.signal, controller.signal])
        : AbortSignal.any([view.controller.signal, controller.signal]);
      signal.throwIfAborted();
      const snapshot = await workers.readWorkerSession({ ...view.scope, id, signal, transcriptCache: view.transcriptCache });
      const model = view.direct ? await resolveModel(view.scope.conversationId) : snapshot.model ?? view.fallbackModel;
      signal.throwIfAborted();
      setModel(view, model);
      const wasRunning = view.running;
      view.running = ['queued', 'running'].includes(snapshot.session?.status);
      if (wasRunning !== view.running) ctx.emit('agent/status', { agent: view.agent, status: view.agent.status });
      view.history.sync(snapshot);
      if (view.direct) {
        const archived = ctx.workspaceRegistry?.archivedSessionIds?.includes(view.scope.conversationId);
        synchronizePlanReview(view, archived ? undefined : snapshot.planReview);
        const resumeTaskId = snapshot.session?.resumeTaskId;
        if (resumeTaskId !== view.resumeTaskId) {
          view.resumeTaskId = resumeTaskId;
          appendPluginRecord(view.session, resumeEvent, { taskId: resumeTaskId ?? null });
        }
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
          appendPluginRecord(view.session, workspaceWriteWaitEvent, { waiting });
        }
        const newTasks = workers.listTasks(view.scope.conversationId, view.scope.cwd)
          .filter(task => task.projectWorker && !view.publishedTasks.has(task.id));
        if (newTasks.length) {
          const turnEndSequences = new Map(view.session.snapshotEvents()
            .filter(event => event.type === 'turn/end').map(event => [event.data.turn, event.seq]));
          for (const task of newTasks) {
            const anchor = view.history.turnForTask(task.id);
            if (!anchor) continue;
            const turnEndSeq = turnEndSequences.get(anchor.turn);
            appendPluginRecord(view.session, 'plugin:workpai-worker/task', {
              id: task.id, taskId: task.id, workerName: projectWorkerName, title: task.title, prompt: task.prompt,
              turn: anchor.turn, ...(Number.isFinite(turnEndSeq) && { anchorSeq: turnEndSeq + 0.2 }),
              projectWorker: true, direct: true,
            });
            view.publishedTasks.add(task.id);
          }
        }
        await publishProjectActivity(view, snapshot.entries).catch(error => {
          ctx.logger.warn('Unable to publish project conversation activity: %s', String(error));
        });
      }
      const context = snapshot.contextUsage;
      if (view.context?.usedTokens !== context?.usedTokens || view.context?.contextWindow !== context?.contextWindow
          || JSON.stringify(view.context?.breakdown) !== JSON.stringify(context?.breakdown)) {
        appendPluginRecord(view.session, workerContextEvent, { sample: context ?? null });
        view.context = context;
      }
      const performance = snapshot.performance;
      if (performance && Object.keys(performance).some(key => performance[key] !== view.performance?.[key])) {
        appendPluginRecord(view.session, workerPerformanceEvent, performance);
        view.performance = performance;
      }
      if (!view.running) for (const resolve of view.idleWaiters.splice(0)) resolve();
      return snapshot;
    });
    view.tail = operation.then(() => {}, () => {});
    return operation;
  }

  const unsubscribe = workers.onWorkerChanged((conversationId, workerId) => {
    for (const view of views.values()) {
      if (view.scope.conversationId === conversationId && view.scope.workerId === workerId) schedule(view);
    }
  });

  function getView(id) {
    const view = views.get(id);
    if (!view) throw new WorkerError('此会话入口已失效，请重新打开。', 404);
    return view;
  }

  function requireActiveView(id) {
    const view = getView(id);
    if (ctx.workspaceRegistry?.archivedSessionIds?.includes(view.scope.conversationId)) throw new WorkerError('请先恢复归档会话。', 409);
    return view;
  }

  function activeProjectView(id) {
    const view = views.get(id);
    if (!view?.direct || ctx.workspaceRegistry.archivedSessionIds.includes(view.scope.conversationId)) {
      throw new WorkerError('请重新打开当前项目会话。', 404);
    }
    return view;
  }

  function readAloudConversation(id) {
    return activeProjectView(id).scope.conversationId;
  }

  async function exportProjectLog(request, url, id) {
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
        'content-disposition': `attachment; filename="${sessionLogZipFilename(id)}"`,
        'cache-control': 'no-store',
      };
      if (request.method === 'HEAD') return new Response(null, { headers });
      // Claude events are projected into a live DSH session without a persisted
      // DSH log or a separate DSH lineage for its subagents.
      const log = serializeSessionLog(view.session.header, view.session.snapshotEvents());
      const body = streamSessionLogZip(sessionLogExportDeps(ctx), log, id, false,
        DEFAULT_SESSION_LOG_COMPRESSION_LEVEL, request.signal);
      return new Response(body, { headers });
    } catch {
      request.signal.throwIfAborted();
      return new Response('session log export failed to read the project conversation', { status: 500 });
    }
  }

  const nativeConversations = {
    readProjectSkill(scope, cwd, name, signal, options) {
      const view = views.get(nativeId(scope, true));
      if (view && ctx.commands?.list(view.agent).some(command => command.name === name)) return;
      return readNativeSkill(ctx, view?.agent, cwd, name, signal, options);
    },
    readAloudConversation,
    readAloudMessage(sessionId, messageId) {
      readAloudConversation(sessionId);
      const event = getView(sessionId).session.snapshotEvents().findLast(event => event.type === 'assistant/message'
        && !event.data.interrupted && event.data.message.id === messageId);
      return event?.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '';
    },
    isWorker,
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
        views.delete(id);
        view.disposed = true;
        view.controller.abort();
        clearTimeout(view.timer);
        await Promise.all([view.tail, view.titleTask]);
        view.dispose();
      }
    },
    async prepare({ conversationId, workerId, cwd, taskId, messageId, signal, direct = false, preview = false }) {
      if (isWorker(conversationId)) throw new WorkerError('请从侧栏重新打开原会话。', 404);
      // History and verified memory links can open the archived main chat for reading.
      const checkAccess = () => {
        if (preview && direct && taskId === undefined) return;
        if (ctx.workspaceRegistry?.archivedSessionIds?.includes(conversationId)) throw new WorkerError('请先恢复归档会话。', 409);
      };
      checkAccess();
      const scope = { conversationId, workerId, cwd };
      const sessionId = nativeId(scope, direct);
      let view = views.get(sessionId);
      if (!view) {
        const metadata = await workers.readWorkerSession({ ...scope, id: taskId, signal, metadataOnly: true });
        const fallbackModel = metadata.model ?? await resolveModel(conversationId);
        signal?.throwIfAborted();
        checkAccess();
        view = views.get(sessionId);
        if (!view) {
          const worktree = direct && worktrees?.location(conversationId, cwd);
          const session = prepareTransientSession(ctx, sessionId, {
            meta: direct ? { cwd: worktree || cwd }
              : { cwd, origin: 'subagent', parentSession: conversationId, delegationDepth: 1 },
          });
          const detachSession = ctx.sessions.enter(session);
          let detachAgent;
          try {
            view = { scope, session, fallbackModel, direct, publishedTasks: new Set(), uploads: new Map(),
              tail: Promise.resolve(), running: false, idleWaiters: [], controller: new AbortController(),
              transcriptCache: new Map() };
            const agent = {
              id: sessionId, session, ctx, options: {},
              model: { current: () => view.model ?? view.fallbackModel },
              inbox: { nextTurn: [], nextStep: [] },
              get status() { return view.running ? 'running' : 'idle'; },
              whenIdle: () => view.running ? new Promise(resolve => view.idleWaiters.push(resolve)) : Promise.resolve(),
              cancel: () => { void workers.stopWorker(scope).catch(() => {}); },
            };
            view.agent = agent;
            detachAgent = ctx.agents.enter(agent);
            ctx.sessions.announce(session);
            if (worktree) appendPluginRecord(session, worktreeProjectionEvent, { worktree });
            if (!direct) session.append('subagent/descriptor', snapshotSubagentDescriptor({
              mode: 'continuable', provider: 'workpai-worker', label: metadata.workerName,
            }));
            view.history = createNativeWorkerHistory({
              session, model: () => agent.model.current(), projectQueue: direct,
              publishAssistantStream: frame => ctx.emit('agent/assistant-stream', { agent, frame }),
            });
            view.dispose = () => {
              clearTimeout(view.timer);
              view.transcriptCache.clear();
              view.history.close();
              for (const resolve of view.idleWaiters.splice(0)) resolve();
              detachAgent();
              ctx.emit('agent/disposed', { agent });
              detachSession();
            };
            views.set(sessionId, view);
          } catch (error) {
            detachAgent?.();
            detachSession();
            throw error;
          }
        }
      }
      const snapshot = await synchronize(view, taskId, signal);
      checkAccess();
      const assignment = taskId && snapshot.entries.find(row => row.type === 'user' && row.taskId === taskId);
      const anchor = messageId ? view.history.turnForMessage(messageId)
        : taskId && (view.history.turnForTask(taskId) ?? (assignment && { messageId: assignment.id }));
      return { sessionId, ...(anchor && { anchor }) };
    },
    async handleRequest(request) {
      const url = new URL(request.url);
      const sessionId = url.searchParams.get('sessionId');
      if (request.method === 'GET' && url.pathname === '/api/project-composer/knowledge') {
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
        try {
          const view = activeProjectView(sessionId);
          return Response.json({ libraries: workers.projectKnowledgeLibraries(view.scope.cwd) }, { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          if (!(error instanceof WorkerError)) throw error;
          return Response.json({ error: error.message }, { status: error.status });
        }
      }
      if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === SESSION_LOG_EXPORT_PATH
          && sessionId?.startsWith(projectClaudeSessionPrefix)) {
        return exportProjectLog(request, url, sessionId);
      }
      if (request.method !== 'POST') return;
      const method = url.pathname.slice('/api/'.length);
      if (method === 'session/events' || method === 'session/page') {
        // Restored plan tabs can request their source before the chat mounts.
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return;
        const envelope = await request.clone().json().catch(() => undefined);
        const address = envelope?.payload?.args?.request?.address;
        const id = address?.sessionId;
        if (envelope?.type !== 'client-request' || envelope.method !== method || address?.kind !== 'session'
            || typeof id !== 'string' || !id.startsWith(projectClaudeSessionPrefix)) return;
        const view = views.get(id);
        if (view) {
          if (!view.planReview) schedule(view);
          return;
        }
        const archived = new Set(ctx.workspaceRegistry.archivedSessionIds);
        for (const workspace of ctx.workspaceRegistry.list()) {
          const conversationId = workspace.sessionIds.find(sessionId => !archived.has(sessionId)
            && nativeId({ conversationId: sessionId, workerId: projectWorkerId, cwd: workspace.path }, true) === id);
          if (!conversationId) continue;
          try {
            using shell = await ctx.sessionQuery.observeSession(conversationId, { signal: request.signal, projectionMode: 'none' });
            const scope = { conversationId, workerId: projectWorkerId, cwd: shell.header.cwd };
            if (isDirectProjectChat(shell) && nativeId(scope, true) === id) {
              await nativeConversations.prepare({ ...scope, direct: true, signal: request.signal });
            }
          } catch (error) {
            request.signal.throwIfAborted();
            ctx.logger.warn('Unable to restore project history for the native sidebar: %s', String(error));
          }
          break;
        }
        return; // DSH serves the requested history page.
      }
      if (method === uploadMethod && isWorker(sessionId)) {
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
        if (request.headers.get('content-type') !== 'application/octet-stream') return new Response(null, { status: 415 });
        try {
          const view = getView(sessionId);
          if (view.direct && ctx.workspaceRegistry?.archivedSessionIds?.includes(view.scope.conversationId)) {
            throw new WorkerError('请先恢复归档会话。', 409);
          }
          // DSH already stages image receipts for the live project projection.
          if (view.direct && url.searchParams.has('mediaType')) return;
          const file = await ctx.attachments.saveFileStream({
            data: fileChunks(request), signal: request.signal, name: url.searchParams.get('name') ?? undefined,
          });
          const receiptId = randomUUID();
          view.uploads.set(receiptId, file);
          return Response.json({ ok: true, value: { receiptId, file } });
        } catch (error) {
          return Response.json({ ok: false, error: { code: 'subagent/attachment-invalid',
            message: error instanceof WorkerError ? error.message : '无法上传此文件。', details: { reason: 'WORKER_UPLOAD_FAILED' } } });
        }
      }
      const command = method === listCommandsMethod || method === executeCommandMethod;
      if (!command && ![promptMethod, stopMethod, ordinaryPromptMethod, ordinaryCancelMethod, selectModelMethod, updateQueueMethod].includes(method)) return;
      const envelope = await request.clone().json().catch(() => undefined);
      const args = envelope?.payload?.args;
      const input = args?.request ?? args;
      const id = command ? args?.agentId : [promptMethod, stopMethod].includes(method) ? input?.childSessionId : input?.sessionId;
      if (!isWorker(id)) return;
      if (command && !id.startsWith(projectClaudeSessionPrefix)) return;
      if (method === executeCommandMethod && (typeof args.line !== 'string' || !/^\/plan(?:\s|$)/u.test(args.line))) return;
      if (envelope.type !== 'client-request' || envelope.method !== method || typeof envelope.rpcId !== 'string') {
        return new Response('bad request', { status: 400 });
      }
      const accepted = value => rpcReply(envelope.rpcId, { ok: true, value });
      try {
        if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') throw new WorkerError('请求来源无效。', 403);
        const view = requireActiveView(id);
        if (method === listCommandsMethod) {
          schedule(view);
          const commands = ctx.commands.list(view.agent).filter(command => command.name !== projectPlanCommand.name);
          return accepted([...commands, projectPlanCommand]);
        }
        if (method === executeCommandMethod) {
          if (!Array.isArray(args.submittedAttachments) || args.submittedAttachments.some(part => !['file', 'image'].includes(part?.type))) {
            throw new WorkerError('计划指令的附件无效。');
          }
          const commandId = randomUUID();
          await submitPrompt(view, [...args.submittedAttachments, { type: 'text', text: args.line }], commandId, request.signal);
          return accepted({ commandId, result: { kind: 'success' } });
        }
        if (method === selectModelMethod) {
          if (!view.direct) throw new WorkerError('请在主会话选择模型。');
          const result = await ctx.sessionController.selectModel({ ...input, sessionId: view.scope.conversationId });
          const parent = ctx.sessions.get(view.scope.conversationId);
          if (!parent || !await ctx.sessions.flush(parent)) throw new WorkerError('项目会话的模型选择尚未保存。', 503);
          setModel(view, result.selected);
          return accepted(result);
        }
        if (method === updateQueueMethod) {
          if (!view.direct) return;
          await workers.updateProjectQueue({ ...view.scope, itemId: input.itemId, action: input.action });
          if (input.action.kind === 'remove') ctx.fileUploads.retirePrompt(view.agent, input.itemId.slice('user:'.length));
          schedule(view);
          return accepted({ accepted: true });
        }
        if (method === promptMethod || method === ordinaryPromptMethod) {
          const mode = method === ordinaryPromptMethod ? input.mode : input.delivery;
          if (mode !== 'queue' && mode !== 'steer') throw new WorkerError('消息的发送方式无效。');
          // The native Continue button submits an empty prompt. Only accept it for the displayed project turn.
          if (view.direct && method === ordinaryPromptMethod && mode === 'queue' && Array.isArray(input.content)
              && input.content.length === 0 && typeof input.resumeFrom === 'string') {
            await workers.createWorkerSession({ ...view.scope, id: input.requestId, resumeFrom: input.resumeFrom,
              resumeLanguage: input.resumeLanguage, fromProjectComposer: true,
              mode, resolveModel, signal: request.signal });
            schedule(view);
          } else {
            await submitPrompt(view, input.content, input.requestId, request.signal, mode);
          }
          return accepted(method === ordinaryPromptMethod ? { accepted: true } : { messageId: `user:${input.requestId.toLowerCase()}` });
        }
        await workers.stopWorker(view.scope);
        return accepted({ accepted: true });
      } catch (error) {
        return rpcReply(envelope.rpcId, { ok: false, error: {
          code: error.status === 404 ? 'subagent/not-found' : 'gateway/bad-request',
          message: error instanceof WorkerError ? error.message : '会话暂时无法完成此操作。',
          details: {},
        } });
      }
    },
    async submitVoice(id, { captureSignal, ...input }) {
      const view = requireActiveView(id);
      if (view.direct && captureSignal && !captureSignal.aborted) {
        try {
          const png = await captureScreen(resolveFfmpeg().path, { maxWidth: null });
          input.signal?.throwIfAborted();
          if (!captureSignal.aborted) {
            const attachment = await ctx.attachments.saveImage({ data: png, mediaType: 'image/png', name: `screen-${Date.now()}.png` });
            if (!captureSignal.aborted) input.imageAttachments = [attachment];
          }
        } catch (error) {
          if (!captureSignal.aborted) throw error;
        }
      }
      return workers.sendWorkerVoice({ ...view.scope, ...input, resolveModel });
    },
    verifyVoice(id) {
      if (isWorker(id)) requireActiveView(id);
    },
    async close() {
      controller.abort();
      unsubscribe();
      await Promise.all([...views.values()].flatMap(view => [view.tail, view.titleTask]));
      for (const view of views.values()) view.dispose();
      views.clear();
    },
  };
  return nativeConversations;
}
