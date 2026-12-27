import type { Query, SDKAssistantMessage, SDKCompactBoundaryMessage, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BackgroundRun, createClaudeBackground } from './claude-background.js';
import { sdkExecutionError, sdkSessionFailure } from './claude-failures.js';
import { sdkExecutionEvent, sdkMainEvent, sdkSucceeded, sdkToolInputDelta, type NoResponseMarker } from './claude-messages.js';
import type { createClaudeProgress } from './claude-progress.js';
import type { createSdkChatTranscript } from './claude-stream.js';
import { sampleClaudeContext, sampleCompactedContext, type MeasuredRequestContext } from './context-usage.js';
import { ClaudeWorkerError } from './errors.js';
import type { ContextSample } from './native-metrics.js';

type ExecutionStatus = NonNullable<ReturnType<typeof sdkExecutionEvent>>;
type SkillActivity = { type: 'activity'; id: string; tool: 'Skill'; displayArgs: { skill: string } };
export type ClaudeExecutionEvent =
  | ExecutionStatus
  | { type: 'watchdog-activity'; toolId?: string }
  | { type: 'started'; sessionId: string }
  | { type: 'auto-compact'; id: string; usedTokens?: number }
  | (SkillActivity & ({ state: 'running' } | { state: 'completed'; resultPreview: string }))
  | { type: 'chat-input'; id: string | undefined }
  | { type: 'assistant'; text: string }
  | { type: 'usage'; usage: SDKResultMessage['usage']; complete: boolean; contextUsage?: ContextSample | null };

export interface ClaudeExecutionOptions {
  signal: AbortSignal;
  projectWorker: boolean;
  baseUrl?: string;
  sessionId?: string;
  promptId?: string;
  nativeSkills: readonly { name: string }[];
  manualCompact: boolean;
  contextWindow?: number;
  previousContextWindow?: number;
  requestContexts?: Map<string, MeasuredRequestContext>;
  submitted: ReadonlySet<string>;
  assistantIds: ReadonlySet<string>;
  progress: Pick<ReturnType<typeof createClaudeProgress>, 'observe'>;
  background?: ReturnType<typeof createClaudeBackground>;
  observeEdit?(message: Extract<SDKMessage, { type: 'assistant' | 'user' }>): Promise<void>;
  isClaudeNoResponseMarker: NoResponseMarker;
  settle(complete: boolean): Promise<void>;
  chat?: ReturnType<typeof createSdkChatTranscript>;
  onEvent(event: ClaudeExecutionEvent): void | Promise<void>;
}

