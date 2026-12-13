import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { ZodError } from 'zod';
import { createProjectTasks } from './index.mjs';
import { workerChange } from './schema.mjs';
import { workspacePath } from '../../src/official/worker/workspace-path.mjs';

const run = promisify(execFile);
const prefix = '/api/workpai-project-tasks/';
const headers = { 'cache-control': 'no-store' };

export const name = 'workpai-project-tasks';
export const inject = ['sessionQuery', 'workPaiMemory'];

export function apply(ctx, { dataRoot, isProjectSession, worktreeDirectory }) {
  const { memory } = ctx.get('workPaiMemory');
  const ledger = createProjectTasks(dataRoot, {
    workspaceFor: memory.workspaceFor,
    async authorizeSession(conversationId, workspace, signal) {
      using observation = await ctx.sessionQuery.observeSession(conversationId, { projectionMode: 'none', signal });
      const { header, events, inheritedEventCount = 0 } = observation;
      return header.origin !== 'subagent' && typeof header.cwd === 'string' && isAbsolute(header.cwd)
        && relative(workspace.path, header.cwd) === '' && isProjectSession({ events: events.slice(inheritedEventCount) });
    },
    accessibleConversationIds: memory.accessibleConversationIds,
    async validateEvidence(item, { workspace, conversationId, signal }) {
      if (item.kind === 'link') return { ...item, url: new URL(item.url).href };
      if (item.kind === 'file') {
        const cwd = worktreeDirectory?.(conversationId, workspace.path) ?? workspace.path;
        const target = !win32.parse(item.path).root && await workspacePath(cwd, item.path, { directory: false });
        signal?.throwIfAborted();
        if (!target) throw Object.assign(new Error('找不到该会话工作目录下的产物文件，请填写有效的相对路径。'), { status: 422 });
        return { ...item, path: relative(cwd, target).split(sep).join('/') };
      }
      if (item.kind !== 'git') {
        if (!await memory.readOriginal(workspace.id, item.source, signal, conversationId)) {
          throw Object.assign(new Error('找不到当前会话可引用的原话。'), { status: 404 });
        }
        return item;
      }

      const hash = item.hash.toLowerCase();
      const cwd = worktreeDirectory?.(conversationId, workspace.path) ?? workspace.path;
      try {
        const { stdout } = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir',
          '--verify', hash + '^{commit}'], { cwd, windowsHide: true, timeout: 5000, signal });
        const [directory, resolved] = stdout.trim().split(/\r?\n/u);
        if (!isAbsolute(directory) || resolved !== hash) throw new Error('Unverified commit');
        const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
        return { ...item, hash, repository: createHash('sha256').update(key).digest('hex') };
      } catch {
        signal?.throwIfAborted();
        throw Object.assign(new Error('无法在当前工作区仓库核实该 Git 提交。'), { status: 422 });
      }
    },
  });
  ctx.effect(() => ledger.close);
  ctx.on('workpai/session-deleted', ledger.forgetConversation);
  ctx.provide('workPaiProjectTasks', {
    command: ledger.command,
    async openForWorker(conversationId, signal) {
      const { enabled, revision, workspaceId } = await ledger.command(conversationId, { action: 'status' }, { signal });
      return {
        read: ({ taskId, overview, ...filters }) => {
          if (overview && (taskId || Object.values(filters).some(value => value !== undefined))) {
            throw new Error('查看项目概览时，请单独传入 overview。');
          }
          const input = taskId ? { action: 'get', taskId } : overview ? { action: 'overview' }
            : { action: 'list', ...filters, sort: filters.overdue ? 'due' : 'updated', limit: 30 };
          return ledger.command(conversationId, input, { signal, workspaceId });
        },
        write: enabled ? (turn, raw) => {
          const input = workerChange.parse(raw);
          const { evidence, ...change } = input;
          const source = { conversationId, messageId: 'user:' + turn };
          const reference = item => item.kind === 'message' && item.source.conversationId === conversationId
            && item.source.messageId === source.messageId;
          const requestId = 'worker:' + createHash('sha256').update(JSON.stringify([turn, input])).digest('hex');
          return ledger.command(conversationId, { ...change, requestId, ...(evidence && {
            evidence: evidence.some(reference) ? evidence : [...evidence, { kind: 'message', source }],
          }) }, { actor: 'worker', workspaceId, turn, signal, enabledRevision: revision });
        } : undefined,
      };
    },
    async fetch(request, pathname) {
      if (pathname !== prefix + 'command') return;
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      if (request.headers.get('sec-fetch-site') === 'cross-site' || request.headers.get('x-workpai-project-tasks') !== '1') {
        return new Response(null, { status: 403 });
      }
      try {
        const { sessionId, ...input } = await request.json().catch(() => null) ?? {};
        return Response.json(await ledger.command(sessionId, input, { signal: request.signal }), { headers });
      } catch (error) {
        if (request.signal.aborted) return new Response(null, { status: 499 });
        const invalid = error instanceof ZodError;
        const status = invalid ? 400 : error.status ?? 500;
        if (status === 500) ctx.logger.warn('Project task request failed: %s', error.message);
        const message = invalid ? '请检查项目任务操作的参数。'
          : status === 500 ? '项目任务台账暂时不可用，请重试。' : error.message;
        return Response.json({ error: message }, { status, headers });
      }
    },
  });
}
