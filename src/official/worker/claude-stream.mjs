import { addAbortListener } from 'node:events';
import { isClaudeNoResponseMarker } from './transcript.mjs';
import { sdkTurnUsage, workerMessageId } from './usage.mjs';

const maxChatText = 30_000;
const chatUpdateInterval = 100;
const chatEvents = { thinking: 'chat-reasoning', text: 'chat-text' };
const chatDeltaKinds = new Map([['thinking_delta', 'thinking'], ['text_delta', 'text']]);

export function sdkExecutionEvent(message, currentStage, now = Date.now()) {
  if (message.type === 'system' && message.subtype === 'api_retry') {
    const { attempt, max_retries: maxAttempts, retry_delay_ms: delay } = message;
    const retryAt = Number.isSafeInteger(delay) && delay >= 0 ? new Date(now + delay) : undefined;
    return {
      type: 'execution', stage: 'retrying-model',
      ...(Number.isFinite(message.no_response?.waited_ms) && { retryReason: 'headers-timeout' }),
      ...(Number.isSafeInteger(attempt) && attempt > 0 && { attempt }),
      ...(Number.isSafeInteger(maxAttempts) && maxAttempts > 0 && { maxAttempts }),
      ...(retryAt && Number.isFinite(retryAt.getTime()) && { retryAt: retryAt.toISOString() }),
    };
  }
  let stage;
  if (message.type === 'system' && message.subtype === 'status') {
    if (message.status === 'requesting') stage = 'waiting-model';
    else if (message.status === 'compacting') stage = 'compacting';
    // SDK also sends null on permission changes. It only closes a known compaction.
    else if (message.status === null && currentStage === 'compacting') stage = null;
  } else if (message.type === 'stream_event' && !message.parent_tool_use_id) {
    const event = message.event;
    const delta = event?.type === 'content_block_delta' ? event.delta : undefined;
    if (delta?.text || delta?.thinking || delta?.partial_json) stage = 'receiving-model';
    else if (event?.type === 'message_stop' && ['waiting-model', 'receiving-model'].includes(currentStage)) stage = null;
  } else if ((message.type === 'assistant' && !message.parent_tool_use_id && !message.error && currentStage !== 'receiving-model')
      || (currentStage === 'compacting' && message.type === 'system' && message.subtype === 'compact_boundary')) {
    stage = null;
  }
  return stage !== undefined && stage !== currentStage ? { type: 'execution', stage } : undefined;
}

function sdkUserContent(text, replyGuidance, images = [], nativeInstructions = []) {
  if (!replyGuidance && !images.length && !nativeInstructions.length) return text;
  return [
    { type: 'text', text },
    ...images,
    ...nativeInstructions.map(text => ({ type: 'text', text })),
    ...(replyGuidance ? [{ type: 'text', text: `<voice-reply-guidance>\n${replyGuidance}\n</voice-reply-guidance>` }] : []),
  ];
}

export async function* sdkInputs(prompt, promptId, messages, signal, submitted, verbatimPrompt = false, replyGuidance, images, onInputSubmitted, nativeInstructions) {
  if (promptId) await onInputSubmitted?.(promptId);
  if (promptId) submitted.add(promptId);
  yield { type: 'user', session_id: '', parent_tool_use_id: null, ...(promptId && { uuid: promptId }),
    ...(verbatimPrompt && { client_composed: true, origin: { kind: 'human' } }),
    message: { role: 'user', content: sdkUserContent(prompt, replyGuidance, images, nativeInstructions) } };
  if (!messages || signal.aborted) return;
  const iterator = messages[Symbol.asyncIterator]();
  try {
    while (!signal.aborted) {
      const stopped = Promise.withResolvers();
      using listener = addAbortListener(signal, () => stopped.resolve({ done: true }));
      const item = await Promise.race([iterator.next(), stopped.promise]);
      if (item.done || signal.aborted) return;
      const { id, text, replyGuidance: nextGuidance } = item.value;
      if (!id || !text || submitted.has(id)) continue;
      await onInputSubmitted?.(id);
      submitted.add(id);
      yield { type: 'user', parent_tool_use_id: null, uuid: id, priority: 'next', origin: { kind: 'human' },
        client_composed: true, message: { role: 'user', content: sdkUserContent(text, nextGuidance) } };
    }
  } finally {
    // A caller-owned generator may still be awaiting its next value. The SDK
    // writer can finish even if that generator's asynchronous return is delayed.
    void Promise.resolve().then(() => iterator.return?.()).catch(() => {});
  }
}