export function createClaudeExecution({
  signal, projectWorker, baseUrl, sessionId, promptId, nativeSkills, manualCompact, contextWindow, previousContextWindow,
  requestContexts, submitted, assistantIds, progress, background, observeEdit, isClaudeNoResponseMarker, settle, chat, onEvent,
}: ClaudeExecutionOptions) {
  let result: SDKResultMessage | undefined;
  let failure: SDKAssistantMessage['error'];
  let executionStage: ExecutionStatus['stage'] = null;
  let progressed = false;
  let initialized = false;
  let compactBoundary: SDKCompactBoundaryMessage | undefined;

  const sessionFailure = (error?: unknown) =>
    sdkSessionFailure({ result, error, sessionId, promptId, submitted, progressed, initialized });

  async function consume(run: BackgroundRun & Partial<Pick<Query, 'getContextUsage'>>) {
    for await (const message of background ? background.messages(run) : run) {
      await background?.observe(message);
      await progress.observe(message);
      if (observeEdit && (message.type === 'assistant' || message.type === 'user')) await observeEdit(message);
      if (projectWorker && message.type === 'tool_progress' && message.tool_use_id) {
        await onEvent({ type: 'watchdog-activity', toolId: message.tool_use_id });
      }
      if (projectWorker && !baseUrl && sdkToolInputDelta(message)) {
        await onEvent({ type: 'watchdog-activity' });
      }
      const execution = baseUrl && message.type === 'stream_event' ? undefined : sdkExecutionEvent(message, executionStage);
      if (execution) {
        executionStage = execution.stage;
        await onEvent(execution);
      }
      const event = sdkMainEvent(message, isClaudeNoResponseMarker);
      if (event?.type === 'started' && !initialized) {
        initialized = true;
        await onEvent(event);
        for (const [index, skill] of nativeSkills.entries()) {
          if (!promptId) break;
          const activity: SkillActivity = { type: 'activity', id: `native-skill:${promptId}:${index}`, tool: 'Skill', displayArgs: { skill: skill.name } };
          await onEvent({ ...activity, state: 'running' });
          await onEvent({ ...activity, state: 'completed', resultPreview: `已加载 ${skill.name}` });
        }
      } else if (event?.type === 'compact') {
        // A pre-compaction request can still belong to this turn's usage totals.
        requestContexts?.clear();
        if (manualCompact) {
          compactBoundary = event.boundary;
          await onEvent({ type: 'chat-input', id: promptId });
        } else if (event.boundary.compact_metadata?.trigger === 'auto') {
          const used = event.boundary.compact_metadata.post_tokens;
          await onEvent({ type: 'auto-compact', id: event.boundary.uuid,
            ...(used !== undefined && Number.isSafeInteger(used) && used >= 0 && { usedTokens: used }) });
        }
      } else if (event?.type === 'assistant') {
        failure = event.error ?? failure;
        if (event.progressed) progressed = true;
        if (event.text) await onEvent({ type: 'assistant', text: event.text });
      } else if (event?.type === 'streaming') {
        progressed = true;
      } else if (event?.type === 'result' && message.type === 'result') {
        const { complete, usage } = event;
        const settled = background ? background.result(message) : { message, usage: undefined };
        if (settled && 'ignored' in settled) continue;
        if (!settled) {
          await onEvent({ type: 'usage', usage, complete });
          continue;
        }
        result = settled.message;
        await settle(complete);
        // Keep the input stream open until the control response arrives. The
        // transcript handler below may close it after the last pending reply.
        // Only the last matched main-model input occupies this window. The SDK
        // result can include earlier tool steps and unrelated child requests.
        let lastRequest: MeasuredRequestContext | undefined;
        for (const id of assistantIds) {
          if (requestContexts?.has(id)) lastRequest = requestContexts.get(id);
        }
        const contextUsage = !complete ? undefined : compactBoundary
          ? await sampleCompactedContext(run, contextWindow, signal, compactBoundary.compact_metadata, previousContextWindow)
          : await sampleClaudeContext(run, contextWindow, signal, lastRequest);
        for (const id of assistantIds) requestContexts?.delete(id);
        await onEvent({ type: 'usage', usage, complete, contextUsage });
        if (complete) progressed = true;
        const refusal = sessionFailure();
        if (refusal?.canRetryFreshSession) throw refusal;
        if (chat) await chat(result, settled.usage);
        continue;
      }
      if (chat) await chat(message);
    }
    return Boolean(result && sdkSucceeded(result) && !signal.aborted);
  }

  function executionError(error: unknown) {
    signal.throwIfAborted();
    if (error instanceof ClaudeWorkerError) return error;
    return sessionFailure(error) ?? sdkExecutionError(failure, result);
  }

  function outcome(proposedPlan?: string) {
    signal.throwIfAborted();
    if (!result || !sdkSucceeded(result)) throw sessionFailure() ?? sdkExecutionError(failure, result);
    if (manualCompact && !compactBoundary) throw new ClaudeWorkerError('会话压缩未完成，请稍后重试。');
    return { sessionId: result.session_id, text: manualCompact ? '会话已压缩。' : result.result,
      ...(proposedPlan && { proposedPlan }), usage: result.usage, costUsd: result.total_cost_usd };
  }

  return { consume, executionError, outcome, onProgress() { progressed = true; } };
}
