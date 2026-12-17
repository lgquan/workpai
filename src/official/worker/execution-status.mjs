import { outputLimitMessage } from './errors.mjs';
import { assistantEntryId } from './worker-session.mjs';

const modelFailures = {
  'headers-timeout': { errorCode: 'MODEL_HEADERS_TIMEOUT', error: '等待模型服务响应超时。请稍后重试或切换模型。' },
  'idle-timeout': { errorCode: 'MODEL_IDLE_TIMEOUT', error: '模型长时间没有返回新内容，连接已超时。请点击继续。' },
  'connection-failed': { errorCode: 'MODEL_CONNECTION_FAILED', error: '无法连接模型服务。请检查网络和模型地址后重试。' },
  'stream-interrupted': { errorCode: 'MODEL_STREAM_INTERRUPTED', error: '模型回复中断或格式异常。请检查网络后继续。' },
  'output-limit': { errorCode: 'MAX_OUTPUT_TOKENS', error: outputLimitMessage },
};

// Gateway events carry request timing. SDK status events also cover retries and compaction.
export function createExecutionStatus({ runtime, signal, publish }) {
  let modelError;
  let modelRequest;
  let sawOutput = false;
  let transient;
  let requests = 0;
  let sdkRetries = 0;
  let fallbacks = 0;
  let observeChildModelActivity;
  const assistantForTool = new Map();

  function setExecution(stage, { at = new Date().toISOString(), attempt, maxAttempts, retryAt, retryReason } = {}) {
    runtime.health?.activity();
    runtime.lastActivityAt = at;
    if (runtime.waitingForWrite && stage !== 'stopping') stage = 'waiting-workspace-write';
    const previous = runtime.execution;
    runtime.execution = stage ? {
      stage, since: previous?.stage === stage ? previous.since : at,
      updatedAt: at, ...(attempt !== undefined && { attempt, maxAttempts, retryAt }),
      ...(stage === 'retrying-model' && { retryReason: retryReason ?? modelRequest?.retryReason ?? modelError?.diagnostic }),
      ...(modelRequest?.stage === stage && { requestStartedAt: modelRequest.startedAt }),
    } : undefined;
    publish();
  }

  function onModelActivity(event) {
    if (signal.aborted) return;
    void Promise.resolve(observeChildModelActivity?.(event)).catch(() => {});
    if (event.type === 'tool-call') {
      sawOutput = true;
      if (event.assistantId) assistantForTool.set(event.toolUseId, event.assistantId);
      if (assistantForTool.size > 512) assistantForTool.delete(assistantForTool.keys().next().value);
      return;
    }
    if (event.type === 'start') {
      requests++;
      if (event.nonStreaming) fallbacks++;
      transient = undefined;
      // A stream can fall back to a non-streaming request without an SDK api_retry event.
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
        const stages = { reasoning: 'receiving-reasoning', text: 'receiving-text', tool: 'receiving-tool' };
        modelRequest.stage = stages[event.outputKind] ?? 'receiving-model';
      }
      if (event.type === 'end') {
        // Some endpoints reject the SDK's non-streaming fallback. Keep the original interruption.
        const fallbackRejected = modelRequest.nonStreaming && event.httpStatus === 400 && !modelError;
        const diagnostic = event.diagnostic ?? (fallbackRejected ? modelRequest.retryReason : undefined);
        modelRequest = undefined;
        if (Object.hasOwn(modelFailures, diagnostic)) {
          modelError = { ...modelFailures[diagnostic], diagnostic };
        }
        if (event.httpStatus === 402) modelError = {
          errorCode: 'QUOTA', error: '模型服务账户或额度不可用（HTTP 402）。请检查余额或切换模型后继续。',
        };
        if ([408, 429, 500, 502, 503, 504, 529].includes(event.httpStatus)) {
          transient = 'HTTP_' + event.httpStatus;
        } else if (!event.httpStatus && ['connection-failed', 'headers-timeout', 'idle-timeout', 'stream-interrupted'].includes(diagnostic)) {
          transient = modelError.errorCode;
        }
      }
    }
    if (runtime.execution?.stage === 'compacting') {
      runtime.lastActivityAt = event.at;
      runtime.health?.activity();
    }
    else setExecution(modelRequest?.stage, event);
  }

  function onExecution(event) {
    if (signal.aborted) return;
    if (event.stage === 'retrying-model') {
      sdkRetries++;
      modelRequest = undefined;
    }
    if (event.stage === null && runtime.execution?.stage === 'compacting') {
      setExecution(modelRequest?.stage, event);
    } else if (!modelRequest || ![null, 'waiting-model'].includes(event.stage)) {
      setExecution(event.stage, event);
    }
  }

  function subscribeModelActivity(listener) {
    observeChildModelActivity = listener;
    return () => { if (observeChildModelActivity === listener) observeChildModelActivity = undefined; };
  }

  function toolAssistantId(toolUseId) {
    const reply = assistantForTool.get(toolUseId);
    return reply && runtime.sessionId && assistantEntryId(reply, runtime.sessionId);
  }

  function failure(error) {
    if (modelError) return modelError;
    if (error.diagnosticCode === 'SDK_MAX_OUTPUT_TOKENS') return modelFailures['output-limit'];
  }

  return {
    setExecution, onModelActivity, onExecution, subscribeModelActivity, toolAssistantId, failure,
    onReasoningRejection(message) {
      transient = undefined;
      modelError = { error: message };
    },
    retryCandidate() {
      if (!sawOutput && !modelRequest && transient && requests) {
        return { reason: transient, requests, sdkRetries, fallbacks };
      }
    },
    resumeAfterWrite() {
      if (!signal.aborted) setExecution(modelRequest?.stage);
    },
    continueInNewSession() {
      assistantForTool.clear();
      setExecution('continuing');
    },
  };
}
