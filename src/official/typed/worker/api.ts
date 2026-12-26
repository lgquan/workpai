import { extname } from 'node:path';
import { objectRecord } from './gateway-values.js';
import { WorkerError } from './errors.js';
import { systemSkills } from './system-skills.js';
import { isExternalSkillId } from './external-skills.js';
import { projectWorkerId } from './worker-session.js';

const apiRoot = '/api/worker';
const maxBodyBytes = 64 * 1024;
const markdownExtensions = new Set(['.md', '.markdown']);

type JsonObject = Record<string, unknown>;
type ProjectChatPredicate = (view: unknown) => boolean;

interface DisposableSession {
  header: { cwd: string };
  [Symbol.dispose](): void;
}

interface SessionQuery {
  observeSession(id: string, options: { projectionMode: 'none'; signal: AbortSignal }): Promise<DisposableSession>;
}

interface KnowledgeApi {
  list(): readonly JsonObject[];
  detail(id: string): unknown;
  saveLibrary(id: string | undefined, input: JsonObject): unknown;
  removeLibrary(id: string): void;
  document(libraryId: string, documentId: string): unknown;
  saveDocument(libraryId: string, documentId: string | undefined, input: JsonObject): unknown;
  removeDocument(libraryId: string, documentId: string): void;
  saveFolder(libraryId: string, folderId: string | undefined, input: JsonObject): unknown;
  removeFolder(libraryId: string, folderId: string): void;
}

interface RequestScope { conversationId: string; cwd: string; signal: AbortSignal }
type NativeRequest = RequestScope & { workerId: typeof projectWorkerId; taskId?: string; direct: true; preview: boolean };
type PlanAction = 'enter' | 'exit' | 'approve' | 'feedback' | 'cancel';
function isPlanAction(action: unknown): action is PlanAction {
  return typeof action === 'string' && ['enter', 'exit', 'approve', 'feedback', 'cancel'].includes(action);
}

export interface WorkerRequestService {
  knowledge?: KnowledgeApi;
  pruneKnowledgeProjects?(libraryId: string): unknown;
  marketSkills(): Promise<unknown>;
  externalSources?(): unknown;
  restoreExternalSkill?(id: string): Promise<unknown>;
  removeMarketSkill(id?: string): Promise<unknown>;
  setMarketSkill(enabled: boolean, id?: string, revision?: string): Promise<unknown>;
  marketSkillDetails(id?: string): Promise<unknown>;
  repairMarketSkill(): Promise<unknown>;
  snapshot(conversationId?: string, cwd?: string): Promise<{ projectWorker?: { id: string; access: string } } & JsonObject>;
  decideFileApproval(input: RequestScope & { id: string; decision?: unknown }): Promise<unknown>;
  answerUserQuestions(input: RequestScope & { id: string; answers?: unknown[]; cancel?: true }): Promise<unknown>;
  saveSessionWorker(conversationId: string, workerId: string, cwd: string, input: JsonObject, patch: boolean): Promise<unknown>;
  getTask(id: string): unknown;
  cancel(id: string): Promise<unknown>;
  changeProjectPlan(input: RequestScope & { action: PlanAction; reviewId?: unknown; feedback?: unknown }): Promise<unknown>;
  knowledgeProjects(libraryId: string): unknown;
  updateKnowledgeProjects(libraryId: string, projectIds: unknown): Promise<unknown>;
}

interface TaskChats {
  prepareProject(workspaceId: string, signal: AbortSignal): Promise<unknown>;
  clearProject(workspaceId: string): void;
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

async function readBody(request: Request, limit = maxBodyBytes): Promise<Buffer> {
  const reader = request.body?.getReader();
  if (!reader) throw new WorkerError('请求内容不能为空。');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new WorkerError('请求内容过长。', 413);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, bytes);
}

async function readJson(request: Request, limit?: number): Promise<JsonObject> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new WorkerError('请求需要使用 JSON 格式。', 415);
  }
  const body = await readBody(request, limit);
  let data: unknown;
  try { data = JSON.parse(body.toString('utf8')); }
  catch { throw new WorkerError('请求内容不是有效的 JSON。'); }
  const result = objectRecord(data);
  if (!result) throw new WorkerError('请求内容必须是对象。');
  return result;
}

