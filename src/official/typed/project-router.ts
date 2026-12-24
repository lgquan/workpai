import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockAssembler, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';
import type { ContentBlock, GenerateOptions, LlmRuntime } from '@deepseek-ai/dsh-llm';
import type { Workspace, DesktopContext } from './host-services.js';
import type { HistoryEvent, Observation, SessionSummary, SessionQuery } from './project-history.js';
import { fromRouter, type ToRouter } from './project-router-protocol.js';
import { WorkerError } from './worker/errors.js';
import { messageText, projectHistoryTool, publicEvent, readProjectHistory } from './project-history.js';
import { projectWorkerId } from './worker/worker-session.js';

export { projectRouterReply } from './project-history.js';
const mention = /^\s*@项目助手(?=$|[\s\p{P}])/u;
const childPath = fileURLToPath(new URL('../project-router-process.mjs', import.meta.url));
const maxRecentSessions = 6;
const maxMessagesPerSession = 9;
type Model = Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'>;
type Relay = Pick<LlmRuntime, 'stream'>;
type ProjectTask = {
  id: string; conversationId: string; title?: string; status: string; projectStage?: string;
  execution?: { stage?: string }; approval?: unknown; question?: unknown; progress?: string; updatedAt?: string;
};
interface Context {
  workspaceRegistry: DesktopContext['workspaceRegistry'];
  sessionController: { list(input: object, signal: AbortSignal): Promise<{ items: SessionSummary[] }> };
  sessionQuery: SessionQuery & {
    searchSessions?(input: {
      query: string; sessionFilters: { kind: 'id'; values: string[] }[];
      eventFilters: { kind: 'type'; values: string[] }[]; limit: number;
    }, options: { signal: AbortSignal }): Promise<{ items: { header: { id: string }; bestMatch: { seq: number } }[] }>;
  };
  agentDefaultModel: { currentSelection(): Model | undefined };
  llm: Relay;
}
interface Workers {
  projectWorkerWorkspace(cwd: string): Workspace | undefined;
  listTasks(conversationId: undefined, cwd: string): ProjectTask[];
  readWorkerSession(input: { conversationId: string; workerId: string; cwd: string; signal: AbortSignal }): Promise<{
    entries: { id: string; at: string; type: string; text?: string; partial?: boolean; inherited?: boolean; state?: string }[];
  }>;
}
interface Options {
  forkProcess?: typeof fork;
  readLedger?(workspaceId: string, scope: Set<string>, input: unknown): unknown;
  profilePrompt?(): string | undefined;
  reconcileSessionSummary?(item: SessionSummary): void;
}
type Activity =
  | { type: 'model'; round: number; active: boolean; reasoning: string }
  | { type: 'tool'; round: number; id: number; name: string; args: object; state: 'running' | 'failed' | 'completed'; text?: string };
interface Reporting {
  onUsage?(usage: NonNullable<BlockAssembler['usage']>): void;
  onActivity?(event: Activity): void;
}
type Answer = Reporting & {
  content?: unknown; question?: string; history?: readonly unknown[]; signal?: AbortSignal; voice?: boolean;
} & ({ workspaceId: string; conversationId?: string; cwd?: string } | { workspaceId?: undefined; conversationId: string; cwd: string });
type ReadHistory = (input: unknown, signal: AbortSignal) => Promise<unknown>;
type RelayOptions = Reporting & { nicknameContext?: string; readLedger?(input: unknown): unknown };
interface Operation extends RelayOptions, PromiseWithResolvers<string> {
  controller: AbortController; signal: AbortSignal; cancel(): void; model: Model; readHistory: ReadHistory; started?: boolean;
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { 'workpai-project-router': true }
}

function ledgerTool(ledgerReadSchema: z.ZodType) {
  return {
    name: 'read_project_ledger',
    description: '只读查询本项目任务表。overview: true 查在册统计和部分重点项，taskId 查现行方案，或按条件分页查找，每页 8 条。',
    parameters: z.toJSONSchema(ledgerReadSchema, { io: 'input' }),
  };
}

export function isProjectRouterMention(content: unknown) {
  return mention.test(messageText(content));
}

