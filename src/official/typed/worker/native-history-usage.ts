import type { TokenUsage } from '@deepseek-ai/dsh-llm';
import type { WorkerUsage } from './usage.js';

export const billedFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

// Worker totals include cached input, while DSH reports the three input buckets separately.
function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function tokenSample(usage?: WorkerUsage): TokenUsage | undefined {
  if (!usage) return undefined;
  const input = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheReadTokens = count(usage.cacheReadTokens);
  const cacheWriteTokens = count(usage.cacheWriteTokens);
  const reasoningTokens = count(usage.reasoningTokens);
  const cached = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  if (cached > input) return undefined;
  return withTotal({
    inputTokens: input - cached, outputTokens: output,
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(reasoningTokens !== undefined && reasoningTokens <= output && { reasoningTokens }),
  });
}

function withTotal(usage: TokenUsage) {
  const totalTokens = count(billedFields.reduce((total, key) => total + (usage[key] ?? 0), 0));
  return {
    ...usage,
    ...(totalTokens !== undefined && { totalTokens }),
  };
}

export function addUsage(previous: TokenUsage | undefined, sample: TokenUsage): TokenUsage {
  return {
    inputTokens: (previous?.inputTokens ?? 0) + sample.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + sample.outputTokens,
    cacheReadTokens: (previous?.cacheReadTokens ?? 0) + (sample.cacheReadTokens ?? 0),
    cacheWriteTokens: (previous?.cacheWriteTokens ?? 0) + (sample.cacheWriteTokens ?? 0),
    reasoningTokens: (previous?.reasoningTokens ?? 0) + (sample.reasoningTokens ?? 0),
  };
}

export function unrecordedUsage(sample?: TokenUsage, recorded?: TokenUsage): TokenUsage | undefined {
  if (!sample || !recorded) return sample;
  const delta: TokenUsage = {
    inputTokens: sample.inputTokens - recorded.inputTokens,
    outputTokens: sample.outputTokens - recorded.outputTokens,
  };
  if (delta.inputTokens < 0 || delta.outputTokens < 0) return undefined;
  // A stale or inconsistent aggregate is not extra accounting. Older snapshots can omit cache and reasoning counts.
  for (const key of ['cacheReadTokens', 'cacheWriteTokens'] as const) {
    const difference = (sample[key] ?? 0) - (recorded[key] ?? 0);
    if (difference < 0) return undefined;
    if (sample[key] !== undefined) delta[key] = difference;
  }
  if (sample.reasoningTokens !== undefined) {
    const reasoning = sample.reasoningTokens - (recorded.reasoningTokens ?? 0);
    if (reasoning >= 0 && reasoning <= delta.outputTokens) delta.reasoningTokens = reasoning;
  }
  return withTotal(delta);
}
