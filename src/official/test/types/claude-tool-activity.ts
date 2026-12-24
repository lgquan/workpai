import type { PostToolUseFailureHookInput, PostToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import type { createClaudeBackground } from '../../typed/worker/claude-background.js';
import type { ToolPolicy } from '../../typed/worker/claude-permissions.js';
import type { createClaudeProgress } from '../../typed/worker/claude-progress.js';
import type { createClaudeProcessGuard } from '../../typed/worker/claude-services.js';
import {
  createClaudeToolActivity, type ClaudeFileChanges, type ClaudeToolActivityOptions, type ClaudeToolEvent,
} from '../../typed/worker/claude-tool-activity.js';
import type { WorkspaceServerOptions } from '../../typed/worker/workspace-mcp.js';

declare const adapters: ClaudeToolActivityOptions;
declare const background: ReturnType<typeof createClaudeBackground>;
declare const progress: ReturnType<typeof createClaudeProgress>;
declare const guard: ReturnType<typeof createClaudeProcessGuard>;
declare const success: PostToolUseHookInput;
declare const failure: PostToolUseFailureHookInput;
declare const signal: AbortSignal;

const events: ClaudeToolEvent[] = [];
const hooks = createClaudeToolActivity({
  ...adapters, guard, background, progress,
  onEvent(event) {
    events.push(event);
    if (event.type === 'activity' && event.state !== 'running') {
      const id: string | undefined = event.resultImages?.[0].attachmentId;
      const attempt: string | undefined = event.attempt?.failure;
      void [id, attempt];
    }
    if (event.type === 'activity' && event.state === 'running') {
      // @ts-expect-error A starting activity cannot claim a result preview.
      void event.resultPreview;
    }
  },
  beginFileChanges(workspace) {
    return {
      async beforeMutation(path) { void [workspace, path]; },
      settledTool() {},
      async finish(signal) {
        signal.throwIfAborted();
        return { summary: { cwd: workspace, files: [], total: 0, added: 0, deleted: 0 }, diffs: [] };
      },
      close() {},
    };
  },
});
const policy: Pick<ToolPolicy, 'beforeTool' | 'onSuccess' | 'onFailure'> = hooks;
const mutation: WorkspaceServerOptions['beforeMutation'] = hooks.recordMutation;
void mutation(undefined, signal);
void hooks.recordMutation();
void hooks.beforeTool('Read', { file_path: 'a.md' }, 'id', undefined, signal);
void policy.onSuccess(success);
void policy.onFailure(failure, 'interrupted');
const changes: Promise<ClaudeFileChanges | undefined> = hooks.finishFileChanges(true);
void changes;

// @ts-expect-error Failed SDK calls carry errors instead of tool receipts.
void hooks.onSuccess(failure);
// @ts-expect-error A failure hook cannot report a successful tool call.
void hooks.onFailure(failure, 'completed');
// @ts-expect-error Mutation reservations receive an AbortSignal.
void hooks.recordMutation('file.md', {});
// @ts-expect-error A process guard must settle asynchronously.
createClaudeToolActivity({ ...adapters, guard: { ready: () => true } });
// @ts-expect-error Visual results must use DSH attachment references.
createClaudeToolActivity({ ...adapters, visualResults: { takeResult: () => ({ state: 'completed', images: ['a.png'], viewed: true }) } });
// @ts-expect-error Serializing a private input as a tool attempt would bypass the summary.
events.push({ type: 'activity', state: 'failed', id: 'id', tool: 'Edit', attempt: { kind: 'write', input: 'raw' } });
