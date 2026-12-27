import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { isChildMessage, sdkSucceeded } from './claude-messages.js';
import type { NoResponseMarker } from './claude-messages.js';
import { createStreamRefresh } from './stream-refresh.js';
import { sdkTurnUsage, workerMessageId } from './usage.js';
import type { UsageTotal } from './usage.js';

const maxChatText = 30_000;
const chatEvents = { thinking: 'chat-reasoning', text: 'chat-text' } as const;

type Kind = keyof typeof chatEvents;
type StreamPart = { blocks: Map<number, string>; refresh: ReturnType<typeof createStreamRefresh>; published?: string };
type Stream = { id: string; fields: Map<Kind, StreamPart> };
type ChatEvent =
  | { type: 'chat-input'; id: string; admittedAt?: string; sameTurnAs?: string }
  | { type: 'chat-interrupted'; id: string }
  | { type: 'chat-text' | 'chat-reasoning'; id: string; text: string; partial: boolean }
  | { type: 'chat-turn'; inputIds: string[]; status: 'completed' | 'failed'; assistantIds: string[];
      assistantId?: string; handoff?: unknown; usage?: UsageTotal; output?: string };

export function createSdkChatTranscript(
  isClaudeNoResponseMarker: NoResponseMarker,
  submitted: ReadonlySet<string>,
  emit: (event: ChatEvent) => void | Promise<void>,
  takeHandoff?: (inputIds: string[], complete: boolean) => unknown,
  assistantIds = new Set<string>(),
  projectPromptId?: string,
  signal?: AbortSignal,
) {
  const acknowledged = new Set<string>();
  const streamedFields = new Set<string>();
  const completedFrames = new Set<string>();
  const completedFields = new Map<string, string>();
  let assistantId: string | undefined;
  let stream: Stream | undefined;
  let partials = Promise.resolve();

  function visibleText(kind: Kind, text: string) {
    return kind === 'text' ? text.slice(0, maxChatText) : text;
  }

  async function publish(id: string, kind: Kind, text: string, partial: boolean) {
    if (signal?.aborted) return;
    if (kind === 'text') assistantId = id;
    await emit({ type: chatEvents[kind], id, text, partial });
  }

  function partText(kind: Kind, part: StreamPart) {
    return visibleText(kind, [...part.blocks].sort(([left], [right]) => left - right)
      .map(([, block]) => block).join('\n'));
  }

  function createPart(id: string, kind: Kind): StreamPart {
    const part: StreamPart = {
      blocks: new Map(),
      refresh: createStreamRefresh(() => {
        const text = partText(kind, part);
        if (!text.trim() || text === part.published) return false;
        part.published = text;
        // A timer can fire between SDK frames. Keep async deliveries ordered
        // and surface a rejected delivery on the next awaited frame.
        partials = partials.then(() => {
          if (stream?.fields.get(kind) === part) return publish(id, kind, text, true);
        });
        void partials.catch(() => {});
        return true;
      }),
    };
    return part;
  }

  function detachStream() {
    const current = stream;
    if (!current) return;
    for (const part of current.fields.values()) part.refresh.cancel();
    stream = undefined;
    return current;
  }
  signal?.addEventListener('abort', detachStream, { once: true });

  async function finishStream({ id, fields }: Stream) {
    for (const [kind, part] of fields) {
      const text = partText(kind, part);
      if (!text.trim()) continue;
      await publish(id, kind, text, false);
      streamedFields.add(`${id}:${kind}`);
    }
  }

  return async (message: SDKMessage, combinedUsage?: UsageTotal) => {
    if (isChildMessage(message) || signal?.aborted) return;
    if (message.type === 'assistant' && isClaudeNoResponseMarker(message.message)) return;
    const frame = message.type === 'stream_event' ? message.event : undefined;
    const modelMessageId = message.type === 'assistant' ? workerMessageId(message.message?.id) : undefined;
    const interrupted = (message.type === 'assistant' && Boolean(message.error))
      || (message.type === 'system' && (message.subtype === 'api_retry' || message.subtype === 'compact_boundary'
        || (message.subtype === 'status' && message.status === 'compacting')));
    // A non-streaming fallback can arrive as a new assistant without message_stop.
    const fallback = modelMessageId !== undefined && !assistantIds.has(modelMessageId);
    // Cancel deadlines before awaiting an input receipt, which can involve a disk write.
    const ended = interrupted || fallback || message.type === 'result' || frame?.type === 'message_stop' || frame?.type === 'message_start'
      ? detachStream() : undefined;
    await partials;
    if (signal?.aborted) return;
    if (ended && (interrupted || fallback || (frame?.type === 'message_start' && frame.message?.id !== ended.id))) {
      if (assistantId === ended.id) assistantId = undefined;
      await emit({ type: 'chat-interrupted', id: ended.id });
      if (signal?.aborted) return;
    }
    if (interrupted) return;
    const requesting = projectPromptId && message.type === 'system' && message.subtype === 'status' && message.status === 'requesting';
    if (requesting || (message.type === 'assistant' && !message.error) || message.type === 'stream_event' || message.type === 'result') {
      // During steering the CLI can attach the same input IDs to status as it does to assistant messages.
      const ids: unknown = 'user_message_uuids' in message ? message.user_message_uuids : undefined;
      const last: unknown = 'user_message_uuid' in message ? message.user_message_uuid : undefined;
      const candidates: unknown[] = Array.isArray(ids) ? [...ids, last] : [last];
      const inputIds = [...new Set(candidates)].filter((id): id is string => typeof id === 'string' && submitted.has(id));
      // The SDK lists the turn's inputs in order before each model request. A follow-up
      // may join an existing turn or lead a new one if the previous reply already ended.
      const admittedAt = requesting ? new Date().toISOString() : undefined;
      for (const id of inputIds) {
        if (acknowledged.has(id) || (requesting && id === projectPromptId)) continue;
        acknowledged.add(id);
        await emit({ type: 'chat-input', id, ...(requesting && { admittedAt }),
          ...(requesting && id !== inputIds[0] && { sameTurnAs: inputIds[0] }) });
        if (signal?.aborted) return;
      }
      if (message.type === 'result') {
        const complete = sdkSucceeded(message);
        const handoff = takeHandoff?.(inputIds, complete);
        if (complete && ended) await finishStream(ended);
        if (signal?.aborted) return;
        await emit({ type: 'chat-turn', inputIds, status: complete ? 'completed' : 'failed',
          assistantIds: [...assistantIds], ...(assistantId && { assistantId }),
          ...(handoff ? { handoff } : {}),
          ...((combinedUsage || message.usage) && { usage: combinedUsage ?? sdkTurnUsage(message.usage, complete) }),
          ...(complete && typeof message.result === 'string' && { output: message.result.slice(0, maxChatText) }) });
        assistantIds.clear();
        assistantId = undefined;
        return;
      }
    }

    if (message.type === 'stream_event') {
      if (frame?.type === 'message_start') {
        const id = frame.message?.model === '<synthetic>' ? undefined : workerMessageId(frame.message?.id);
        if (id) assistantIds.add(id);
        stream = id ? { id, fields: new Map() } : undefined;
      } else if (ended && frame?.type === 'message_stop') {
        await finishStream(ended);
      } else if (stream && frame?.type === 'content_block_stop') {
        for (const part of stream.fields.values()) {
          if (part.blocks.has(frame.index)) part.refresh.flush();
        }
        await partials;
      } else if (stream && frame?.type === 'content_block_start') {
        // Some streams switch straight to a new block without a stop frame.
        for (const part of stream.fields.values()) part.refresh.flush();
        await partials;
        if (!stream) return;
        const block = frame.content_block;
        if (block?.type !== 'text' && block?.type !== 'thinking') return;
        const kind = block.type;
        const text = block.type === 'text' ? block.text : block.thinking;
        if (typeof text !== 'string') return;
        const part = stream.fields.get(kind) ?? createPart(stream.id, kind);
        stream.fields.set(kind, part);
        part.blocks.set(frame.index, visibleText(kind, text));
        part.refresh.update();
        await partials;
      } else if (stream && frame?.type === 'content_block_delta') {
        const delta = frame.delta;
        if (delta?.type !== 'text_delta' && delta?.type !== 'thinking_delta') return;
        const kind = delta.type === 'text_delta' ? 'text' : 'thinking';
        const text = delta.type === 'text_delta' ? delta.text : delta.thinking;
        const part = stream.fields.get(kind);
        const previous = part?.blocks.get(frame.index);
        if (!part || previous === undefined || typeof text !== 'string') return;
        part.blocks.set(frame.index, visibleText(kind, previous + text));
        part.refresh.update();
        await partials;
      }
      return;
    }
    if (message.type !== 'assistant' || message.error || completedFrames.has(message.uuid)) return;
    if (modelMessageId) assistantIds.add(modelMessageId);
    const id = modelMessageId ?? workerMessageId(message.uuid);
    if (!id) return;
    if (message.uuid) completedFrames.add(message.uuid);
    const blocks = message.message?.content;
    if (!Array.isArray(blocks)) return;
    for (const kind of ['thinking', 'text'] as const) {
      const key = `${id}:${kind}`;
      if (streamedFields.has(key) || (id === stream?.id && stream.fields.get(kind)?.published !== undefined)) continue;
      const text = blocks.flatMap(block => {
        if (kind === 'text' && block.type === 'text' && typeof block.text === 'string') return [block.text];
        if (kind === 'thinking' && block.type === 'thinking' && typeof block.thinking === 'string') return [block.thinking];
        return [];
      }).join('\n');
      if (!text.trim()) continue;
      const previous = completedFields.get(key);
      const combined = visibleText(kind, previous ? `${previous}\n${text}` : text);
      completedFields.set(key, combined);
      await publish(id, kind, combined, false);
    }
  };
}
