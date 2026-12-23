import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { parsePatch } from '@deepseek-ai/dsh-fs-patch';
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope';
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import * as fileTools from '@deepseek-ai/dsh-tool-fs';
import { prepareTransientSession } from './transient-session.mjs';
import { workspacePath } from './workspace-path.mjs';

export async function createWorkerWorkspaceTools(ctx) {
  const key = {};
  const scope = createScope(ctx, key);
  try {
    await scope.ctx.plugin(fileTools, { read: false, readImage: false, write: false, edit: false, applyPatch: true });
    await scope.ctx.plugin(nativeRegistry, { allow: ['apply_patch'] });

    async function applyPatch({ workspace, input, signal, beforeMutation }) {
      if (!ctx.fs.sandboxMode || ctx.fs.sandboxMode === 'danger-full-access' || !ctx.sandboxPolicy) {
        throw new Error('DSH 文件沙箱不可用。');
      }
      if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
      const operations = parsePatch(input);
      const paths = new Map();
      for (const operation of operations) {
        paths.set(operation.path, paths.get(operation.path) ?? operation.kind === 'add');
        if (operation.moveTo) paths.set(operation.moveTo, paths.get(operation.moveTo) ?? true);
      }
      const targets = [];
      for (const [path, create] of paths) {
        signal.throwIfAborted();
        const target = await workspacePath(workspace, path, { directory: false, create, writing: true });
        if (!target) throw new Error(`补丁路径无效或超出项目工作区：${JSON.stringify(path)}`);
        targets.push(target);
      }
      for (const target of targets) await beforeMutation(target);
      signal.throwIfAborted();

      // DSH needs an entered Session for filesystem intent events. Keep it unannounced and detach after settlement.
      const id = `workpai-worker-tool-${randomUUID()}`;
      const time = Date.now();
      const session = prepareTransientSession(ctx, id, { meta: { cwd: workspace }, seed: [
        { seq: 0, time, type: 'sandbox/mode', data: { mode: 'workspace-write' } },
      ] });
      const policy = ctx.sandboxPolicy.resolve({ session });
      if (policy.mode !== 'workspace-write' || policy.workspaceRoot !== workspace) throw new Error('DSH 工作区写入策略不可用。');
      const actor = { id, ctx: scope.ctx, session };
      bindScopeParent(actor, key);
      const detach = ctx.sessions.enter(session);
      try {
        const { results } = await scope.ctx.get('tools').execute({ signal, agent: actor, calls: [
          { type: 'tool-call', id: randomUUID(), name: 'apply_patch', arguments: JSON.stringify({ input }) },
        ] });
        const result = results[0].result;
        const failed = result.isError || result.value?.cancelled || result.value?.operations?.some(row => row.status !== 'completed');
        return { content: result.content.filter(block => block.type === 'text'), ...(failed && { isError: true }) };
      } finally {
        detach();
      }
    }

    async function runCommand({ workspace, command, workdir, timeoutMs, signal, beforeMutation, justification, requestCommandAccess }) {
      const shell = ctx.get('shell');
      if (!shell?.sandboxMode || shell.sandboxMode === 'danger-full-access') throw new Error('DSH 命令沙箱不可用。');
      if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
      const cwd = await workspacePath(workspace, workdir ?? '.', { directory: true });
      if (!cwd) throw new Error('终端工作目录必须在当前工作区内。');
      async function execute(mode, runSignal) {
        await beforeMutation(undefined, runSignal);
        if (await realpath(workspace) !== workspace || await workspacePath(workspace, cwd, { directory: true }) !== cwd) {
          throw new Error('命令工作目录已变更，请重新检查。');
        }
        runSignal.throwIfAborted();
        const spec = shell.resolve({ command, workdir: cwd, timeoutMs, signal: runSignal, onExpiry: 'kill',
          sandboxPolicy: { mode, workspaceRoot: workspace } });
        const result = await (await shell.execute(spec)).result();
        runSignal.throwIfAborted();
        const payload = { exitCode: result.exitCode, timedOut: result.timedOut,
          stdout: result.stdout.text, stderr: result.stderr.text, sandbox: result.sandbox,
          truncated: result.stdout.truncated || result.stderr.truncated };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }],
          ...(result.exitCode !== 0 || result.timedOut || result.sandbox?.denied ? { isError: true } : {}) };
      }
      if (!justification) return execute('workspace-write', signal);
      if (!requestCommandAccess) throw new Error('当前任务未授权申请更宽的终端权限。');
      return requestCommandAccess({ command, cwd, timeoutMs, justification, signal }, runSignal => execute('danger-full-access', runSignal));
    }

    return { applyPatch, runCommand, close: () => scope.dispose() };
  } catch (error) {
    await scope.dispose();
    throw error;
  }
}