async function knowledgeRequest(workers: WorkerRequestService, request: Request, pathname: string, searchParams: URLSearchParams, maxKnowledgeText: number) {
  const knowledge = workers.knowledge;
  if (!knowledge) return reply({ error: '找不到这个知识库入口。' }, 404);
  const { method, signal } = request;
  const base = apiRoot + '/knowledge';
  if (pathname === base) {
    if (method === 'GET') return reply({ libraries: knowledge.list() });
    if (method === 'POST') return reply(knowledge.saveLibrary(undefined, await readJson(request)), 201);
  }
  const route = /^\/api\/worker\/knowledge\/([\da-f-]{36})(?:\/(documents|folders|access|import)(?:\/([\da-f-]{36}))?)?$/u.exec(pathname);
  if (!route) return reply({ error: '找不到这个知识库入口。' }, 404);
  const [, libraryId, collection, documentId] = route;
  if (!collection) {
    if (method === 'GET') return reply(knowledge.detail(libraryId));
    if (method === 'PUT') return reply(knowledge.saveLibrary(libraryId, await readJson(request)));
    if (method === 'DELETE') {
      knowledge.removeLibrary(libraryId);
      await workers.pruneKnowledgeProjects?.(libraryId);
      return reply({ ok: true });
    }
  }
  if (collection === 'documents') {
    if (method === 'GET' && documentId) return reply(knowledge.document(libraryId, documentId));
    if ((method === 'POST' && !documentId) || (method === 'PUT' && documentId)) {
      const input = await readJson(request, maxKnowledgeText * 6 + 4096);
      signal.throwIfAborted();
      return reply(knowledge.saveDocument(libraryId, documentId, { title: input.title, text: input.text, folderId: input.folderId }), documentId ? 200 : 201);
    }
    if (method === 'DELETE' && documentId) {
      knowledge.removeDocument(libraryId, documentId);
      return reply({ ok: true });
    }
  }
  if (collection === 'folders') {
    if ((method === 'POST' && !documentId) || (method === 'PUT' && documentId)) {
      const input = await readJson(request);
      signal.throwIfAborted();
      return reply(knowledge.saveFolder(libraryId, documentId, input), documentId ? 200 : 201);
    }
    if (method === 'DELETE' && documentId) {
      knowledge.removeFolder(libraryId, documentId);
      return reply({ ok: true });
    }
  }
  if (collection === 'access' && !documentId) {
    if (method === 'GET') return reply({ projects: workers.knowledgeProjects(libraryId) });
    if (method === 'PUT') {
      const input = await readJson(request);
      signal.throwIfAborted();
      return reply(await workers.updateKnowledgeProjects(libraryId, input.projectIds));
    }
  }
  if (collection === 'import' && !documentId && method === 'POST') {
    const name = searchParams.get('name') ?? '';
    const extension = extname(name).toLowerCase();
    if (name.length > 255 || /[\\/\p{Cc}]/u.test(name) || !markdownExtensions.has(extension)) {
      throw new WorkerError('知识库仅支持导入 Markdown（.md 或 .markdown）。');
    }
    const bytes = request.body ? await readBody(request, maxKnowledgeText * 4 + 3) : new Uint8Array();
    signal.throwIfAborted();
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
    let text: string;
    try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw new WorkerError('无法读取 Markdown，请检查文件编码。'); }
    const title = name.slice(0, -extension.length).trim().slice(0, 160) || name.slice(0, 160);
    return reply(knowledge.saveDocument(libraryId, undefined, {
      title, text, source: name, folderId: searchParams.get('folderId'),
    }), 201);
  }
  return reply({ error: '不支持此知识库操作。' }, 405);
}

