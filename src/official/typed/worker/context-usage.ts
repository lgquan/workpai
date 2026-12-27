import { addAbortListener } from 'node:events';
import type { Query, SDKCompactBoundaryMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Message, TextBlock } from '@deepseek-ai/dsh-llm';
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate';
import { propertyRecord } from './gateway-values.js';
import { workerContextSample as sampleSchema, type ContextSample } from './native-metrics.js';
import type { WorkerUsage } from './usage.js';

export type MeasuredRequestContext = Omit<ContextSample, 'contextWindow'>;
type ContextQuery = Partial<Pick<Query, 'getContextUsage'>>;
type ContextSnapshot = Partial<ContextSample> & { sessionId: string; sampledAt: string };
interface ContextRecord {
  sessionId?: string;
  contextUsage?: ContextSnapshot;
  chatInputs?: readonly { manualCompact?: boolean }[];
  turnMetrics?: readonly {
    outcome?: string;
    settledAt?: string;
    assistantId?: string;
    requests?: readonly { assistantId?: string; finishedAt: string; usage?: WorkerUsage }[];
  }[];
}

// DSH rc.4 types expect persisted Message/EpochHeader objects. These two pure
// estimators read only role/content and tools, including provider-specific JSON.
// Drop the local signatures when DSH accepts unpersisted request fragments.
const priceMessage = estimateMessage as (message: { role: unknown; content: Message['content'] }) => number;
const priceTools = estimateToolsTokens as (request: { tools?: unknown }) => number;

// Media and encrypted replay have no reliable text-to-token conversion.
function withoutOpaqueBytes(key: string, value: unknown) {
  if (key === 'encrypted_content') return undefined;
  const record = propertyRecord(value);
  if (record?.type === 'base64') return { type: 'base64', media_type: record.media_type };
  if (record?.type === 'image_url' || record?.type === 'input_image') return { type: record.type };
  return value;
}

function messageWeight({ role, content, ...fields }: Record<string, unknown>) {
  const blocks: unknown[] = Array.isArray(content) ? content : [content];
  const text: TextBlock[] = [];
  for (const block of blocks) {
    if (block == null) continue;
    const record = propertyRecord(block);
    if (typeof block === 'string') text.push({ type: 'text', text: block });
    else if ((record?.type === 'text' || record?.type === 'input_text' || record?.type === 'output_text')
      && typeof record.text === 'string') text.push({ type: 'text', text: record.text });
    else text.push({ type: 'text', text: JSON.stringify(block, withoutOpaqueBytes) });
  }
  if (Object.keys(fields).length) text.push({ type: 'text', text: JSON.stringify(fields, withoutOpaqueBytes) });
  return priceMessage({ role, content: text });
}

export function measureRequestContext(input: unknown, usedTokens: number | undefined): MeasuredRequestContext | undefined {
  if (usedTokens === undefined || !Number.isSafeInteger(usedTokens) || usedTokens <= 0) return undefined;
  try {
    const body = propertyRecord(input);
    if (!body) return { usedTokens };
    const responses = body.messages === undefined;
    const entries = responses
      ? typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input
      : body.messages;
    if (!Array.isArray(entries)) return { usedTokens };
    const instructions = responses ? body.instructions : body.system;
    let system = instructions ? messageWeight({ role: 'system', content: instructions }) : 0;
    let messages = 0;
    for (const entry of entries) {
      const message = propertyRecord(entry);
      if (!message) return { usedTokens };
      if (message.role === 'system' || message.role === 'developer') system += messageWeight(message);
      else if (!responses || message.role === 'user' || message.role === 'assistant'
        || message.type === 'function_call' || message.type === 'function_call_output' || message.type === 'reasoning') {
        messages += messageWeight(message);
      } else return { usedTokens };
    }
    if (!messages) return { usedTokens };
    const tools = priceTools({ tools: body.tools });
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

export function contextForRecord(record: ContextRecord | undefined): ContextSnapshot | undefined {
  const sample = record?.contextUsage;
  if (!record || sample?.breakdown?.messageTokens !== 0) return sample;
  // Legacy SDK snapshots could turn an omitted category into zero. The original
  // request body is no longer available, so recover only a matching total.
  const { breakdown: _legacyBreakdown, ...total } = sample;
  const turn = record.turnMetrics?.at(-1);
  const request = turn?.requests?.at(-1);
  if (record.sessionId === sample.sessionId && !record.chatInputs?.some(input => input.manualCompact)
    && turn?.outcome === 'completed' && request?.usage?.complete && Number.isSafeInteger(request.usage.inputTokens)
    && request.usage.inputTokens !== undefined && request.usage.inputTokens > 0 && (!turn.settledAt || sample.sampledAt <= turn.settledAt)
    && request.finishedAt <= sample.sampledAt && turn.assistantId === `assistant:${request.assistantId}:${sample.sessionId}`) {
    total.usedTokens = request.usage.inputTokens;
  }
  return total;
}

export async function sampleClaudeContext(
  query: ContextQuery, contextWindow: number | undefined, signal: AbortSignal, requestContext?: MeasuredRequestContext,
): Promise<ContextSample | undefined> {
  if (signal.aborted) return undefined;
  if (requestContext && contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0) {
    return { ...requestContext, contextWindow };
  }
  if (typeof query.getContextUsage !== 'function') return undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(750)]);
  const expired = Promise.withResolvers<undefined>();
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

export async function sampleCompactedContext(
  query: ContextQuery, contextWindow: number | undefined, signal: AbortSignal,
  metadata: SDKCompactBoundaryMessage['compact_metadata'] | undefined, previousWindow?: number,
): Promise<ContextSample | null> {
  const sample = await sampleClaudeContext(query, contextWindow, signal);
  if (sample) return sample;
  const fallback = sampleSchema.safeParse({
    usedTokens: metadata?.post_tokens,
    contextWindow: contextWindow ?? previousWindow,
  });
  return fallback.success && !signal.aborted ? fallback.data : null;
}
