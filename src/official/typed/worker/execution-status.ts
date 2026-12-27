import { outputLimitMessage as defaultOutputLimitMessage } from './errors.js';

export type ExecutionStage =
  | 'waiting-model' | 'receiving-model' | 'receiving-reasoning' | 'receiving-text' | 'receiving-tool'
  | 'compacting' | 'retrying-model' | 'waiting-workspace-write' | 'stopping' | 'continuing';

export interface ExecutionState {
  stage: ExecutionStage;
  since: string;
  updatedAt: string;
  attempt?: number;
  maxAttempts?: number;
  retryAt?: string;
  retryReason?: string;
  requestStartedAt?: string;
}

export interface ExecutionRuntime {
  execution?: ExecutionState;
  lastActivityAt?: string;
  waitingForWrite?: boolean;
  sessionId?: string;
  health?: { activity(): void };
}

export type ModelOutputKind = 'reasoning' | 'text' | 'tool' | string;
export type ModelActivityEvent =
  | { type: 'start'; requestId: string; at: string; nonStreaming?: boolean; toolResultIds?: string[] }
  | { type: 'output'; requestId: string; at: string; outputKind?: ModelOutputKind; diagnostic?: string; httpStatus?: number }
  | { type: 'end'; requestId: string; at: string; diagnostic?: string; httpStatus?: number }
  | { type: 'tool-call'; requestId: string; at: string; toolUseId: string; assistantId?: string };
export type ExecutionEvent = {
  type: 'execution';
  stage: ExecutionStage | null;
  at?: string;
  attempt?: number;
  maxAttempts?: number;
  retryAt?: string;
  retryReason?: string;
};
export type RetryCandidate = { reason: string; requests: number; sdkRetries: number; fallbacks: number };
export type ModelFailure = { errorCode?: string; error: string; diagnostic?: string };

interface ModelRequest {
  id: string;
  stage: ExecutionStage;
  startedAt: string;
  retryReason?: string;
  nonStreaming?: boolean;
}
interface FailureDefinition { errorCode: string; error: string }
interface RuntimeTools {
  runtime: ExecutionRuntime;
  signal: AbortSignal;
  publish(): void;
  assistantEntryId: (messageId: string, sessionId: string) => string;
  outputLimitMessage?: string;
}

const modelFailures: Record<string, FailureDefinition> = {
  'headers-timeout': { errorCode: 'MODEL_HEADERS_TIMEOUT', error: '等待模型服务响应超时。请稍后重试或切换模型。' },
  'idle-timeout': { errorCode: 'MODEL_IDLE_TIMEOUT', error: '模型长时间没有返回新内容，连接已超时。请点击继续。' },
  'connection-failed': { errorCode: 'MODEL_CONNECTION_FAILED', error: '无法连接模型服务。请检查网络和模型地址后重试。' },
  'stream-interrupted': { errorCode: 'MODEL_STREAM_INTERRUPTED', error: '模型回复中断或格式异常。请检查网络后继续。' },
  'output-limit': { errorCode: 'MAX_OUTPUT_TOKENS', error: defaultOutputLimitMessage },
};

