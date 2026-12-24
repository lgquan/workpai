import type { SDKAssistantMessage, SDKMessage, SDKResultMessage, SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk';
import { sdkTurnUsage } from './usage.js';

type Stage = 'waiting-model' | 'receiving-model' | 'compacting' | 'retrying-model' | null;
type ExecutionEvent = {
  type: 'execution';
  stage: Stage;
  retryReason?: 'headers-timeout';
  attempt?: number;
  maxAttempts?: number;
  retryAt?: string;
};

export type NoResponseMarker = (message: SDKAssistantMessage['message']) => boolean;

export function isChildMessage(message: SDKMessage) {
  // Some CLI frames (status and compact_boundary) can carry this field outside the declared SDK shape.
  return 'parent_tool_use_id' in message && Boolean(message.parent_tool_use_id);
}

export function sdkSucceeded(result: SDKResultMessage): result is SDKResultSuccess & { is_error: false } {
  return result.subtype === 'success' && !result.is_error;
}

export function sdkMemoryUsage(result: SDKResultMessage, priceOf: (source: unknown) => { amount: number; currency?: string } | undefined) {
  // The SDK emits one assistant frame per content block. Only the result has final totals.
  const reportedPrice = priceOf(result);
  return { ...sdkTurnUsage(result.usage, sdkSucceeded(result)), ...(reportedPrice && { reportedPrice }) };
}

export function sdkToolInputDelta(message: SDKMessage) {
  return message.type === 'stream_event' && message.event?.type === 'content_block_delta'
    && message.event.delta?.type === 'input_json_delta' && Boolean(message.event.delta.partial_json);
}

export function sdkMainEvent(message: SDKMessage, noResponse: NoResponseMarker) {
  if (isChildMessage(message)) return;
  if (message.type === 'system') {
    if (message.subtype === 'init') return { type: 'started', sessionId: message.session_id } as const;
    if (message.subtype === 'compact_boundary') return { type: 'compact', boundary: message } as const;
  } else if (message.type === 'assistant' && !noResponse(message.message)) {
    const content = message.message?.content;
    const blocks = Array.isArray(content) ? content : [];
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
    return { type: 'assistant', error: message.error, progressed: !message.error && blocks.length > 0,
      text: message.error ? '' : text } as const;
  } else if (message.type === 'stream_event'
      && (message.event?.type === 'content_block_start' || message.event?.type === 'content_block_delta')) {
    return { type: 'streaming' } as const;
  } else if (message.type === 'result') {
    return { type: 'result', complete: sdkSucceeded(message), usage: message.usage } as const;
  }
}

export function sdkExecutionEvent(message: SDKMessage, currentStage: Stage, now = Date.now()): ExecutionEvent | undefined {
  if (message.type === 'system' && message.subtype === 'api_retry') {
    const { attempt, max_retries: maxAttempts, retry_delay_ms: delay } = message;
    const retryAt = Number.isSafeInteger(delay) && delay >= 0 ? new Date(now + delay) : undefined;
    return {
      type: 'execution', stage: 'retrying-model',
      ...(Number.isFinite(message.no_response?.waited_ms) && { retryReason: 'headers-timeout' }),
      ...(Number.isSafeInteger(attempt) && attempt > 0 && { attempt }),
      ...(Number.isSafeInteger(maxAttempts) && maxAttempts > 0 && { maxAttempts }),
      ...(retryAt && Number.isFinite(retryAt.getTime()) && { retryAt: retryAt.toISOString() }),
    };
  }
  let stage: Stage | undefined;
  if (message.type === 'system' && message.subtype === 'status') {
    if (message.status === 'requesting') stage = 'waiting-model';
    else if (message.status === 'compacting') stage = 'compacting';
    // SDK also sends null on permission changes. It only closes a known compaction.
    else if (message.status === null && currentStage === 'compacting') stage = null;
  } else if (message.type === 'stream_event' && !message.parent_tool_use_id) {
    const event = message.event;
    const delta = event?.type === 'content_block_delta' ? event.delta : undefined;
    if ((delta?.type === 'text_delta' && delta.text) || (delta?.type === 'thinking_delta' && delta.thinking)
        || (delta?.type === 'input_json_delta' && delta.partial_json)) stage = 'receiving-model';
    else if (event?.type === 'message_stop' && (currentStage === 'waiting-model' || currentStage === 'receiving-model')) stage = null;
  } else if ((message.type === 'assistant' && !message.parent_tool_use_id && !message.error && currentStage !== 'receiving-model')
      || (currentStage === 'compacting' && message.type === 'system' && message.subtype === 'compact_boundary' && !isChildMessage(message))) {
    stage = null;
  }
  return stage !== undefined && stage !== currentStage ? { type: 'execution', stage } : undefined;
}