function safeText(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function sessionTranscript(observation: Pick<Observation, 'events' | 'inheritedEventCount'>, around?: number) {
  const { events, inheritedEventCount } = observation;
  const messages = [];
  for (let index = events.length - 1; index >= inheritedEventCount && messages.length < maxMessagesPerSession; index--) {
    const event = events[index];
    if (around !== undefined && Math.abs(event.seq - around) > 12) continue;
    for (const { speaker, text } of publicEvent(event).reverse()) {
      const excerpt = safeText(text, 950);
      if (excerpt && messages.length < maxMessagesPerSession) messages.push({ speaker, text: excerpt });
    }
  }
  return messages.reverse();
}

function describeTask(task: ProjectTask) {
  return { id: task.id, conversationId: task.conversationId, title: safeText(task.title, 180), status: task.status,
    stage: task.projectStage, execution: safeText(task.execution?.stage, 80),
    waitingFor: task.approval ? '权限审批' : task.question ? '用户答复' : undefined,
    progress: safeText(task.progress, 230), updatedAt: task.updatedAt };
}

export function createProjectRouter(
  ledgerReadSchema: z.ZodType, ctx: Context, workers: Workers, resolveModel: (id: string) => Promise<Model | undefined>, {
  forkProcess = fork, readLedger, profilePrompt = () => '', reconcileSessionSummary = () => {},
} : Options = {}) {
  const projectLedgerTool = ledgerTool(ledgerReadSchema);
  const projects = new Map<string, ReturnType<typeof startRouterProcess>>();
  const lifetime = new AbortController();
  const { workspaceRegistry, sessionQuery, llm } = ctx;

  async function listSessions(signal: AbortSignal) {
    const { items } = await ctx.sessionController.list({}, signal);
    for (const item of items) reconcileSessionSummary(item);
    return items;
  }

  function registeredWorkspace(conversationId: string | undefined, cwd: string | undefined) {
    if (!conversationId || typeof cwd !== 'string' || !isAbsolute(cwd) || workspaceRegistry.archivedSessionIds.includes(conversationId)) return;
    return workspaceRegistry.list().find(workspace => relative(workspace.path, cwd) === ''
      && workspace.sessionIds.includes(conversationId));
  }

  function availableConversations(workspace: Workspace) {
    return new Set(workspace.sessionIds);
  }

  async function readEvents(id: string, observation: Observation, signal: AbortSignal): Promise<readonly HistoryEvent[]> {
    const events = observation.events.slice(observation.inheritedEventCount);
    if (!events.some(event => event.type === 'plugin:workpai/project-chat' && typeof event.data === 'object'
        && event.data !== null && 'version' in event.data && event.data.version === 2)) return events;
    const { entries } = await workers.readWorkerSession({ conversationId: id, workerId: projectWorkerId,
      cwd: observation.header.cwd, signal });
    const originals: (HistoryEvent & { data: { source?: { kind: 'user' }; content?: { type: string; text: string }[];
      message?: { content: { type: string; text: string }[] } } })[] = [];
    for (const row of entries) {
      if (!row.text || row.partial || row.inherited) continue;
      const content = [{ type: 'text', text: row.text }];
      const metadata = { seq: originals.length + 1, time: Date.parse(row.at) };
      if (row.type === 'user' && row.state === 'accepted') {
        originals.push({ ...metadata, type: 'user/message', data: { source: { kind: 'user' }, content } });
      } else if (row.type === 'assistant') {
        const previous = originals.at(-1)?.data.message?.content;
        if (row.id.startsWith('result:') && messageText(previous) === row.text) continue;
        originals.push({ ...metadata, type: 'assistant/message', data: { message: { content } } });
      }
    }
    return originals;
  }

  async function collect(workspace: Workspace, conversationId: string | undefined, question: string, signal: AbortSignal) {
    const selectable = availableConversations(workspace);
    const candidates = new Map<string, number | undefined>(conversationId ? [[conversationId, undefined]] : []);
    if (selectable.size > 1 && sessionQuery.searchSessions) {
      try {
        const matches = await sessionQuery.searchSessions({ query: question.slice(0, 200),
          sessionFilters: [{ kind: 'id', values: [...selectable] }],
          eventFilters: [{ kind: 'type', values: ['user/message', 'assistant/message'] }], limit: 3 }, { signal });
        for (const match of matches.items) {
          const { id } = match.header;
          if (selectable.has(id) && !candidates.has(id)) candidates.set(id, match.bestMatch.seq);
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    for (const id of selectable) {
      if (candidates.size >= maxRecentSessions) break;
      if (!candidates.has(id)) candidates.set(id, undefined);
    }
    const conversations = [];
    for (const [id, around] of candidates) {
      signal.throwIfAborted();
      try {
        using observation = await sessionQuery.observeSession(id, { projectionMode: 'none', signal });
        const { header } = observation;
        if (header.origin === 'subagent' || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)
            || relative(workspace.path, header.cwd) !== '') {
          if (id === conversationId) throw new WorkerError('该会话不属于当前项目。', 403);
          continue;
        }
        const events = await readEvents(id, observation, signal);
        const messages = sessionTranscript({ events, inheritedEventCount: 0 }, around);
        if (messages.length > 0) conversations.push({ id, messages });
      } catch (error) {
        signal.throwIfAborted();
        if (id === conversationId) throw error;
      }
    }
    const tasks = workers.listTasks(undefined, workspace.path)
      .filter(task => selectable.has(task.conversationId) && typeof task.id === 'string')
      .sort((left, right) => Number(['queued', 'running'].includes(right.status)) - Number(['queued', 'running'].includes(left.status)))
      .slice(0, 10).map(describeTask);
    return { project: safeText(workspace.title, 200), currentConversationId: conversationId, question,
      conversations, tasks, partialHistory: candidates.size < selectable.size };
  }

  function closeRemovedProjects() {
    const closing = [];
    for (const [id, process] of projects) {
      if (!workspaceRegistry.get(id)) closing.push(process.close());
    }
    return Promise.all(closing);
  }

  function getProject(workspace: Workspace) {
    void closeRemovedProjects();
    const existing = projects.get(workspace.id);
    if (existing) return existing;
    const router = startRouterProcess(forkProcess, llm, projectLedgerTool, () => {
      if (projects.get(workspace.id) === router) projects.delete(workspace.id);
    });
    projects.set(workspace.id, router);
    return router;
  }

  return {
    readEvents,
    closeRemovedProjects,
    async answer({ conversationId, cwd, workspaceId, content, question: directQuestion, history, onUsage, onActivity,
      signal = lifetime.signal, voice = false }: Answer) {
      const text = messageText(content);
      const question = (directQuestion ?? text.replace(mention, '')).trim();
      if ((directQuestion === undefined && !mention.test(text)) || !question || question.length > 8_000) {
        throw new WorkerError('请输入 1 至 8000 字的问题。');
      }
      const sourceWorkspace = () => workspaceId === undefined ? registeredWorkspace(conversationId, cwd) : workspaceRegistry.get(workspaceId);
      const scope = sourceWorkspace();
      if (!scope) throw new WorkerError('请从未归档的项目会话使用 @项目助手。', 409);
      const directory = scope.path;
      if (workspaceId !== undefined && !workers.projectWorkerWorkspace(directory)) throw new WorkerError('工作区当前不可用。', 409);
      const requestSignal = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(90_000)]);
      const model = workspaceId === undefined ? await resolveModel(conversationId) : ctx.agentDefaultModel.currentSelection();
      requestSignal.throwIfAborted();
      if (!model?.provider || !model.model) throw new WorkerError('请先在当前会话选择模型。');
      const evidence = await collect(scope, conversationId, question, requestSignal);
      requestSignal.throwIfAborted();
      const currentScope = () => {
        const current = sourceWorkspace();
        if (current?.id !== scope.id || relative(current.path, directory) !== '') throw new WorkerError('项目会话已变更，请重新提交。', 409);
        return { cwd: directory, ids: availableConversations(current) };
      };
      const available = currentScope().ids;
      evidence.conversations = evidence.conversations.filter(({ id }) => available.has(id));
      evidence.tasks = evidence.tasks.filter(task => available.has(task.conversationId));
      return getProject(scope).answer({ ...evidence, ...(history?.length && { priorQuestions: history }), ...(voice && { voice: true }) },
        model, requestSignal, (args, signal) => readProjectHistory(sessionQuery, currentScope, conversationId, args, signal,
          { readEvents, listSessions }),
        { onUsage, onActivity, nicknameContext: profilePrompt(),
          readLedger: readLedger && (args => readLedger(scope.id, currentScope().ids, args)) });
    },
    async close() {
      lifetime.abort();
      await Promise.all([...projects.values()].map(project => project.close()));
    },
  };
}

function startRouterProcess(
  forkProcess: typeof fork, llm: Relay, projectLedgerTool: ReturnType<typeof ledgerTool>, release: () => void,
) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:SystemRoot|windir)$/iu.test(key)));
  const child = forkProcess(childPath, [], { execArgv: [], env, serialization: 'json',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const operations = new Map<string, Operation>();
  const closed = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.once('error', () => { if (!child.pid) resolve(); });
  }).then(release);
  let stopping = false;

  function finish(id: string, error: unknown, answer?: string) {
    const operation = operations.get(id);
    if (!operation) return;
    operations.delete(id);
    operation.signal.removeEventListener('abort', operation.cancel);
    operation.controller.abort();
    if (error) operation.reject(error);
    else if (answer !== undefined) operation.resolve(answer);
    else operation.reject(new WorkerError('项目助手已取消。', 499));
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    for (const id of operations.keys()) finish(id, new WorkerError('项目助手进程已停止，请重试。', 503));
    if (child.connected) child.disconnect();
  }

  function send(message: ToRouter) {
    if (stopping || !child.connected) return;
    child.send(message, error => { if (error) stop(); });
  }

  async function relayModel(id: string, system: string, prompt: string, operation: Operation) {
    const { provider, model, reasoningEffort } = operation.model;
    const { signal } = operation.controller;
    const messages: GenerateOptions['messages'] = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
    const tools = operation.readLedger ? [projectHistoryTool, projectLedgerTool] : [projectHistoryTool];
    const maxReadRounds = 4;
    try {
      for (let round = 0; round <= maxReadRounds; round++) {
        signal.throwIfAborted();
        const assembler = new BlockAssembler();
        const canRead = round < maxReadRounds;
        for await (const chunk of llm.stream({ provider, model, reasoningEffort, system, signal,
          purpose: 'workpai-project-router', maxTokens: 1800, messages: [...messages],
          ...(canRead && { tools }),
        })) {
          signal.throwIfAborted();
          assembler.push(chunk);
          if (operation.onActivity && (chunk.type === 'reasoning-delta'
              || (chunk.type === 'block-end' && chunk.block.type === 'reasoning'))) {
            operation.onActivity({ type: 'model', round, active: true, reasoning: reasoningText(assembler.blocks()) });
          }
        }
        if (assembler.usage) operation.onUsage?.(assembler.usage);
        signal.throwIfAborted();
        if (['error', 'aborted'].includes(assembler.finish.kind)) throw new Error('Router model request failed');
        const blocks = assembler.blocks();
        operation.onActivity?.({ type: 'model', round, active: false, reasoning: reasoningText(blocks) });
        const calls = blocks.filter(block => block.type === 'tool-call');
        if (calls.length === 0 || !canRead) {
          const answer = blocks.filter(block => block.type === 'text').map(block => block.text).join('');
          send({ type: 'result', id, answer: answer || (!canRead ? '我已查阅部分项目记录，现有资料还不足以确认这个问题。' : '') });
          return;
        }
        messages.push(assembler.message({ provider, model, replayState: assembler.replayState }));
        for (const [position, call] of calls.entries()) {
          signal.throwIfAborted();
          let args: unknown;
          try { args = JSON.parse(call.arguments); } catch {}
          const activity = { type: 'tool' as const, round, id: position, name: call.name,
            args: args && typeof args === 'object' && !Array.isArray(args) ? args : { arguments: call.arguments } };
          operation.onActivity?.({ ...activity, state: 'running' });
          let value;
          let isError = false;
          try {
            if (position >= 3) throw new WorkerError('本轮最多查阅三次，请在下一轮继续。');
            if (call.name === projectHistoryTool.name) value = await operation.readHistory(args, signal);
            else if (call.name === projectLedgerTool.name && operation.readLedger) value = await operation.readLedger(args);
            else throw new WorkerError('项目助手仅支持查阅当前项目的公开资料。');
          } catch (error) {
            signal.throwIfAborted();
            value = { error: error instanceof WorkerError ? error.message : '无法查阅项目记录，请检查参数后重试。' };
            isError = true;
          }
          signal.throwIfAborted();
          const text = JSON.stringify(value);
          operation.onActivity?.({ ...activity, text, state: isError ? 'failed' : 'completed' });
          messages.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text }], isError }));
        }
      }
    } catch {
      finish(id, new WorkerError('项目助手暂时无法查询，请重试。', 502));
      send({ type: 'cancel', id });
    }
  }

  child.on('disconnect', stop);
  child.on('error', stop);
  child.on('exit', stop);
  child.on('message', (raw: unknown) => {
    const parsed = fromRouter.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    const operation = operations.get(message.id);
    if (!operation) return;
    if (message.type === 'generate' && !operation.started) {
      operation.started = true;
      const system = [message.system, operation.nicknameContext].filter(Boolean).join('\n\n');
      void relayModel(message.id, system, message.prompt, operation);
    }
    if (message.type === 'result') {
      const answer = safeText(message.answer, 7000);
      finish(message.id, answer ? undefined : new WorkerError('项目助手没有返回可用答复，请重试。', 502), answer);
    }
  });

  return {
    async answer(evidence: Record<string, unknown>, model: Model, signal: AbortSignal, readHistory: ReadHistory,
      { onUsage, onActivity, nicknameContext, readLedger }: RelayOptions) {
      signal.throwIfAborted();
      if (stopping || !child.connected) throw new WorkerError('项目助手进程暂时不可用，请重试。', 503);
      const id = randomUUID();
      const result = Promise.withResolvers<string>();
      const controller = new AbortController();
      const cancel = () => {
        finish(id, signal.reason);
        send({ type: 'cancel', id });
      };
      operations.set(id, { ...result, controller, signal, cancel, model, readHistory, readLedger, onUsage, onActivity, nicknameContext });
      signal.addEventListener('abort', cancel, { once: true });
      send({ type: 'answer', id, evidence });
      return result.promise;
    },
    close() { stop(); return closed; },
  };
}

function reasoningText(blocks: readonly ContentBlock[]) {
  return blocks.filter(block => block.type === 'reasoning').map(block => block.text).join('');
}