export function createExecutionStatus({
  runtime, signal, publish, assistantEntryId, outputLimitMessage = defaultOutputLimitMessage,
}: RuntimeTools) {
  let modelError: ModelFailure | undefined;
  let modelRequest: ModelRequest | undefined;
  let sawOutput = false;
  let interruptedBeforeOutput = false;
  let transient: string | undefined;
  let requests = 0;
  let sdkRetries = 0;
  let fallbacks = 0;
  let observeChildModelActivity: ((event: ModelActivityEvent) => void) | undefined;
  const assistantForTool = new Map<string, string>();

  function setExecution(stage: ExecutionStage | undefined, details: Pick<ExecutionEvent, 'at' | 'attempt' | 'maxAttempts' | 'retryAt' | 'retryReason'> = {}) {
    runtime.health?.activity();
    const at = details.at ?? new Date().toISOString();
    runtime.lastActivityAt = at;
    if (runtime.waitingForWrite && stage !== 'stopping') stage = 'waiting-workspace-write';
    const previous = runtime.execution;
    const reason = details.retryReason ?? modelRequest?.retryReason ?? modelError?.diagnostic;
    runtime.execution = stage ? {
      stage, since: previous?.stage === stage ? previous.since : at,
      updatedAt: at, ...(details.attempt !== undefined && { attempt: details.attempt, maxAttempts: details.maxAttempts, retryAt: details.retryAt }),
      ...(stage === 'retrying-model' && { retryReason: reason === 'stream-interrupted' && interruptedBeforeOutput ? 'retry' : reason }),
      ...(modelRequest?.stage === stage && { requestStartedAt: modelRequest.startedAt }),
    } : undefined;
    publish();
  }

  function onModelActivity(event: ModelActivityEvent) {
    if (signal.aborted) return;
    void Promise.resolve(observeChildModelActivity?.(event)).catch(() => {});
    if (event.type === 'tool-call') {
      sawOutput = true;
      if (event.assistantId) assistantForTool.set(event.toolUseId, event.assistantId);
      if (assistantForTool.size > 512) assistantForTool.delete(assistantForTool.keys().next().value as string);
      return;
    }
    if (event.type === 'start') {
      requests++;
      if (event.nonStreaming) fallbacks++;
      transient = undefined;
      const retryReason = modelError?.diagnostic ?? runtime.execution?.retryReason;
      modelError = undefined;
      modelRequest = {
        id: event.requestId, stage: retryReason ? 'retrying-model' : 'waiting-model', startedAt: event.at,
        retryReason, nonStreaming: event.nonStreaming,
      };
    } else {
      if (event.requestId !== modelRequest?.id) return;
      if (event.type === 'output') {
        sawOutput = true;
        const stages: Record<string, ExecutionStage> = { reasoning: 'receiving-reasoning', text: 'receiving-text', tool: 'receiving-tool' };
        modelRequest.stage = stages[event.outputKind ?? ''] ?? 'receiving-model';
      }
      if (event.type === 'end') {
        const fallbackRejected = modelRequest.nonStreaming && event.httpStatus === 400 && !modelError;
        const diagnostic = event.diagnostic ?? (fallbackRejected ? modelRequest.retryReason : undefined);
        // The retry label concerns this request. Keep the turn-wide output guard and original diagnostic intact.
        if (event.diagnostic || !fallbackRejected) {
          interruptedBeforeOutput = diagnostic === 'stream-interrupted'
            && (modelRequest.stage === 'waiting-model' || modelRequest.stage === 'retrying-model');
        }
        modelRequest = undefined;
        if (diagnostic && Object.hasOwn(modelFailures, diagnostic)) modelError = { ...modelFailures[diagnostic], diagnostic };
        if (event.httpStatus === 402) modelError = {
          errorCode: 'QUOTA', error: '模型服务账户或额度不可用（HTTP 402）。请检查余额或切换模型后继续。',
        };
        if ([408, 429, 500, 502, 503, 504, 529].includes(event.httpStatus ?? 0)) transient = 'HTTP_' + event.httpStatus;
        else if (!event.httpStatus && diagnostic && ['connection-failed', 'headers-timeout', 'idle-timeout', 'stream-interrupted'].includes(diagnostic)) {
          transient = modelError?.errorCode;
        }
      }
    }
    if (runtime.execution?.stage === 'compacting') {
      runtime.lastActivityAt = event.at;
      runtime.health?.activity();
    } else setExecution(modelRequest?.stage, event);
  }

  function onExecution(event: ExecutionEvent) {
    if (signal.aborted) return;
    if (event.stage === 'retrying-model') { sdkRetries++; modelRequest = undefined; }
    if (event.stage === null && runtime.execution?.stage === 'compacting') setExecution(modelRequest?.stage, event);
    else if (!modelRequest || ![null, 'waiting-model'].includes(event.stage)) setExecution(event.stage ?? undefined, event);
  }

  function subscribeModelActivity(listener: (event: ModelActivityEvent) => void) {
    observeChildModelActivity = listener;
    return () => { if (observeChildModelActivity === listener) observeChildModelActivity = undefined; };
  }

  function toolAssistantId(toolUseId: string) {
    const reply = assistantForTool.get(toolUseId);
    return reply && runtime.sessionId && assistantEntryId(reply, runtime.sessionId);
  }

  function failure(error: unknown): ModelFailure | undefined {
    if (modelError) return modelError;
    if (error && typeof error === 'object' && 'diagnosticCode' in error && error.diagnosticCode === 'SDK_MAX_OUTPUT_TOKENS') {
      return { errorCode: 'MAX_OUTPUT_TOKENS', error: outputLimitMessage };
    }
  }

  return {
    setExecution, onModelActivity, onExecution, subscribeModelActivity, toolAssistantId, failure,
    onReasoningRejection(message: string) { transient = undefined; modelError = { error: message }; },
    retryCandidate(): RetryCandidate | undefined {
      if (!sawOutput && !modelRequest && transient && requests) return { reason: transient, requests, sdkRetries, fallbacks };
    },
    resumeAfterWrite() { if (!signal.aborted) setExecution(modelRequest?.stage); },
    continueInNewSession() { assistantForTool.clear(); setExecution('continuing'); },
  };
}
