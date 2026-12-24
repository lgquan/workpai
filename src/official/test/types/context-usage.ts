import type { Query, SDKCompactBoundaryMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  contextForRecord, measureRequestContext, sampleClaudeContext, sampleCompactedContext,
  type MeasuredRequestContext,
} from '../../typed/worker/context-usage.js';
import type { ContextSample } from '../../typed/worker/native-metrics.js';

declare const sdk: Query;
declare const signal: AbortSignal;
declare const body: unknown;
declare const boundary: SDKCompactBoundaryMessage;
const measured: MeasuredRequestContext | undefined = measureRequestContext(body, 1200);
const live: ContextSample | undefined = await sampleClaudeContext(sdk, undefined, signal, measured);
const compact: ContextSample | null = await sampleCompactedContext(sdk, 32_000, signal, boundary.compact_metadata);
const partial = contextForRecord({ contextUsage: { sessionId: 'id', sampledAt: '2026-12-24' } });
const restored = contextForRecord({ sessionId: 'id', contextUsage: { sessionId: 'id', sampledAt: '2026-12-24', ...live },
  turnMetrics: [{ outcome: 'completed', requests: [{ finishedAt: '2026-12-23', usage: { complete: true, inputTokens: 1200 } }] }] });
void [live, compact, partial, restored];
void sampleClaudeContext({}, undefined, signal);

// @ts-expect-error The known upstream token total cannot be a string.
measureRequestContext(body, '1200');
// @ts-expect-error The request estimate has no model window before sampling.
void measured?.contextWindow;
// @ts-expect-error An abort controller is not the query lifetime signal.
void sampleClaudeContext(sdk, 32_000, new AbortController());
// @ts-expect-error An SDK context control must return an async summary.
void sampleClaudeContext({ getContextUsage: () => 12 }, 32_000, signal);
// @ts-expect-error An incomplete breakdown cannot override the upstream total.
void sampleClaudeContext(sdk, 32_000, signal, { usedTokens: 50, breakdown: { messageTokens: 50 } });
// @ts-expect-error Compact boundaries carry numeric post-compaction totals.
void sampleCompactedContext(sdk, 32_000, signal, { ...boundary.compact_metadata, post_tokens: '20' });
// @ts-expect-error A missing live sample may clear the old context.
const required: ContextSample = await sampleCompactedContext(sdk, 32_000, signal, undefined);
// @ts-expect-error Stored context snapshots are tied to a session and sample time.
contextForRecord({ contextUsage: { usedTokens: 42 } });
