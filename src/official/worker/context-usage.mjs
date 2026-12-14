import { addAbortListener } from 'node:events';
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate';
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

// Keep protocol-specific fields such as tool calls and replayed reasoning, but
// count only the reference for media whose token cost depends on the provider.
function withoutMediaBytes(_key, value) {
  if (value?.type === 'base64') return { type: 'base64', media_type: value.media_type };
  if (value?.type === 'image_url') return { type: 'image_url' };
  return value;
}

function messageWeight({ role, content, ...fields }) {
  const blocks = Array.isArray(content) ? content : [content];
  const text = [];
  for (const block of blocks) {
    if (block == null) continue;
    if (typeof block === 'string') text.push({ type: 'text', text: block });
    else if (block.type === 'text' && typeof block.text === 'string') text.push(block);
    else text.push({ type: 'text', text: JSON.stringify(block, withoutMediaBytes) });
  }
  if (Object.keys(fields).length) text.push({ type: 'text', text: JSON.stringify(fields, withoutMediaBytes) });
  return estimateMessage({ role, content: text });
}

export function measureRequestContext(body, usedTokens) {
  if (!Number.isSafeInteger(usedTokens) || usedTokens <= 0) return undefined;
  try {
    let system = body.system ? messageWeight({ role: 'system', content: body.system }) : 0;
    let messages = 0;
    for (const message of body.messages) {
      if (message.role === 'system' || message.role === 'developer') system += messageWeight(message);
      else messages += messageWeight(message);
    }
    if (!messages) return { usedTokens };
    const tools = estimateToolsTokens(body);
    const weight = system + tools + messages;
    // Round cumulative shares so the three integers always sum to the input.
    const messageTokens = Math.max(1, Math.round(usedTokens * messages / weight));
    const promptTokens = Math.max(messageTokens, Math.round(usedTokens * (messages + system) / weight));
    const systemTokens = promptTokens - messageTokens;
    const toolsTokens = usedTokens - promptTokens;
    return { usedTokens, breakdown: { systemTokens, toolsTokens, messageTokens } };
  } catch {
    // A provider extension must never prevent the response from reaching the SDK.
    return { usedTokens };
  }
}

export function contextForRecord(record) {
  const sample = record?.contextUsage;
  if (sample?.breakdown?.messageTokens !== 0) return sample;
  // Legacy SDK snapshots could turn an omitted category into zero. The original
  // request body is no longer available, so recover only a matching total.
  const { breakdown: _legacyBreakdown, ...total } = sample;
  const turn = record.turnMetrics?.at(-1);
  const request = turn?.requests?.at(-1);
  if (record.sessionId === sample.sessionId && !record.chatInputs?.some(input => input.manualCompact)
    && turn?.outcome === 'completed' && request?.usage?.complete && Number.isSafeInteger(request.usage.inputTokens)
    && request.usage.inputTokens > 0 && (!turn.settledAt || sample.sampledAt <= turn.settledAt)
    && request.finishedAt <= sample.sampledAt && turn.assistantId === `assistant:${request.assistantId}:${sample.sessionId}`) {
    total.usedTokens = request.usage.inputTokens;
  }
  return total;
}

export async function sampleClaudeContext(query, contextWindow, signal, requestContext) {
  if (signal.aborted) return undefined;
  if (requestContext && Number.isSafeInteger(contextWindow) && contextWindow > 0) return { ...requestContext, contextWindow };
  if (typeof query.getContextUsage !== 'function') return undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(750)]);
  const expired = Promise.withResolvers();
  using listener = addAbortListener(deadline, () => expired.resolve(undefined));
  try {
    const summary = await Promise.race([query.getContextUsage({ detail: 'summary' }), expired.promise]);
    if (!summary || deadline.aborted) return undefined;
    const capacity = contextWindow ?? summary.rawMaxTokens ?? summary.maxTokens;
    if (requestContext) return sampleSchema.safeParse({ ...requestContext, contextWindow: capacity }).data;
    const used = new Map((summary.categories ?? []).filter(row => row.kind === 'used'
      && !row.isDeferred && Number.isSafeInteger(row.tokens) && row.tokens >= 0).map(row => [row.id, row.tokens]));
    const systemTokens = used.get('system_prompt');
    const messageTokens = used.get('messages');
    const breakdown = systemTokens !== undefined && messageTokens !== undefined ? {
      systemTokens,
      toolsTokens: (used.get('system_tools') ?? 0) + (used.get('mcp_tools') ?? 0),
      messageTokens,
    } : undefined;
    const result = sampleSchema.safeParse({
      usedTokens: summary.totalTokens,
      contextWindow: capacity,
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
