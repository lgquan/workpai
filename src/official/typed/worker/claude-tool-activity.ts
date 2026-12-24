import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { WorkspaceChangesSummary, WorkspaceFileDiff } from '@deepseek-ai/dsh-workspace-changes';
import type { createClaudeBackground } from './claude-background.js';
import { toolIdentifier, writeTools, type ToolPolicy } from './claude-permissions.js';
import type { createClaudeProgress } from './claude-progress.js';
import type { createClaudeProcessGuard } from './claude-services.js';
import { browserToolName } from './claude-task-tools.js';
import { backgroundTools, bindActivityTarget } from './claude-tool-access.js';
import { handoffToolName } from './handoff.js';
import { workspacePath } from './workspace-path.js';

type ToolInput = Parameters<ToolPolicy['beforeTool']>[1];
type ToolSuccess = Parameters<ToolPolicy['onSuccess']>[0];
type ToolFailure = Parameters<ToolPolicy['onFailure']>[0];
type ToolReceipt = (ToolSuccess | ToolFailure) & { tool_response?: unknown; error?: string };
type ToolState = 'completed' | Parameters<ToolPolicy['onFailure']>[1];
type ToolDisplay = Record<string, string | number | number[]>;
type ToolAttempt = { kind: 'write' | 'build' | 'test'; failure?: string };
type ToolEvidence =
  | { tests: 'passed' | 'failed' | 'exited' | 'unknown'; suite: string }
  | { changes: { path?: string; removed?: boolean }[] }
  | { ledger: { id: string; status: string } };
type ToolProgress = Pick<ReturnType<typeof createClaudeProgress>, 'beginChildTool' | 'settleChildTool' | 'finishTool'>;
type Activity = Parameters<ToolProgress['beginChildTool']>[0] & {
  type: 'activity';
  displayArgs?: ToolDisplay | { action: unknown };
};
type ActiveTool = Activity & { state: 'running' };
export type ClaudeToolEvent =
  | { type: 'progress'; tool: string }
  | ActiveTool
  | (Activity & {
    state: ToolState;
    resultPreview?: string;
    evidence?: ToolEvidence;
    attempt?: ToolAttempt;
    resultImages?: ImageAttachmentRef[];
    resultImagesOnlySaved?: boolean;
    durationMs?: number;
  });

export interface ClaudeFileChanges {
  summary: Pick<WorkspaceChangesSummary, 'cwd' | 'files' | 'total' | 'added' | 'deleted'>;
  diffs: (WorkspaceFileDiff | null)[];
}

interface FileRecording {
  beforeMutation(path?: string): Promise<void>;
  settledTool(): void;
  finish(signal: AbortSignal): Promise<ClaudeFileChanges | undefined>;
  close(): void | Promise<void>;
}

interface VisualResult {
  state: 'completed' | 'failed';
  preview?: string;
  images: ImageAttachmentRef[];
  viewed: boolean;
}

export interface ClaudeToolActivityOptions {
  workspace: string;
  signal: AbortSignal;
  manualCompact?: boolean;
  beginFileChanges?(workspace: string): FileRecording;
  reserveWrite?: ToolPolicy['reserveWrite'];
  guard?: Pick<ReturnType<typeof createClaudeProcessGuard>, 'ready'>;
  background?: Pick<ReturnType<typeof createClaudeBackground>, 'finishTool'>;
  progress: ToolProgress;
  onEvent(event: ClaudeToolEvent): void | Promise<void>;
  windowOperation?: boolean;
  visualResults: { takeResult(response: unknown): VisualResult | undefined };
  visualTools: Parameters<typeof bindActivityTarget>[0] & { presentScreenshotsTool: string; sidebarScreenshotTool: string };
  windowStopPreview(error?: string): string;
  displayToolArguments(name: string, input: ToolInput): ToolDisplay | undefined;
  recordedToolPreview(name: string, response: unknown): string | undefined;
  toolAttempt(name: string, input: unknown, response: unknown, state: ToolState, error?: string): ToolAttempt | undefined;
  toolDeliveryEvidence(name: string, input: unknown, response: unknown, state: ToolState): ToolEvidence | undefined;
}

