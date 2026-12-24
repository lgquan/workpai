import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { Session } from '@deepseek-ai/dsh-session';
import type { WorkerAccess } from './worker/access.js';
import { projectWorkerId } from './worker/worker-session.js';
import { isDirectProjectChat, publishProjectChat } from './project-chat.js';
// @ts-expect-error The local browser helper remains a neighboring JavaScript utility.
import { createLocalBrowser } from '../local-browser.mjs';
import { usablePath, contains } from './worker/workspace-path.js';
import type { Workspace } from './host-services.js';
import type { Selection } from './worker/service-task.js';

type Attachment = { type: string; text?: string; attachment?: unknown };
type WorkspaceRegistry = { list(): Workspace[]; get(id: string): Workspace | undefined; archivedSessionIds: readonly string[] };
type Agent = { session: Session; model: { current(): Selection | undefined; select(selection: Selection): void } };
type Context = {
  workspaceRegistry: WorkspaceRegistry;
  sessionController: {
    create(input: { workspaceId: string; sessionId: string }): Promise<{ sessionId: string }>;
    resolveAgent(id: string): Promise<{ agent: Agent } | { error: unknown }>;
    rename(input: { sessionId: string; title: string }): Promise<unknown>;
  };
  sessions: { flush(session: Session): Promise<boolean> };
};
type WorkspaceProjects = {
  register(input: { path: string; title: string; note: string }): Promise<Workspace>;
  createDelegatedChat(sessionId: string, check: () => void): Promise<Workspace>;
  isStandalone?(workspace: Workspace): boolean;
};
type Submitted = { duplicate?: boolean; [key: string]: unknown };
type Workers = {
  projectWorkerWorkspace(path: string): Workspace | undefined;
  projectRun(path: string, sessionId: string, id: string): unknown;
  delegateProjectMessage(input: Record<string, unknown>): Promise<Submitted>;
  stopProjectRun(input: Record<string, unknown>): Promise<unknown>;
  answerUserQuestions(input: Record<string, unknown>): Promise<unknown>;
  createWorkerSession(input: Record<string, unknown>): Promise<unknown>;
  steerProjectRun(input: Record<string, unknown>): Promise<Record<string, unknown>>;
};
type Models = { select(selection: Selection): Promise<unknown>; list(): Promise<readonly Selection[]> };
type DelegationOptions = {
  dataRoot: string; workspaceProjects: WorkspaceProjects; workers: Workers; models: Models;
  initializeProjectChat: (sessionId: string, directory?: string, workspaceId?: string) => Promise<boolean>;
  resolveModel: (conversationId: string) => Promise<Selection | undefined>;
};
type Request = {
  requestId: string; text: string; task?: string; confirmation?: string; selectedParent?: string; temporaryTitle?: string;
  content: readonly Attachment[]; signal: AbortSignal; voice?: boolean; check(): void;
  prepareFollowup?: (input: Record<string, string>) => Promise<void>;
};
type Input = {
  access?: WorkerAccess; model?: Selection; title: string; workspaceId?: string; directory?: string;
  temporary?: boolean; conversationId?: string; note: string;
};
type Run = { questions: readonly { id: string; requiresDesktop?: boolean }[]; resumable?: boolean; phase?: string };
type Source = { directory: string };

export function requestUuid(requestId: string, kind: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['marina', kind, requestId])).digest();
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  return bytes.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5');
}

