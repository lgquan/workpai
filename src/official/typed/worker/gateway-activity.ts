import { randomUUID } from 'node:crypto';
import type { ModelActivityEvent } from './execution-status.js';
import { measureRequestContext } from './context-usage.js';
import { propertyRecord, safelyNotify } from './gateway-values.js';
import { workerMessageId, type UsageTotal, type WorkerUsage } from './usage.js';

const sdkIdleMs = 5 * 60_000;
const outputActivityInterval = 5_000;

export type GatewayActivityOutputKind = 'reasoning' | 'text' | 'tool';

export interface GatewayRequestSample {
  requestId: string;
  startedAt: string;
  finishedAt: string;
  assistantId?: string;
  firstOutputAt?: string;
  lastOutputAt?: string;
  outputDurationMs?: number;
  outputTokensPerSecond?: number;
  context?: ReturnType<typeof measureRequestContext>;
  reasoningEffort?: { requested: string; reported: string };
  protocol?: 'openai-responses';
  model?: string;
  httpStatus?: number;
  stopReason?: string;
  toolCalls?: number;
  usage: UsageTotal;
}

export interface GatewayUsageReceipt {
  requestId: string;
  startedAt: number;
  usage?: WorkerUsage;
  success: boolean;
}

export interface GatewayActivityOptions {
  onModelActivity?: (event: ModelActivityEvent) => unknown;
  onRequest?: (sample: GatewayRequestSample) => unknown;
  onReceipt?: (receipt: GatewayUsageReceipt) => unknown;
  body: unknown;
  upstreamBody?: unknown;
}

export interface GatewayActivity {
  retry(): void;
  headers(status: number): void;
  stopReason(reason: unknown): void;
  effort(requested: string, reported: string): void;
  failure(error: unknown, disconnected: boolean): void;
  assistant(id: unknown): void;
  toolCall(block: unknown): void;
  output(now: number, outputKind: GatewayActivityOutputKind): void;
  report(usage: WorkerUsage, complete: boolean, success?: boolean): void;
  end(httpStatus: number): void;
}

function toolResultIds(body: unknown): string[] {
  const messages = propertyRecord(body)?.messages;
  if (!Array.isArray(messages) || !messages.length) return [];
  const latestMessage = propertyRecord(messages[messages.length - 1]);
  if (latestMessage?.role !== 'user' || !Array.isArray(latestMessage.content)) return [];
  return latestMessage.content.flatMap(value => {
    const block = propertyRecord(value);
    const id = block?.type === 'tool_result' ? workerMessageId(block.tool_use_id) : undefined;
    return id ? [id] : [];
  });
}

