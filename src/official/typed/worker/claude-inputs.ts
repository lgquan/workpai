import { addAbortListener } from 'node:events';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChatInputMessage } from './chat-input.js';

type PromptId = NonNullable<SDKUserMessage['uuid']>;
type Content = SDKUserMessage['message']['content'];
type ContentBlocks = Exclude<Content, string>;
type Image = Extract<ContentBlocks[number], { type: 'image' }>;
export type WorkerImage = { type: 'image'; source: Extract<Image['source'], { type: 'base64' }> };
type InputStream = AsyncGenerator<SDKUserMessage, void>;

function sdkUserContent(
  text: string, replyGuidance?: string, images: readonly WorkerImage[] = [], nativeInstructions: readonly string[] = [],
): Content {
  if (!replyGuidance && !images.length && !nativeInstructions.length) return text;
  const blocks: ContentBlocks = [{ type: 'text', text }, ...images];
  for (const instruction of nativeInstructions) blocks.push({ type: 'text', text: instruction });
  if (replyGuidance) blocks.push({ type: 'text', text: `<voice-reply-guidance>\n${replyGuidance}\n</voice-reply-guidance>` });
  return blocks;
}

// Only a one-shot memory request can omit the set shared with the transcript.
export function sdkInputs(prompt: string, promptId: undefined, messages: undefined, signal: AbortSignal): InputStream;
export function sdkInputs(
  prompt: string, promptId: PromptId | undefined, messages: AsyncIterable<ChatInputMessage> | undefined, signal: AbortSignal,
  submitted: Set<string>, verbatimPrompt?: boolean, replyGuidance?: string, images?: readonly WorkerImage[],
  onInputSubmitted?: (id: PromptId) => void | Promise<void>, nativeInstructions?: readonly string[],
): InputStream;
export async function* sdkInputs(
  prompt: string, promptId: PromptId | undefined, messages: AsyncIterable<ChatInputMessage> | undefined, signal: AbortSignal,
  submitted = new Set<string>(), verbatimPrompt = false, replyGuidance?: string, images?: readonly WorkerImage[],
  onInputSubmitted?: (id: PromptId) => void | Promise<void>, nativeInstructions?: readonly string[],
): InputStream {
  if (promptId) {
    await onInputSubmitted?.(promptId);
    submitted.add(promptId);
  }
  yield { type: 'user', session_id: '', parent_tool_use_id: null, ...(promptId && { uuid: promptId }),
    ...(verbatimPrompt && { client_composed: true, origin: { kind: 'human' } }),
    message: { role: 'user', content: sdkUserContent(prompt, replyGuidance, images, nativeInstructions) } };
  if (!messages || signal.aborted) return;
  const iterator = messages[Symbol.asyncIterator]();
  try {
    while (!signal.aborted) {
      const stopped = Promise.withResolvers<{ done: true }>();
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
