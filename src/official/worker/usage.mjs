const counters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'requests'];

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function workerMessageId(value) {
  return typeof value === 'string' && /^[-\w.:]{1,160}$/u.test(value) ? value : undefined;
}

export function mergeWorkerUsage(previous, next) {
  const total = { complete: (previous?.complete ?? true) && next.complete === true };
  for (const key of counters) {
    const left = count(previous?.[key]);
    const right = count(next[key]);
    if (left !== undefined || right !== undefined) total[key] = (left ?? 0) + (right ?? 0);
  }
  return total;
}

export function sdkTurnUsage(usage, complete) {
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
