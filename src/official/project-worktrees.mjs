import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { adaptClientModule, replaceClientAnchors } from './client-module.mjs';
import { isDirectProjectChat } from './project-chat.mjs';
import { WorkerError } from './worker/errors.mjs';

const run = promisify(execFile);
const attachmentRef = z.looseObject({ attachmentId: z.string() });
const continuationSchema = z.object({ source: z.string(), rows: z.array(z.object({
  id: z.string(), at: z.string(), type: z.enum(['user', 'assistant']), text: z.string(),
  imageAttachments: z.array(attachmentRef).optional(), fileAttachments: z.array(attachmentRef).optional(),
})) });
const worktreeDomain = defineDomain({
  name: 'workpai_worktrees', version: 1,
  tables: { bindings: domainTable(z.object({ workspace: z.string(), directory: z.string().optional(), base: z.string().optional(),
    origin: z.string().optional(), continuation: continuationSchema.optional() })) },
});

export async function createProjectWorktrees(ctx, dataRoot) {
  const bindings = (await ctx.storageDomain.open(worktreeDomain)).table('bindings');
  const root = join(dataRoot, 'project-worktrees');

  function location(conversationId, workspace) {
    const binding = bindings.get(conversationId);
    if (!binding) return;
    if (relative(binding.workspace, workspace) !== '') throw new WorkerError('工作树会话的所属项目已变更。', 409);
    return binding.directory;
  }

  async function executionDirectory(conversationId, workspace) {
    const directory = location(conversationId, workspace);
    if (!directory) return workspace;
    const physical = await realpath(directory).catch(() => '');
    const marker = await lstat(join(directory, '.git')).catch(() => undefined);
    if (!physical || relative(directory, physical) !== '' || !marker?.isFile()) {
      throw new WorkerError('此会话的 Git 工作树已移动或移除。请先恢复工作树。', 409);
    }
    return physical;
  }

  const files = ctx.typert.lookups.get('workspaceFileScope');
  if (files) ctx.typert.lookups.configure('workspaceFileScope', async id => {
    const scope = await files.resolve(id);
    const binding = bindings.get(id);
    if (!scope || !binding?.directory) return scope;
    // A cold projection can still name the original project until its first resume.
    if (relative(binding.workspace, scope.workspaceRoot) && relative(binding.directory, scope.workspaceRoot)) return;
    const workspaceRoot = await executionDirectory(id, binding.workspace).catch(() => undefined);
    return workspaceRoot && { ...scope, workspaceRoot };
  });

  // DSH 0.3 ignores legacy directory changes. Restore only WorkPai's verified binding.
  async function ensureBoundDirectory(agent, signal) {
    const cwd = await executionDirectory(agent.id, agent.session.header.cwd);
    signal?.throwIfAborted();
    if (ctx.get('workingDirectory').get(agent.session) !== cwd) {
      agent.session.append('workspace-root/change', { cwd });
    }
    return cwd;
  }

  ctx.on('agent/created', async ({ agent, signal }) => {
    if (!bindings.get(agent.id)?.directory || !isDirectProjectChat(agent.session)) return;
    try {
      await ensureBoundDirectory(agent, signal);
    } catch (error) {
      // History remains readable if the worktree is gone. Directory access still fails below.
      if (!(error instanceof WorkerError)) throw error;
    }
  });
  ctx.on('working-directory/access', async ({ agent, path, signal }, next) => {
    if (!bindings.get(agent.id)?.directory) return next();
    if (path !== null) throw new WorkerError('这个会话使用固定的 Git 工作树。', 409);
    const cwd = await ensureBoundDirectory(agent, signal);
    if (await next() !== cwd) throw new WorkerError('此会话的 Git 工作树已移动或移除。请先恢复工作树。', 409);
    return cwd;
  });

  const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
  async function gitOutput(cwd, args, { index, encoding = 'utf8' } = {}) {
    const { stdout } = await run('git', ['-C', cwd, ...args], { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
      encoding, env: { ...gitEnvironment, LC_ALL: 'C', ...(index && { GIT_INDEX_FILE: index }) } });
    return stdout;
  }
  const git = async (cwd, ...args) => (await gitOutput(cwd, args)).trim();

  async function projectHead(cwd) {
    let top;
    try {
      top = await git(cwd, 'rev-parse', '--show-toplevel');
    } catch (error) {
      if (error.code === 'ENOENT') throw new WorkerError('请先安装 Git，再新建工作树会话。', 409);
      if (/not a git repository/u.test(String(error.stderr))) {
        throw new WorkerError('这个项目还没有 Git 仓库。可以先创建普通聊天分支。', 409);
      }
      throw new WorkerError('无法读取这个项目的 Git 仓库。', 409);
    }
    if (relative(cwd, await realpath(top)) !== '') throw new WorkerError('请在 Git 仓库根目录对应的项目中创建工作树。', 409);
    return git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}').catch(() => {
      throw new WorkerError('这个 Git 仓库还没有可用的提交。先完成首次提交，或创建普通聊天分支。', 409);
    });
  }

  async function continuationStatus(source, workspace) {
    const sourceDirectory = await executionDirectory(source, workspace);
    const head = await projectHead(workspace);
    const status = await git(workspace, 'status', '--porcelain', '--untracked-files=normal');
    return { head, dirty: Boolean(status), isolatedSource: sourceDirectory !== workspace };
  }

  async function snapshot(conversationId, workspace, scratch) {
    const directory = await executionDirectory(conversationId, workspace);
    const binding = bindings.get(conversationId);
    const id = basename(directory);
    const target = await git(workspace, 'symbolic-ref', '--short', 'HEAD').catch(() => undefined);
    if (!target) throw new WorkerError('请在原项目目录切换到目标分支后再应用。', 409);
    const targetHead = await git(workspace, 'rev-parse', 'HEAD');
    const targetKey = createHash('sha256').update(target).digest('hex').slice(0, 24);
    const checkpoint = `refs/workpai/applied/${id}/${targetKey}`;
    const applied = await git(workspace, 'rev-parse', '--verify', checkpoint).catch(() => undefined);
    const base = applied ?? binding.base ?? await git(workspace, 'merge-base', targetHead, `refs/heads/workpai/${id}`);
    const index = join(scratch, 'index');
    await gitOutput(directory, ['read-tree', 'HEAD'], { index });
    await gitOutput(directory, ['add', '-A', '--', '.'], { index });
    const tree = (await gitOutput(directory, ['write-tree'], { index })).trim();
    const raw = await git(directory, 'diff', '--raw', '--no-renames', base, tree);
    if (raw.split('\n').some(line => /^:(?:160000 \d{6}|\d{6} 160000) /u.test(line))) {
      throw new WorkerError('这份改动包含 Git 子模块指针，请在 Git 中单独合入。', 409);
    }
    const patch = await gitOutput(directory, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
      '--src-prefix=a/', '--dst-prefix=b/', base, tree, '--'], { encoding: 'buffer' });
    const token = createHash('sha256').update(JSON.stringify([target, targetHead, base, tree])).update(patch).digest('hex');
    return { patch, token, target, targetHead, tree, checkpoint };
  }

  async function review(conversationId, workspace, applyToken) {
    if (!location(conversationId, workspace)) throw new WorkerError('这条会话没有独立工作树。', 404);
    const scratch = await mkdtemp(join(root, '.review-'));
    try {
      const { patch, token, target, targetHead, tree, checkpoint } = await snapshot(conversationId, workspace, scratch);
      if (applyToken === undefined) {
        if (patch.length > 1024 * 1024) throw new WorkerError('改动超过界面能完整审阅的大小，请在 Git 中审阅并合入。', 409);
        return { token, target, diff: patch.toString('utf8') };
      }
      if (token !== applyToken) throw new WorkerError('工作树改动或项目分支已变化，请重新审阅。', 409);
      if (!patch.length) return { applied: false, target };
      const file = join(scratch, 'review.patch');
      await writeFile(file, patch);
      if (await git(workspace, 'rev-parse', 'HEAD') !== targetHead || await git(workspace, 'symbolic-ref', '--short', 'HEAD') !== target) {
        throw new WorkerError('项目分支已变化，请重新审阅。', 409);
      }
      try {
        await git(workspace, 'apply', '--check', '--whitespace=nowarn', '--', file);
      } catch (error) {
        // An interrupted request can leave the files applied before the checkpoint is recorded.
        const alreadyApplied = await git(workspace, 'apply', '--reverse', '--check', '--whitespace=nowarn', '--', file)
          .then(() => true, () => false);
        if (alreadyApplied) {
          await git(workspace, 'update-ref', checkpoint, tree);
          return { applied: true, target };
        }
        const paths = String(error.stderr ?? '').split(/\r?\n/u).filter(line => line.startsWith('error: ')).slice(0, 4);
        throw new WorkerError(['项目中已有与这份差异冲突的改动，已保留两边的文件。', ...paths].join('\n'), 409);
      }
      try {
        await git(workspace, 'apply', '--whitespace=nowarn', '--', file);
      } catch (error) {
        const paths = String(error.stderr ?? '').split(/\r?\n/u).filter(line => line.startsWith('error: ')).slice(0, 4);
        throw new WorkerError(['Git 未能应用差异，请重新审阅。', ...paths].join('\n'), 409);
      }
      await git(workspace, 'update-ref', checkpoint, tree);
      return { applied: true, target };
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(error => ctx.logger.warn('Could not clear Git review files: %s', error.message));
    }
  }

  async function registerBranch(workspaceId, sessionId, binding, enableProjectChat) {
    await bindings.put(sessionId, binding);
    const result = await ctx.sessionController.create({ sessionId, workspaceId });
    if (result.sessionId !== sessionId || !await enableProjectChat(sessionId, binding.directory)) {
      throw new WorkerError('无法初始化分支会话。', 503);
    }
    return { sessionId };
  }

  return {
    has: conversationId => Boolean(bindings.get(conversationId)?.directory),
    hasBinding: conversationId => Boolean(bindings.get(conversationId)),
    async forget(conversationId) {
      if (bindings.get(conversationId)) await bindings.delete(conversationId);
    },
    location,
    executionDirectory,
    review,
    origin: conversationId => bindings.get(conversationId)?.origin,
    continuation: conversationId => bindings.get(conversationId)?.continuation,
    continuationStatus,
    async canCreate(workspace) {
      const cwd = await realpath(workspace).catch(() => undefined);
      if (!cwd || relative(workspace, cwd) !== '') return false;
      return projectHead(cwd).then(() => true, () => false);
    },
    async branch(workspace, enableProjectChat, continuation, createTarget) {
      const { source } = continuation;
      await executionDirectory(source, workspace.path);
      const target = createTarget ? await createTarget() : workspace;
      const sourceBinding = createTarget ? undefined : bindings.get(source);
      const id = `session-${randomUUID()}`;
      try {
        const result = await registerBranch(target.id, id, {
          ...sourceBinding, workspace: target.path, continuation: continuationSchema.parse(continuation),
        }, enableProjectChat);
        return createTarget ? { ...result, standaloneId: target.id } : result;
      } catch (error) {
        if (!ctx.sessions.get(id)) await bindings.delete(id);
        throw error;
      }
    },
    async create(workspaceId, projectWorkspace, enableProjectChat, origin, continuation) {
      const workspace = projectWorkspace(ctx.workspaceRegistry.get(workspaceId)?.path);
      if (!workspace) throw new WorkerError('找不到该项目。', 404);
      const cwd = await realpath(workspace.path).catch(() => '');
      if (!cwd || relative(workspace.path, cwd) !== '') throw new WorkerError('项目目录已移动，请重新添加。', 409);
      const status = continuation && await continuationStatus(continuation.source, cwd);
      if (status && (status.head !== continuation.head || ((status.dirty || status.isolatedSource) && !continuation.acknowledged))) {
        throw new WorkerError('项目起始版本或工作目录状态已变化，请重新查看后再创建。', 409);
      }
      const head = status?.head ?? await projectHead(cwd);

      await mkdir(root, { recursive: true });
      const id = randomUUID();
      const sessionId = `session-${id}`;
      const branch = `workpai/${id}`;
      const directory = join(await realpath(root), id);
      await git(cwd, '-c', `core.hooksPath=${join(root, 'disabled-hooks')}`, 'worktree', 'add', '-b', branch, '--', directory, head)
        .catch(error => {
          ctx.logger.warn('Could not create Git worktree: %s', error.message);
          throw new WorkerError('无法创建 Git 工作树，请检查项目和应用数据目录。', 409);
        });
      try {
        return await registerBranch(workspaceId, sessionId, { workspace: cwd, directory, base: head, ...(origin && { origin }),
          ...(continuation && { continuation: continuationSchema.parse(continuation) }) }, enableProjectChat);
      } catch (error) {
        // Once DSH has created the session, retain its directory and any changes it may hold.
        if (!ctx.sessions.get(sessionId)) {
          await bindings.delete(sessionId).catch(failure => ctx.logger.warn('Could not clear worktree binding: %s', failure.message));
          try {
            await git(cwd, 'worktree', 'remove', '--', directory);
            await git(cwd, 'branch', '-d', '--', branch);
          } catch (failure) {
            ctx.logger.warn('Could not roll back the new Git worktree: %s', failure.message);
          }
        }
        throw error;
      }
    },
  };
}

export function worktreeFileSidebarAdapter(bundle) {
  const packageName = '@deepseek-ai/dsh-client-ui-sidebar-files';
  if (!bundle.includes(`${packageName}/client.js`)) return;
  // All three Files views share this selector. A worktree binding lives only
  // on the retained session. Let DSH resolve ordinary and loading sessions.
  const selector = 'function selectSessionDirectory(state,sessionId){return ';
  return source => adaptClientModule(source, packageName, module => replaceClientAnchors(module, [
    [selector, selector + "projectedString(state.projectionsBySession[sessionId]?.values,'workPaiWorktreeDirectory')??"],
  ], 'DSH file sidebar directory selector changed'));
}
