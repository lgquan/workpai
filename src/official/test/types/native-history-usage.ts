import type { TokenUsage } from '@deepseek-ai/dsh-llm';
import { addUsage, tokenSample, unrecordedUsage } from '../../typed/worker/native-history-usage.js';

const sample = tokenSample({ inputTokens: 27, outputTokens: 13, reasoningTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 4 });
const delta = unrecordedUsage(sample, { inputTokens: 15, outputTokens: 6 });
if (delta) {
  const cumulative: TokenUsage = addUsage(sample, delta);
  void cumulative;
}
// @ts-expect-error Worker counters must be numeric.
tokenSample({ inputTokens: '27', outputTokens: 13 });
// @ts-expect-error Incomplete samples must be checked before accumulation.
addUsage(undefined, sample);
// @ts-expect-error Missing cache counts are allowed, but output is mandatory on a DSH sample.
unrecordedUsage(sample, { inputTokens: 15 });
