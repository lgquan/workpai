import { randomUUID } from 'node:crypto';
import type { ModelSelection, QueueAction, SessionSelectModelValue } from '@deepseek-ai/dsh-api-session-controller/types';
import { CommandDefinitionId, type CommandDescriptor } from '@deepseek-ai/dsh-commands';
import type { Session } from '@deepseek-ai/dsh-session';
import { WorkerError } from './errors.js';
import { objectRecord } from './gateway-values.js';

const promptMethod = 'subagents/prompt';
const stopMethod = 'subagents/interruptByUser';
const ordinaryPromptMethod = 'session/prompt';
const ordinaryCancelMethod = 'session/cancel';
const selectModelMethod = 'session/selectModel';
const updateQueueMethod = 'session/updateQueue';
const listCommandsMethod = 'commands/list';
const executeCommandMethod = 'commands/execute';
const projectPlanCommand = {
  definitionId: CommandDefinitionId('@deepseek-ai/dsh-plan-mode'),
  name: 'plan',
  description: 'Enter or leave plan mode',
  input: { hint: '[off|message]', attachments: true },
} satisfies CommandDescriptor;

type Scope = { conversationId: string; workerId: string; cwd: string };
type PromptMode = 'queue' | 'steer';
type ResolveModel = (id: string) => ModelSelection | undefined | Promise<ModelSelection | undefined>;

export interface WorkerRequestView {
  direct: boolean;
  agent: { session: Session };
  scope: Scope;
}

export interface WorkerRequestAdapters<View extends WorkerRequestView> {
  ctx: {
    commands: { list(agent: View['agent']): readonly CommandDescriptor[] };
    fileUploads: { retirePrompt(agent: View['agent'], requestId: string): void };
    sessionController: { selectModel(input: ModelSelection & { sessionId: string }): Promise<SessionSelectModelValue> };
    sessions: { get(id: string): Session | undefined; flush(session: Session): Promise<boolean> };
  };
  workers: {
    validateWorkerModel(selection: ModelSelection): Promise<void>;
    updateProjectQueue(input: Scope & { itemId: string; action: QueueAction }): Promise<unknown>;
    createWorkerSession(input: Scope & {
      id: string; resumeFrom: string; resumeLanguage?: string; fromProjectComposer: true;
      mode: 'queue'; resolveModel: ResolveModel; signal: AbortSignal;
    }): Promise<unknown>;
    stopWorker(scope: Scope): Promise<unknown>;
  };
  resolveModel: ResolveModel;
  projectClaudeSessionPrefix: string;
  isWorker(id: string): boolean;
  isProjectSession(id: string, signal: AbortSignal): Promise<boolean>;
  requireActiveView(id: string): View;
  schedule(view: View): void;
  setModel(view: View, model: ModelSelection): void;
  submitPrompt(view: View, content: unknown, requestId: string, signal: AbortSignal, mode?: PromptMode): Promise<void>;
}

type RpcResult = { ok: true; value: unknown } | {
  ok: false;
  error: { code: 'subagent/not-found' | 'gateway/bad-request'; message: string; details: Record<string, never> };
};

function rpcReply(rpcId: string, result: RpcResult) {
  return Response.json({ type: 'server-response', rpcId, result }, { headers: { 'cache-control': 'no-store' } });
}

function isModelSelection(input: Record<string, unknown>): input is Record<string, unknown> & ModelSelection {
  return typeof input.provider === 'string' && typeof input.model === 'string'
    && (input.reasoningEffort === undefined || typeof input.reasoningEffort === 'string');
}

function isQueueAction(action: unknown): action is QueueAction {
  const record = objectRecord(action);
  if (record?.kind === 'remove' || record?.kind === 'steer') return true;
  if (record?.kind !== 'edit') return false;
  if (!Array.isArray(record.content) || !record.content.every((part: unknown) => {
    const block = objectRecord(part);
    return block?.type === 'text' && typeof block.text === 'string';
  })) throw new WorkerError('只能编辑纯文字的排队消息。');
  return true;
}

