import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-fs';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-sandbox-policy';
import { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-shell';
import type { ToolBatchInput, ToolBatchResult } from '@deepseek-ai/dsh-tools';
import { parsePatch } from '@deepseek-ai/dsh-fs-patch';
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope';
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import * as fileTools from '@deepseek-ai/dsh-tool-fs';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ApplyPatchOptions, RunCommandOptions, WorkspaceTools } from './workspace-mcp.js';
import { workspacePath } from './workspace-path.js';
import { workerSearchPath } from './worker-search-path.js';

// Only a single apply_patch outside a model step uses this transient actor.
// The JS adapter calls the DSH service, whose general batch API expects a complete Agent.
interface PatchBatch {
  signal: AbortSignal;
  agent: Pick<NonNullable<ToolBatchInput['agent']>, 'id' | 'ctx' | 'session'>;
  calls: [ToolBatchInput['calls'][number] & { name: 'apply_patch' }];
}
type PatchSeed = SessionEvent<'sandbox/mode'> & { data: { mode: 'workspace-write' } };

interface WorkspaceAdapters {
  prepareTransientSession(
    ctx: Context, id: SessionId, options: { meta: { cwd: string }; seed: [PatchSeed] },
  ): Session;
  executePatch(tools: Context['tools'], batch: PatchBatch): Promise<ToolBatchResult>;
}

function patchFailed(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if ('cancelled' in value && value.cancelled) return true;
  if (!('operations' in value) || value.operations == null) return false;
  return !Array.isArray(value.operations) || value.operations.some((row: unknown) =>
    !row || typeof row !== 'object' || !('status' in row) || row.status !== 'completed');
}

export function bindWorkspaceTools({ prepareTransientSession, executePatch }: WorkspaceAdapters) {
  return async function createWorkerWorkspaceTools(ctx: Context): Promise<WorkspaceTools & { close(): Promise<void> }> {
    const key = {};
    const scope = createScope(ctx, key);
    try {
      await scope.ctx.plugin(fileTools, { read: false, readImage: false, write: false, edit: false, applyPatch: true });
      await scope.ctx.plugin(nativeRegistry, { allow: ['apply_patch'] });

      async function applyPatch({ workspace, input, signal, beforeMutation }: ApplyPatchOptions): Promise<CallToolResult> {
        if (!ctx.fs.sandboxMode || ctx.fs.sandboxMode === 'danger-full-access' || !ctx.sandboxPolicy) {
          throw new Error('DSH 文件沙箱不可用。');
        }
        if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
        const operations = parsePatch(input);
        const paths = new Map<string, boolean>();
        for (const operation of operations) {
          paths.set(operation.path, paths.get(operation.path) ?? operation.kind === 'add');
          if (operation.kind === 'update' && operation.moveTo) {
            paths.set(operation.moveTo, paths.get(operation.moveTo) ?? true);
          }
        }
        const targets: string[] = [];
        for (const [path, create] of paths) {
          signal.throwIfAborted();
          const target = await workspacePath(workspace, path, { directory: false, create, writing: true });
          if (!target) throw new Error(`补丁路径无效或超出项目工作区：${JSON.stringify(path)}`);
          targets.push(target);
        }
        for (const target of targets) await beforeMutation(target);
        signal.throwIfAborted();

        // DSH needs an entered Session for filesystem intent events. Keep it unannounced and detach after settlement.
        const id = SessionId(`workpai-worker-tool-${randomUUID()}`);
        const time = Date.now();
        const session = prepareTransientSession(ctx, id, { meta: { cwd: workspace }, seed: [
          { seq: SessionSeq(0), time, type: 'sandbox/mode', data: { mode: 'workspace-write' } },
        ] });
        const policy = ctx.sandboxPolicy.resolve({ session });
        if (policy.mode !== 'workspace-write' || policy.workspaceRoot !== workspace) throw new Error('DSH 工作区写入策略不可用。');
        const actor = { id, ctx: scope.ctx, session };
        bindScopeParent(actor, key);
        const detach = ctx.sessions.enter(session);
        try {
          const tools = scope.ctx.get('tools');
          if (!tools) throw new Error('DSH 文件工具不可用。');
          const { results } = await executePatch(tools, { signal, agent: actor, calls: [
            { type: 'tool-call', id: ToolCallId(randomUUID()), name: 'apply_patch', arguments: JSON.stringify({ input }) },
          ] });
          const result = results[0].result;
          const failed = result.isError || patchFailed(result.value);
          return { content: result.content.filter(block => block.type === 'text'), ...(failed && { isError: true }) };
        } finally {
          detach();
        }
      }

      async function runCommand({
        workspace, command, workdir, timeoutMs, signal, beforeMutation, justification, requestCommandAccess,
      }: RunCommandOptions): Promise<CallToolResult> {
        const shell: Context['shell'] | undefined = ctx.get('shell');
        if (!shell?.sandboxMode || shell.sandboxMode === 'danger-full-access') throw new Error('DSH 命令沙箱不可用。');
        if (await realpath(workspace) !== workspace) throw new Error('工作区已移动，请重新打开。');
        const cwd = await workspacePath(workspace, workdir ?? '.', { directory: true });
        if (!cwd) throw new Error('终端工作目录必须在当前工作区内。');
        const execute = async (mode: 'workspace-write' | 'danger-full-access', runSignal: AbortSignal): Promise<CallToolResult> => {
          await beforeMutation(undefined, runSignal);
          if (await realpath(workspace) !== workspace || await workspacePath(workspace, cwd, { directory: true }) !== cwd) {
            throw new Error('命令工作目录已变更，请重新检查。');
          }
          runSignal.throwIfAborted();
          const spec = shell.resolve({ command, workdir: cwd, timeoutMs, signal: runSignal, onExpiry: 'kill',
            ...(process.platform === 'win32' && { env: { PATH: workerSearchPath() } }),
            sandboxPolicy: { mode, workspaceRoot: workspace } });
          const result = await (await shell.execute(spec)).result();
          runSignal.throwIfAborted();
          const payload = { exitCode: result.exitCode, timedOut: result.timedOut,
            stdout: result.stdout.text, stderr: result.stderr.text, sandbox: result.sandbox,
            truncated: result.stdout.truncated || result.stderr.truncated };
          return { content: [{ type: 'text', text: JSON.stringify(payload) }],
            ...(result.exitCode !== 0 || result.timedOut || result.sandbox?.denied ? { isError: true } : {}) };
        };
        if (!justification) return execute('workspace-write', signal);
        if (!requestCommandAccess) throw new Error('当前任务未授权申请更宽的终端权限。');
        return requestCommandAccess({ command, cwd, timeoutMs, justification, signal }, runSignal => execute('danger-full-access', runSignal));
      }

      return { applyPatch, runCommand, close: () => scope.dispose() };
    } catch (error) {
      await scope.dispose();
      throw error;
    }
  };
}