export function createSdkChatTranscript(submitted, emit, takeHandoff, assistantIds = new Set(), projectPromptId) {
  const acknowledged = new Set();
  const streamedFields = new Set();
  const completedFrames = new Set();
  const completedFields = new Map();
  let assistantId;
  let stream;

  function visibleText(kind, text) {
    return kind === 'text' ? text.slice(0, maxChatText) : text;
  }

  async function publish(id, kind, text, partial) {
    if (kind === 'text') assistantId = id;
    await emit({ type: chatEvents[kind], id, text, partial });
  }

  async function publishStream(kind, part, partial) {
    const now = performance.now();
    if (partial && now - part.publishedAt < chatUpdateInterval) return;
    const text = visibleText(kind, [...part.blocks].sort(([left], [right]) => left - right)
      .map(([, block]) => block).join('\n'));
    if (!text.trim() || (partial && text === part.published)) return;
    part.published = text;
    part.publishedAt = now;
    await publish(stream.id, kind, text, partial);
  }

  async function finishStream() {
    if (!stream) return;
    for (const [kind, part] of stream.fields) {
      await publishStream(kind, part, false);
      if (part.published !== undefined) streamedFields.add(`${stream.id}:${kind}`);
    }
    stream = undefined;
  }

  return async (message, combinedUsage) => {
    if (message.parent_tool_use_id) return;
    if (message.type === 'assistant' && isClaudeNoResponseMarker(message.message)) return;
    const requesting = projectPromptId && message.type === 'system' && message.subtype === 'status' && message.status === 'requesting';
    if (requesting || (message.type === 'assistant' && !message.error) || message.type === 'stream_event' || message.type === 'result') {
      const ids = Array.isArray(message.user_message_uuids) ? message.user_message_uuids : [];
      const inputIds = [...new Set([...ids, message.user_message_uuid])].filter(id => submitted.has(id));
      // The SDK lists the turn's inputs in order before each model request. A follow-up
      // may join an existing turn or lead a new one if the previous reply already ended.
      const admittedAt = requesting && new Date().toISOString();
      for (const id of inputIds) {
        if (acknowledged.has(id) || (requesting && id === projectPromptId)) continue;
        acknowledged.add(id);
        await emit({ type: 'chat-input', id, ...(requesting && { admittedAt }),
          ...(requesting && id !== inputIds[0] && { sameTurnAs: inputIds[0] }) });
      }
      if (message.type === 'result') {
        const complete = message.subtype === 'success' && !message.is_error;
        const handoff = takeHandoff?.(inputIds, complete);
        if (complete) await finishStream();
        stream = undefined;
        await emit({ type: 'chat-turn', inputIds, status: complete ? 'completed' : 'failed',
          assistantIds: [...assistantIds], ...(assistantId && { assistantId }),
          ...(handoff && { handoff }),
          ...((combinedUsage || message.usage) && { usage: combinedUsage ?? sdkTurnUsage(message.usage, complete) }),
          ...(complete && typeof message.result === 'string' && { output: message.result.slice(0, maxChatText) }) });
        assistantIds.clear();
        assistantId = undefined;
        return;
      }
    }

    if (message.type === 'stream_event') {
      const frame = message.event;
      if (frame?.type === 'message_start') {
        const id = frame.message?.model === '<synthetic>' ? undefined : workerMessageId(frame.message?.id);
        if (id) assistantIds.add(id);
        stream = id ? { id, fields: new Map() } : undefined;
      } else if (stream && frame?.type === 'message_stop') {
        await finishStream();
      } else if (stream && frame?.type === 'content_block_start') {
        const kind = frame.content_block?.type;
        if (!Object.hasOwn(chatEvents, kind) || typeof frame.content_block[kind] !== 'string') return;
        const part = stream.fields.get(kind) ?? { blocks: new Map(), publishedAt: -Infinity };
        stream.fields.set(kind, part);
        part.blocks.set(frame.index, visibleText(kind, frame.content_block[kind]));
        await publishStream(kind, part, true);
      } else if (stream && frame?.type === 'content_block_delta') {
        const kind = chatDeltaKinds.get(frame.delta?.type);
        const part = stream.fields.get(kind);
        if (!part?.blocks.has(frame.index) || typeof frame.delta[kind] !== 'string') return;
        const previous = part.blocks.get(frame.index);
        part.blocks.set(frame.index, visibleText(kind, previous + frame.delta[kind]));
        await publishStream(kind, part, true);
      }
      return;
    }
    if (message.type !== 'assistant' || message.error || completedFrames.has(message.uuid)) return;
    const modelMessageId = workerMessageId(message.message?.id);
    if (modelMessageId) assistantIds.add(modelMessageId);
    const id = modelMessageId ?? workerMessageId(message.uuid);
    if (!id) return;
    if (message.uuid) completedFrames.add(message.uuid);
    for (const kind of Object.keys(chatEvents)) {
      const key = `${id}:${kind}`;
      if (streamedFields.has(key) || (id === stream?.id && stream.fields.get(kind)?.published !== undefined)) continue;
      const text = message.message.content.filter(block => block.type === kind && typeof block[kind] === 'string')
        .map(block => block[kind]).join('\n');
      if (!text.trim()) continue;
      const previous = completedFields.get(key);
      const combined = visibleText(kind, previous ? `${previous}\n${text}` : text);
      completedFields.set(key, combined);
      await publish(id, kind, combined, false);
    }
  };
}