export function createClaudeToolActivity({
  workspace, signal, manualCompact, beginFileChanges, reserveWrite, guard, background, progress, onEvent,
  windowOperation, visualResults, visualTools, windowStopPreview, displayToolArguments, recordedToolPreview,
  toolAttempt, toolDeliveryEvidence,
}: ClaudeToolActivityOptions) {
  const { playwrightTool, windowScreenshotTool, windowCheckTool, operateWindowTool, presentScreenshotsTool, sidebarScreenshotTool } = visualTools;
  const activityTarget = bindActivityTarget(visualTools);
  const activeTools = new Map<string, ActiveTool>();
  let recording: FileRecording | undefined;

  async function captureMutation(path?: string) {
    if (!beginFileChanges || manualCompact) return;
    try {
      recording ??= beginFileChanges(workspace);
      await recording.beforeMutation(path);
    } catch { /* Failure to capture evidence does not change tool permissions. */ }
  }

  async function recordMutation(path?: string, toolSignal = signal) {
    await reserveWrite?.(toolSignal);
    toolSignal.throwIfAborted();
    await captureMutation(path);
  }

  async function beforeMutation(name: string, input: ToolInput, toolSignal: AbortSignal) {
    if (name === 'Bash' || name === 'PowerShell' || name === 'Monitor') return recordMutation(undefined, toolSignal);
    if (!writeTools.includes(name) && name !== 'MultiEdit') return;
    await reserveWrite?.(toolSignal);
    toolSignal.throwIfAborted();
    const path = await workspacePath(workspace, input.file_path ?? input.notebook_path, { directory: false, create: true, writing: true })
      .catch(() => undefined);
    if (path) await captureMutation(path);
  }

  async function finishFileChanges(complete: boolean) {
    const turn = recording;
    recording = undefined;
    if (!turn) return;
    try {
      if (complete) return await turn.finish(signal);
    } catch { /* Preserve the worker's result if the filesystem comparison fails. */ }
    finally {
      try { await turn.close(); }
      catch { /* Cleanup is independent of the SDK result. */ }
    }
  }

  async function finishTool({
    tool_use_id: id, tool_name: name, tool_input: input, tool_response: response, error, duration_ms: duration,
  }: ToolReceipt, state: ToolState) {
    const activity = activeTools.get(id);
    if (!activity || activity.tool !== name) return;
    activeTools.delete(id);
    const visualCheck = [browserToolName, playwrightTool, windowScreenshotTool, windowCheckTool, operateWindowTool,
      presentScreenshotsTool, sidebarScreenshotTool].includes(name);
    const check = visualCheck ? visualResults.takeResult(response) : undefined;
    const status = check?.state ?? state;
    const evidence = toolDeliveryEvidence(name, input, response, status);
    const attempt = toolAttempt(name, input, response, status, error);
    await progress.settleChildTool({ ...activity, state: status });
    const controlledWindow = windowOperation && (name === operateWindowTool || name === windowScreenshotTool);
    const resultPreview = controlledWindow ? check?.preview ?? windowStopPreview(error)
      : name === 'Read' && !activity.target ? undefined : check?.preview ?? recordedToolPreview(name, response)
      ?? (visualCheck && typeof error === 'string' ? error.slice(0, 500) : undefined);
    await onEvent({ ...activity, state: status, ...(resultPreview && { resultPreview }),
      ...(evidence && { evidence }),
      ...(attempt && { attempt }),
      ...(check?.images.length && { resultImages: check.images, resultImagesOnlySaved: !check.viewed }),
      ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 && { durationMs: duration }) });
  }

  const beforeTool: ToolPolicy['beforeTool'] = async (name, updatedInput, id, agentId, toolSignal) => {
    if (name === handoffToolName) return;
    // Attach to foreground commands before they can become background jobs on timeout.
    if (guard && (backgroundTools.includes(name) || name === 'Bash' || name === 'PowerShell')
        && !await guard.ready()) {
      return '无法托管命令进程，请检查 Windows PowerShell 和进程权限。';
    }
    await beforeMutation(name, updatedInput, toolSignal);
    if (typeof id !== 'string' || !toolIdentifier.test(id)) {
      await onEvent({ type: 'progress', tool: name });
    } else if (!activeTools.has(id)) {
      const target = activityTarget(workspace, name, updatedInput);
      const displayArgs = name === operateWindowTool ? { action: updatedInput.action } : displayToolArguments(name, updatedInput);
      const activity: ActiveTool = { type: 'activity', id, tool: name, ...(target && { target }), ...(agentId && { agentId }),
        ...(displayArgs && { displayArgs }), state: 'running' };
      activeTools.set(id, activity);
      await progress.beginChildTool(activity);
      await onEvent(activity);
    }
  };

  const onSuccess: ToolPolicy['onSuccess'] = async input => {
    recording?.settledTool();
    background?.finishTool(input);
    await progress.finishTool(input);
    await finishTool(input, 'completed');
  };

  const onFailure: ToolPolicy['onFailure'] = async (input, state) => {
    recording?.settledTool();
    await finishTool(input, state);
  };

  return { recordMutation, finishFileChanges, beforeTool, onSuccess, onFailure };
}
