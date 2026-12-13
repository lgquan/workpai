import { addAbortListener } from 'node:events';
import { z } from 'zod';

export const workerContextEvent = 'plugin:workpai-worker/context-usage';

const sampleSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive(),
  breakdown: z.object({
    systemTokens: z.number().int().nonnegative(),
    toolsTokens: z.number().int().nonnegative(),
    messageTokens: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();
const projectionSchema = sampleSchema.nullable();

export const workerContextProjection = {
  key: 'workPaiWorkerContext',
  stateVersion: 2,
  stateSchema: projectionSchema,
  init: () => null,
  apply: (state, event) => event.type === workerContextEvent ? projectionSchema.parse(event.data.sample) : state,
  wire: { viewSchema: projectionSchema, view: state => state, summary: false },
};

export async function sampleClaudeContext(query, contextWindow, signal) {
  if (signal.aborted || typeof query.getContextUsage !== 'function') return undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(750)]);
  const expired = Promise.withResolvers();
  using listener = addAbortListener(deadline, () => expired.resolve(undefined));
  try {
    const summary = await Promise.race([query.getContextUsage({ detail: 'summary' }), expired.promise]);
    if (!summary || deadline.aborted) return undefined;
    const used = new Map((summary.categories ?? []).filter(row => row.kind === 'used'
      && !row.isDeferred && Number.isSafeInteger(row.tokens) && row.tokens >= 0).map(row => [row.id, row.tokens]));
    const accounted = [...used.values()].reduce((sum, tokens) => sum + tokens, 0);
    const systemTokens = used.get('system_prompt');
    const messageTokens = used.get('messages') ?? (accounted === summary.totalTokens ? 0 : undefined);
    const breakdown = systemTokens !== undefined && messageTokens !== undefined ? {
      systemTokens,
      toolsTokens: (used.get('system_tools') ?? 0) + (used.get('mcp_tools') ?? 0),
      messageTokens,
    } : undefined;
    const result = sampleSchema.safeParse({
      usedTokens: summary.totalTokens,
      contextWindow: contextWindow ?? summary.rawMaxTokens ?? summary.maxTokens,
      ...(breakdown && { breakdown }),
    });
    return result.success ? result.data : undefined;
  } catch {
    // Context telemetry cannot fail or hold open the SDK conversation.
    return undefined;
  }
}

export async function sampleCompactedContext(query, contextWindow, signal, metadata, previousWindow) {
  const sample = await sampleClaudeContext(query, contextWindow, signal);
  if (sample) return sample;
  const fallback = sampleSchema.safeParse({
    usedTokens: metadata?.post_tokens,
    contextWindow: contextWindow ?? previousWindow,
  });
  return fallback.success && !signal.aborted ? fallback.data : null;
}