function explicitAccess(text: string, mode: WorkerAccess | undefined): void {
  if (!mode) return;
  const labels: Record<WorkerAccess, RegExp> = {
    'full-access': /完全访问|完整访问|full[ -]access/iu,
    'workspace-write': /工作区(?:内)?可(?:写|修改)|workspace[ -]write/iu,
    'read-only': /只读|read[ -]only/iu,
  };
  const clauses = text.split(/[，,。；;\n]/u).filter(line => labels[mode].test(line));
  if (clauses.length !== 1 || /不|别|禁止|无需|取消|不要|是否|如果|吗|[?？]|\b(?:no|never|not|without|don't|if)\b/iu.test(clauses[0])
      || !/权限|设为|设置|启用|开启|授予|调成|改成|给.{0,5}访问|\b(?:set|enable|grant|use|with)\b/iu.test(clauses[0])) {
    throw new Error('请明确指定本项目权限，例如“权限设为完全访问”。');
  }
}

function namesLocation(text: string, path: string): boolean {
  const index = text.indexOf(path.toLowerCase());
  if (index < 0) return false;
  let end = index + path.length;
  if (text[end] === sep) end++;
  return end === text.length || /[\s，。下、,里中建创"'\\x60]/u.test(text[end] ?? '');
}

export function projectAttachments(content: readonly Attachment[]): { fileAttachments: unknown[]; imageAttachments: unknown[] } {
  const refs = (type: string) => content.filter(block => block.type === type).map(block => block.attachment);
  return { fileAttachments: refs('file'), imageAttachments: refs('image') };
}

export function createProjectDelegation(ctx: Context, { dataRoot, workspaceProjects, workers, models, initializeProjectChat, resolveModel }: DelegationOptions) {
  async function register({ directory, note }: Input, request: Request): Promise<Workspace> {
    if (!directory || !isAbsolute(directory) || !usablePath(directory) || directory.split(/[\\\\/]/u).includes('..')) throw new Error('请给出本机绝对目录。');
    const path = resolve(directory);
    const title = basename(path);
    const parent = dirname(path);
    const text = request.text.replaceAll('/', sep).toLowerCase();
    const selected = request.selectedParent;
    const parentConfirmed = selected ? !relative(selected, parent) : namesLocation(text, parent) || namesLocation(text, path);
    if (!title || !text.includes(title.toLowerCase()) || !parentConfirmed || contains(path, dataRoot) || contains(dataRoot, path)) {
      throw new Error('请在消息中给出项目名称和父目录，或完整项目目录。');
    }
    const existing = ctx.workspaceRegistry.list().find(row => !relative(row.path, path));
    if (existing) return existing;
    if (ctx.workspaceRegistry.list().some(row => row.title === title)) throw new Error('已有同名项目，请确认目录。');
    if (relative(parent, await realpath(parent))) throw new Error('请使用实际父目录。');
    request.check();
    try { await mkdir(path); }
    catch (error: unknown) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code !== 'EEXIST' || relative(path, await realpath(path))) throw new Error('无法创建项目目录，请核对实际路径。');
      if (!namesLocation(text, path)) throw new Error('目录已存在，请明确给出要使用的完整目录。');
    }
    request.check();
    return workspaceProjects.register({ path, title, note: note ?? '' });
  }

  async function delegate(input: Input, request: Request): Promise<Record<string, unknown>> {
    const { access, model, title } = input;
    const confirmation = request.confirmation ?? request.text;
    explicitAccess(confirmation, access);
    if (!request.task?.trim() || request.task.length > 16000) throw new Error('请提供不超过 16000 字的 Worker 任务。');
    if (model) await models.select(model);
    request.check();
    const sessionId = input.conversationId ?? 'session-' + requestUuid(request.requestId, 'session');
    const existing = input.workspaceId ? ctx.workspaceRegistry.get(input.workspaceId) : undefined;
    const target = input.workspaceId ? existing?.path : input.directory;
    if (!input.temporary && !target) throw new Error('请先确认项目路径。');
    if (access === 'full-access') {
      if (input.temporary) {
        if (!/临时会话|临时对话|temporary (chat|session)/iu.test(confirmation)) throw new Error('请在授权完全访问的消息中明确指定新建临时会话。');
      } else if (![existing?.title, target, target && basename(target), request.temporaryTitle]
        .some(name => name && confirmation.toLowerCase().includes(name.toLowerCase()))) {
        throw new Error('请在授权完全访问的消息中写明项目名称、临时会话标题或完整路径。');
      }
    }
    const workspace = input.temporary ? await workspaceProjects.createDelegatedChat(sessionId, request.check) : existing ?? await register(input, request);
    const temporary = Boolean(workspaceProjects.isStandalone?.(workspace));
    if (!input.temporary && !input.conversationId && temporary) throw new Error('请选择项目或指定现有临时会话。');
    if (!workers.projectWorkerWorkspace(workspace.path)) throw new Error('请先确认项目路径。');
    const workspaceId = workspace.id;
    const id = requestUuid(request.requestId, 'message');
    const registered = () => Boolean(ctx.workspaceRegistry.get(workspaceId)?.sessionIds.includes(sessionId));
    request.check();
    if (!input.temporary && !input.conversationId && !registered()) {
      const created = await ctx.sessionController.create({ workspaceId, sessionId });
      if (created.sessionId !== sessionId) throw new Error('创建项目会话失败。');
    }
    if (!registered() || ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) throw new Error('项目会话已失效。');
    if (!input.conversationId && !await initializeProjectChat(sessionId, undefined, workspaceId)) throw new Error('项目会话初始化失败。');
    const resolved = await ctx.sessionController.resolveAgent(sessionId);
    if ('error' in resolved) throw resolved.error;
    const { agent } = resolved;
    if (!isDirectProjectChat(agent.session) || relative(agent.session.header.cwd ?? '', workspace.path)) throw new Error('需要普通项目会话。');
    const previous = workers.projectRun(workspace.path, sessionId, id);
    if (!previous && !input.conversationId) await ctx.sessionController.rename({ sessionId, title });
    request.check();
    if (!previous && request.prepareFollowup) {
      await request.prepareFollowup({ workspaceId, conversationId: sessionId, directory: workspace.path, runId: id });
      request.check();
    }
    const submitted = await workers.delegateProjectMessage({ workspaceId, conversationId: sessionId, cwd: workspace.path,
      id, text: request.task, ...projectAttachments(request.content), access, model, resolveModel, signal: request.signal,
      checkAdmission: request.voice ? request.check : undefined });
    let modelSaved = true;
    if (model && !submitted.duplicate) {
      try { agent.model.select(model); modelSaved = await ctx.sessions.flush(agent.session); } catch { modelSaved = false; }
    }
    publishProjectChat(ctx as unknown as Parameters<typeof publishProjectChat>[0], agent, Date.now());
    return { ...submitted, workspaceId, conversationId: sessionId, directory: workspace.path, modelSaved,
      temporary, projectPermissionChanged: Boolean(!temporary && access && !submitted.duplicate) };
  }

  async function control(input: Record<string, unknown>, request: Request, run: Run, source: Source): Promise<Record<string, unknown>> {
    const workspaceId = String(input.workspaceId); const conversationId = String(input.conversationId); const runId = String(input.runId);
    const action = String(input.action); const questionId = typeof input.questionId === 'string' ? input.questionId : undefined;
    const answers = Array.isArray(input.answers) ? input.answers as { selected: readonly unknown[]; custom?: string }[] : undefined;
    request.check();
    const scope = { conversationId, cwd: source.directory, signal: request.signal };
    if (action === 'stop') { await workers.stopProjectRun({ ...scope, runId }); return { runId, action }; }
    if (action === 'answer') {
      const pending = run.questions.find(item => item.id === questionId);
      if (!pending || pending.requiresDesktop || !answers?.length || answers.some(row => !row.selected.length && !row.custom?.trim())) {
        throw new Error('请重新核对当前问题和用户答案，项目规则和操作审批请在桌面确认。');
      }
      await workers.answerUserQuestions({ ...scope, expectedRunId: runId, id: questionId, answers });
      return { runId, action };
    }
    const id = requestUuid(request.requestId, 'message');
    const checkAdmission = request.voice ? request.check : undefined;
    if (action === 'resume') {
      if (!run.resumable) throw new Error('该轮当前无法继续。');
      if (request.prepareFollowup) { await request.prepareFollowup({ workspaceId, conversationId, directory: source.directory, runId: id }); request.check(); }
      await workers.createWorkerSession({ ...scope, workerId: projectWorkerId, id, resumeFrom: runId,
        resumeLanguage: /\p{Script=Han}/u.test(request.text) ? 'zh' : 'en', fromProjectComposer: true, resolveModel,
        delegation: { workspaceId, checkAdmission } });
      return { runId: id, action };
    }
    if (run.phase === 'question' || run.phase === 'approval') throw new Error('请先处理正在等待的提问或审批。');
    const result = await workers.steerProjectRun({ ...scope, workspaceId, runId, id, text: request.text,
      ...projectAttachments(request.content), resolveModel, checkAdmission });
    return { ...result, action };
  }

  async function listModels(): Promise<readonly Selection[]> { return models.list(); }
  const browse = createLocalBrowser(dataRoot) as { readFile: unknown };
  return { delegate, control, models: listModels, browse, readFile: browse.readFile };
}
