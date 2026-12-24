import type { SDKAssistantMessage } from '@anthropic-ai/claude-agent-sdk';

const counters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'requests'] as const;
export type WorkerUsage = Partial<Record<(typeof counters)[number], number>> & { complete?: boolean };
export type UsageTotal = WorkerUsage & { complete: boolean };
export type ProviderUsage = Partial<Pick<SDKAssistantMessage['message']['usage'],
  'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'>> & {
  // Some compatible gateways report a thinking breakdown separately from the SDK counters.
  output_tokens_details?: { thinking_tokens?: number } | null;
};

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function workerMessageId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[-\w.:]{1,160}$/u.test(value) ? value : undefined;
}

export function mergeWorkerUsage(previous: WorkerUsage | undefined, next: WorkerUsage): UsageTotal {
  const total: UsageTotal = { complete: (previous?.complete ?? true) && next.complete === true };
  for (const key of counters) {
    const left = count(previous?.[key]);
    const right = count(next[key]);
    if (left !== undefined || right !== undefined) total[key] = (left ?? 0) + (right ?? 0);
  }
  return total;
}

export function sdkTurnUsage(usage: ProviderUsage | null | undefined, complete: boolean): UsageTotal {
  const input = count(usage?.input_tokens);
  const outputTokens = count(usage?.output_tokens);
  const cacheReadTokens = count(usage?.cache_read_input_tokens);
  const cacheWriteTokens = count(usage?.cache_creation_input_tokens);
  return {
    inputTokens: input === undefined ? undefined : input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
    outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens: count(usage?.output_tokens_details?.thinking_tokens),
    complete: complete === true && input !== undefined && outputTokens !== undefined,
  };
}
