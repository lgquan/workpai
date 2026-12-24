import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import {
  applyPatchTool, createWorkspaceServer, officeToolInput, unavailableOfficeTools, workspaceCommandTool, workspaceToolInput,
  type RequestCommandAccess, type WorkspaceServerOptions, type WorkspaceTools,
} from '../../typed/worker/workspace-mcp.js';

declare const raw: unknown;
declare const signal: AbortSignal;
const requestCommandAccess: RequestCommandAccess = ({ signal, justification }, execute) => {
  if (!justification.trim()) throw new Error('Missing reason');
  return execute(signal);
};
const tools: WorkspaceTools = {
  async applyPatch({ input, beforeMutation }) {
    await beforeMutation('file.txt');
    return { content: [{ type: 'text', text: input }] };
  },
  async runCommand({ command, signal, beforeMutation }) {
    await beforeMutation(undefined, signal);
    return { content: [{ type: 'text', text: command }] };
  },
};
const options: WorkspaceServerOptions = {
  workspace: 'work', access: 'workspace-write', signal, tools, requestCommandAccess,
  beforeMutation: async (_path, signal) => signal.throwIfAborted(),
  history: { read: async () => [], checkAccess() {} },
  officeNames: ['office_render', 'present'],
  office: { previewImages: false, addFiles: files => void files[0].path },
};
const running = createWorkspaceServer(options);
const server: McpSdkServerConfigWithInstance = running.server;
const closing: Promise<void> = running.close();
const parsed = workspaceToolInput(workspaceCommandTool, raw, options.access, tools, requestCommandAccess);
if (parsed && 'command' in parsed) {
  const timeout: number | undefined = parsed.timeoutMs;
  const reason: string | undefined = parsed.justification;
  void [timeout, reason];
}
const selected = officeToolInput('mcp__workpai_workspace__present', raw, ['present']);
if (selected && 'files' in selected) {
  const first: string = selected.files[0].path;
  void first;
}
void [server, closing, unavailableOfficeTools(['present'])];

// @ts-expect-error An arbitrary mode is not a Worker permission.
workspaceToolInput(applyPatchTool, raw, 'write', tools);
// @ts-expect-error Command execution must receive a cancellation signal and a mutation guard.
void tools.runCommand({ command: 'echo', workspace: 'work' });
// @ts-expect-error A fallback approval requires a human-readable justification.
void requestCommandAccess({ command: 'echo', cwd: 'work', signal }, async () => ({ content: [] }));
// @ts-expect-error An approval capability must be a callable host operation.
createWorkspaceServer({ ...options, requestCommandAccess: true });
// @ts-expect-error Source history access must be rechecked before writing.
createWorkspaceServer({ ...options, history: { read: async () => [] } });
// @ts-expect-error The Office allowlist uses local tool names only.
unavailableOfficeTools(['mcp__workpai_workspace__present']);
// @ts-expect-error The host must supply a delivery callback when enabling Office file presentation.
createWorkspaceServer({ ...options, office: { previewImages: true } });