async function observeConversation(sessionQuery: SessionQuery, id: string, signal: AbortSignal): Promise<DisposableSession> {
  if (!/^[\da-z-]{1,256}$/iu.test(id)) throw new WorkerError('会话标识无效。');
  try {
    return await sessionQuery.observeSession(id, { projectionMode: 'none', signal });
  } catch (error) {
    if (objectRecord(error)?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw new WorkerError('找不到这个会话。', 404);
    throw error;
  }
}

async function conversationWorkspace(sessionQuery: SessionQuery, id: string, signal: AbortSignal) {
  using session = await observeConversation(sessionQuery, id, signal);
  return session.header.cwd;
}

export function bindWorkerApi(isDirectProjectChat: ProjectChatPredicate, maxKnowledgeText: number) {
  return async function handleWorkerRequest(
    workers: WorkerRequestService,
    request: Request,
    sessionQuery?: SessionQuery,
    prepareNative?: (input: NativeRequest) => Promise<unknown>,
    taskChats?: TaskChats,
    onUnexpectedError?: (error: unknown) => void,
  ): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const { method, headers } = request;
    if (headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return reply({ error: '请求来源无效。' }, 403);
    if (method !== 'GET' && headers.get('x-workpai-worker') !== '1') return reply({ error: '请求来源无效。' }, 403);
    let failureMessage = '暂时无法处理此请求，请重试。';
    try {
      if (workers.knowledge && (pathname === apiRoot + '/knowledge' || pathname.startsWith(apiRoot + '/knowledge/'))) {
        return await knowledgeRequest(workers, request, pathname, searchParams, maxKnowledgeText);
      }
      const skillResponse = (skills: unknown) => reply({ skills, externalSources: workers.externalSources?.() });
      if (pathname === apiRoot + '/skill-market/sources' && method === 'POST' && workers.restoreExternalSkill) {
        const input = await readJson(request);
        const { action, id } = input;
        if (Object.keys(input).length === 2 && action === 'restore' && typeof id === 'string' && isExternalSkillId(id)) {
          return skillResponse(await workers.restoreExternalSkill(id));
        }
        throw new WorkerError('请选择要恢复引用的外部技能。');
      }
      if (pathname === apiRoot + '/skill-market') {
        const id = searchParams.get('id') ?? undefined;
        if (method === 'GET') return reply({ skills: await workers.marketSkills(), systemSkills, externalSources: workers.externalSources?.() });
        if (method === 'DELETE') return skillResponse(await workers.removeMarketSkill(id));
        if (method === 'PUT') {
          const input = await readJson(request);
          if (id && isExternalSkillId(id) && input.enabled === true && Object.keys(input).length === 2
            && typeof input.revision === 'string' && /^[a-f0-9]{64}$/u.test(input.revision)) {
            return skillResponse(await workers.setMarketSkill(true, id, input.revision));
          }
          if (Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') throw new WorkerError('请选择技能的启用状态。');
          return skillResponse(await workers.setMarketSkill(input.enabled, id));
        }
      }
      if (pathname === apiRoot + '/skill-market/details' && method === 'GET') {
        return reply(await workers.marketSkillDetails(searchParams.get('id') ?? undefined));
      }
      if (pathname === apiRoot + '/skill-market/repair' && method === 'POST') {
        return skillResponse(await workers.repairMarketSkill());
      }
      if (pathname === apiRoot && method === 'GET') {
        const conversationId = searchParams.get('conversationId') || undefined;
        if (!conversationId || !sessionQuery) return reply(await workers.snapshot(conversationId));
        failureMessage = '暂时无法加载会话，请重试。';
        using history = await observeConversation(sessionQuery, conversationId, request.signal);
        let snapshot = await workers.snapshot(conversationId, history.header.cwd);
        const claudeSession = isDirectProjectChat(history);
        if (claudeSession) snapshot = { ...snapshot, claudeSession };
        if (claudeSession && snapshot.projectWorker) {
          snapshot = { ...snapshot, directWorker: true, projectWorkerId: snapshot.projectWorker.id,
            projectWorkerAccess: snapshot.projectWorker.access };
        }
        return reply(snapshot);
      }
      const projectAssistant = /^\/api\/worker\/projects\/([\da-z-]+)\/assistant\/native$/iu.exec(pathname);
      if (projectAssistant && taskChats && ['POST', 'DELETE'].includes(method)) {
        const workspaceId = projectAssistant[1];
        if (method === 'DELETE') {
          taskChats.clearProject(workspaceId);
          return reply({ cleared: true });
        }
        return reply(await taskChats.prepareProject(workspaceId, request.signal));
      }
      const approval = /^\/api\/worker\/approvals\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/u.exec(pathname);
      if (approval && method === 'POST' && sessionQuery) {
        const input = await readJson(request);
        if (Object.keys(input).some(key => key !== 'conversationId' && key !== 'decision') || typeof input.conversationId !== 'string') {
          throw new WorkerError('权限审批只接受会话标识和决定。');
        }
        const cwd = await conversationWorkspace(sessionQuery, input.conversationId, request.signal);
        return reply(await workers.decideFileApproval({ ...input, conversationId: input.conversationId, id: approval[1], cwd, signal: request.signal }));
      }
      const question = /^\/api\/worker\/questions\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/u.exec(pathname);
      if (question && method === 'POST' && sessionQuery) {
        const input = await readJson(request);
        if (typeof input.conversationId !== 'string'
            || Object.keys(input).some(key => key !== 'conversationId' && key !== 'answers' && key !== 'cancel')
            || (input.cancel !== undefined ? input.cancel !== true || input.answers !== undefined : !Array.isArray(input.answers))) {
          throw new WorkerError('请提交答案或取消提问。');
        }
        const cwd = await conversationWorkspace(sessionQuery, input.conversationId, request.signal);
        return reply(await workers.answerUserQuestions({ ...input, conversationId: input.conversationId, id: question[1], cwd, signal: request.signal }));
      }
      const worker = /^\/api\/worker\/conversations\/([\da-z-]+)\/workers\/workpai-project-worker\/native$/iu.exec(pathname);
      if (worker && sessionQuery && prepareNative && method === 'POST') {
        failureMessage = '暂时无法加载会话，请重试。';
        const conversationId = worker[1];
        using shell = await observeConversation(sessionQuery, conversationId, request.signal);
        if (!isDirectProjectChat(shell)) throw new WorkerError('找不到项目会话。', 404);
        const input = await readJson(request);
        const taskId = input.taskId;
        if (taskId !== undefined && (typeof taskId !== 'string' || !/^[\da-z-]{1,256}$/iu.test(taskId))) {
          throw new WorkerError('任务标识无效。');
        }
        return reply(await prepareNative({ conversationId, workerId: projectWorkerId, cwd: shell.header.cwd,
          taskId, signal: request.signal, direct: true, preview: taskId === undefined }));
      }
      const sessionWorker = /^\/api\/worker\/conversations\/([\da-z-]+)\/([\da-z-]+)$/iu.exec(pathname);
      const projectPlan = /^\/api\/worker\/conversations\/([\da-z-]+)\/plan$/iu.exec(pathname);
      if (projectPlan && method === 'POST' && sessionQuery) {
        const conversationId = projectPlan[1];
        using history = await observeConversation(sessionQuery, conversationId, request.signal);
        if (!isDirectProjectChat(history)) throw new WorkerError('请选择项目会话。', 404);
        const input = await readJson(request);
        if (!isPlanAction(input.action)
            || (['approve', 'feedback', 'cancel'].includes(input.action) && (typeof input.reviewId !== 'string' || input.reviewId.length > 256))) {
          throw new WorkerError('请选择有效的计划操作。');
        }
        await workers.changeProjectPlan({ action: input.action, reviewId: input.reviewId, feedback: input.feedback,
          conversationId, cwd: history.header.cwd, signal: request.signal });
        return reply({ accepted: true });
      }
      if (sessionWorker?.[2] === projectWorkerId && method === 'PATCH' && sessionQuery) {
        const [, conversationId, workerId] = sessionWorker;
        const cwd = await conversationWorkspace(sessionQuery, conversationId, request.signal);
        const input = await readJson(request);
        if (Object.keys(input).some(key => key !== 'model' && key !== 'access' && key !== 'reasoningEffort')) {
          throw new WorkerError('会话设置只支持模型、推理强度和文件权限。');
        }
        return reply({ override: await workers.saveSessionWorker(conversationId, workerId, cwd, input, true) });
      }
      const task = /^\/api\/worker\/tasks\/([\da-z-]+)$/u.exec(pathname);
      if (task && method === 'GET') return reply({ task: workers.getTask(task[1]) });
      const cancel = /^\/api\/worker\/tasks\/([\da-z-]+)\/cancel$/u.exec(pathname);
      if (cancel && method === 'POST') return reply({ task: await workers.cancel(cancel[1]) });
      return reply({ error: '找不到此功能入口。' }, 404);
    } catch (error) {
      if (error instanceof WorkerError) return reply({ error: error.message }, error.status);
      if (!request.signal.aborted) onUnexpectedError?.(error);
      return reply({ error: failureMessage }, 500);
    }
  };
}