export function beginGatewayActivity({
  onModelActivity, onRequest, onReceipt, body, upstreamBody = body,
}: GatewayActivityOptions, responses?: { model: string; subagent: boolean }): GatewayActivity | undefined {
  if (!onModelActivity && !onRequest && !onReceipt) return undefined;
  const requestId = randomUUID();
  const start = performance.now();
  const startedAt = Date.now();
  let attemptAt = startedAt;
  let headersAt: number | undefined;
  let diagnostic: string | undefined;
  let httpStatus: number | undefined;
  let stopReason: string | undefined;
  let toolCalls = 0;
  let firstOutput: number | undefined;
  let lastOutput: number | undefined;
  let assistantId: string | undefined;
  let reasoningEffort: GatewayRequestSample['reasoningEffort'];
  let reported = false;
  let nextOutputAt = 0;
  let previousOutputKind: GatewayActivityOutputKind | undefined;
  const timestamp = (time: number): string => new Date(startedAt + Math.round(time - start)).toISOString();
  const results = toolResultIds(body);
  const emit = (event: ModelActivityEvent): void => safelyNotify(onModelActivity, event);
  emit({ type: 'start', requestId, at: timestamp(start), ...(propertyRecord(body)?.stream === false && { nonStreaming: true }),
    ...(results.length && { toolResultIds: results }) });
  return {
    retry() {
      if (onReceipt) safelyNotify(onReceipt, { requestId: randomUUID(), startedAt: attemptAt, success: false });
      attemptAt = Date.now();
    },
    headers(status) {
      headersAt = performance.now();
      httpStatus = status;
      if (status === 408 || status === 504) diagnostic = 'headers-timeout';
    },
    effort(requested, reported) {
      if (requested !== reported) reasoningEffort = { requested, reported };
    },
    stopReason(reason) {
      if (reason === 'max_tokens') diagnostic = 'output-limit';
      if (typeof reason === 'string' && ['end_turn', 'tool_use', 'max_tokens', 'refusal'].includes(reason)) stopReason = reason;
    },
    failure(error, disconnected) {
      const record = propertyRecord(error);
      const code = propertyRecord(record?.cause)?.code ?? record?.code;
      if (code === 'UND_ERR_HEADERS_TIMEOUT') diagnostic = 'headers-timeout';
      else if (code === 'UND_ERR_BODY_TIMEOUT') diagnostic = 'idle-timeout';
      else if (disconnected) {
        // The SDK can close a silent stream before the transport timeout fires.
        if (performance.now() - (lastOutput ?? headersAt ?? start) >= sdkIdleMs) {
          diagnostic = headersAt === undefined ? 'headers-timeout' : 'idle-timeout';
        } else if (code === 'UND_ERR_SOCKET') diagnostic = 'stream-interrupted';
      } else if (headersAt === undefined) diagnostic = 'connection-failed';
      else diagnostic = 'stream-interrupted';
    },
    assistant(id) { assistantId ??= workerMessageId(id); },
    toolCall(value) {
      const block = propertyRecord(value);
      const toolUseId = block?.type === 'tool_use' ? workerMessageId(block.id) : undefined;
      if (toolUseId) toolCalls++;
      if (toolUseId && !responses?.subagent) emit({ type: 'tool-call', requestId, at: timestamp(performance.now()), toolUseId,
        ...(assistantId && { assistantId }) });
    },
    output(now, outputKind) {
      firstOutput ??= now;
      lastOutput = now;
      if (now < nextOutputAt && outputKind === previousOutputKind) return;
      previousOutputKind = outputKind;
      nextOutputAt = now + outputActivityInterval;
      emit({ type: 'output', requestId, at: timestamp(now), outputKind });
    },
    report(usage, complete, success = complete) {
      if (reported) return;
      reported = true;
      if (onReceipt) safelyNotify(onReceipt, { requestId, startedAt: attemptAt, usage, success });
      if (!onRequest) return;
      // Frames buffered in the same read have the same timestamp and provide no rate measurement.
      const duration = firstOutput !== undefined && lastOutput !== undefined
        ? Math.round(lastOutput - firstOutput) : 0;
      const total: UsageTotal = {
        ...usage,
        complete: complete && usage.inputTokens !== undefined && usage.outputTokens !== undefined,
      };
      safelyNotify(onRequest, {
        ...(complete && !responses?.subagent && { context: measureRequestContext(upstreamBody, usage.inputTokens) }),
        ...(responses && { protocol: 'openai-responses' as const, model: responses.model, toolCalls,
          ...(httpStatus && { httpStatus }), ...(stopReason && { stopReason }) }),
        requestId, startedAt: timestamp(start), finishedAt: timestamp(performance.now()),
        ...(reasoningEffort && { reasoningEffort }),
        ...(assistantId && { assistantId }),
        ...(firstOutput !== undefined && lastOutput !== undefined && {
          firstOutputAt: timestamp(firstOutput), lastOutputAt: timestamp(lastOutput),
        }),
        ...(duration > 0 && { outputDurationMs: duration }),
        ...(complete && duration > 0 && usage.outputTokens !== undefined && usage.outputTokens > 0 && {
          outputTokensPerSecond: usage.outputTokens * 1000 / duration,
        }),
        usage: total,
      });
    },
    end(httpStatus) {
      emit({ type: 'end', requestId, at: timestamp(performance.now()),
        ...(httpStatus >= 400 && { httpStatus }), ...(diagnostic && { diagnostic }) });
    },
  };
}