export async function handleWorkerRequest<View extends WorkerRequestView>(
  request: Request, method: string, adapters: WorkerRequestAdapters<View>,
): Promise<Response | undefined> {
  const command = method === listCommandsMethod || method === executeCommandMethod;
  const subagent = method === promptMethod || method === stopMethod;
  if (!command && !subagent && ![ordinaryPromptMethod, ordinaryCancelMethod, selectModelMethod, updateQueueMethod].includes(method)) return;
  const envelope = objectRecord(await request.clone().json().catch(() => undefined));
  const args = objectRecord(objectRecord(envelope?.payload)?.args);
  if (!args) return;
  const input = command ? args : objectRecord(args.request ?? args);
  if (!input) return;
  const id = command ? args.agentId : subagent ? input.childSessionId : input.sessionId;
  if (typeof id !== 'string') return;
  const worker = adapters.isWorker(id);
  if (!worker && method !== selectModelMethod) return;
  if (command && !id.startsWith(adapters.projectClaudeSessionPrefix)) return;
  const line = args.line;
  if (method === executeCommandMethod && (typeof line !== 'string' || !/^\/plan(?:\s|$)/u.test(line))) return;
  if (envelope?.type !== 'client-request' || envelope.method !== method || typeof envelope.rpcId !== 'string') {
    return new Response('bad request', { status: 400 });
  }
  const { rpcId } = envelope;
  const accepted = (value: unknown) => rpcReply(rpcId, { ok: true, value });
  const { ctx, workers, requireActiveView, schedule, setModel, submitPrompt, resolveModel } = adapters;
  try {
    if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') throw new WorkerError('请求来源无效。', 403);
    if (method === selectModelMethod) {
      // The DSH picker may address either the transient Worker view or the original project session.
      if (!worker && !await adapters.isProjectSession(id, request.signal)) return;
      const view = worker ? requireActiveView(id) : undefined;
      if (view && !view.direct) throw new WorkerError('请在主会话选择模型。');
      if (!isModelSelection(input)) throw new Error('Invalid model selection.');
      const { provider, model, reasoningEffort } = input;
      const selection = { provider, model, ...(reasoningEffort !== undefined && { reasoningEffort }) };
      await workers.validateWorkerModel(selection);
      request.signal.throwIfAborted();
      if (!view) return; // Let DSH apply its usual selection and persistence to the original session.
      if (requireActiveView(id) !== view) throw new WorkerError('此会话入口已失效，请重新打开。', 404);
      const result = await ctx.sessionController.selectModel({ ...selection, sessionId: view.scope.conversationId });
      const parent = ctx.sessions.get(view.scope.conversationId);
      if (!parent || !await ctx.sessions.flush(parent)) throw new WorkerError('项目会话的模型选择尚未保存。', 503);
      setModel(view, result.selected);
      return accepted(result);
    }
    const view = requireActiveView(id);
    if (method === listCommandsMethod) {
      schedule(view);
      const commands = ctx.commands.list(view.agent).filter(command => command.name !== projectPlanCommand.name);
      return accepted([...commands, projectPlanCommand]);
    }
    if (method === executeCommandMethod) {
      if (!Array.isArray(args.submittedAttachments) || args.submittedAttachments.some((part: unknown) => {
        const type = objectRecord(part)?.type;
        return type !== 'file' && type !== 'image';
      })) throw new WorkerError('计划指令的附件无效。');
      const commandId = randomUUID();
      await submitPrompt(view, [...args.submittedAttachments, { type: 'text', text: line }], commandId, request.signal);
      return accepted({ commandId, result: { kind: 'success' } });
    }
    if (method === updateQueueMethod) {
      if (!view.direct) return;
      const { itemId, action } = input;
      if (typeof itemId !== 'string' || !itemId.startsWith('user:') || !isQueueAction(action)) {
        throw new WorkerError('项目会话按顺序处理排队消息。');
      }
      await workers.updateProjectQueue({ ...view.scope, itemId, action });
      if (action.kind === 'remove') ctx.fileUploads.retirePrompt(view.agent, itemId.slice('user:'.length));
      schedule(view);
      return accepted({ accepted: true });
    }
    if (method === promptMethod || method === ordinaryPromptMethod) {
      const mode = method === ordinaryPromptMethod ? input.mode : input.delivery;
      if (mode !== 'queue' && mode !== 'steer') throw new WorkerError('消息的发送方式无效。');
      const { content, requestId, resumeFrom, resumeLanguage } = input;
      if (typeof requestId !== 'string') throw new WorkerError('消息标识无效。');
      // The native Continue button submits an empty prompt. Only accept it for the displayed project turn.
      if (view.direct && method === ordinaryPromptMethod && mode === 'queue' && Array.isArray(content)
          && content.length === 0 && typeof resumeFrom === 'string') {
        await workers.createWorkerSession({ ...view.scope, id: requestId, resumeFrom,
          resumeLanguage: typeof resumeLanguage === 'string' ? resumeLanguage : undefined,
          fromProjectComposer: true, mode, resolveModel, signal: request.signal });
        schedule(view);
      } else {
        await submitPrompt(view, content, requestId, request.signal, mode);
      }
      return accepted(method === ordinaryPromptMethod ? { accepted: true } : { messageId: `user:${requestId.toLowerCase()}` });
    }
    await workers.stopWorker(view.scope);
    return accepted({ accepted: true });
  } catch (error) {
    return rpcReply(rpcId, { ok: false, error: {
      code: objectRecord(error)?.status === 404 ? 'subagent/not-found' : 'gateway/bad-request',
      message: error instanceof WorkerError ? error.message : '会话暂时无法完成此操作。',
      details: {},
    } });
  }
}
