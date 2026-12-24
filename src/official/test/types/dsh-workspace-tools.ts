import type { Context } from '@deepseek-ai/cordis';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { bindWorkspaceTools } from '../../typed/worker/dsh-workspace-tools.js';

type Adapters = Parameters<typeof bindWorkspaceTools>[0];
declare const adapters: Adapters;
declare const ctx: Context;
declare const batch: Parameters<Adapters['executePatch']>[1];
declare const options: Parameters<Adapters['prepareTransientSession']>[2];

const tools = await bindWorkspaceTools(adapters)(ctx);
const signal = new AbortController().signal;
const guard = {
  workspace: 'work', signal,
  async beforeMutation(path?: string, runSignal?: AbortSignal) {
    runSignal?.throwIfAborted();
    void path;
  },
};
const patch: Promise<CallToolResult> = tools.applyPatch({ ...guard, input: 'patch' });
const command: Promise<CallToolResult> = tools.runCommand({
  ...guard, command: 'echo ok', timeoutMs: 500, justification: 'access denied',
  requestCommandAccess: ({ signal }, execute) => execute(signal),
});
const close: Promise<void> = tools.close();
void [patch, command, close];

// @ts-expect-error The transient actor is only used for apply_patch.
adapters.executePatch(ctx.tools, { ...batch, calls: [{ ...batch.calls[0], name: 'write' }] });
// @ts-expect-error A transient patch session has exactly one workspace-write seed.
adapters.prepareTransientSession(ctx, batch.agent.id, { ...options, seed: [{ ...options.seed[0], data: { mode: 'danger-full-access' } }] });
// @ts-expect-error A command cannot set its own sandbox mode.
void tools.runCommand({ ...guard, command: 'echo', mode: 'danger-full-access' });
// @ts-expect-error Patch execution requires a mutation guard.
void tools.applyPatch({ workspace: 'work', input: 'patch', signal });
// @ts-expect-error A boolean is not an approved command result.
void tools.runCommand({ ...guard, command: 'echo', requestCommandAccess: async () => true });
