import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { createChatInput } from '../../typed/worker/chat-input.js';
import { sdkInputs, type WorkerImage } from '../../typed/worker/claude-inputs.js';

const id = randomUUID();
const signal = new AbortController().signal;
const queue = createChatInput({ id }, [], signal);
queue.push({ id: randomUUID(), text: 'follow-up', replyGuidance: 'brief' });
const submitted = new Set<string>();
const readonlySubmitted: ReadonlySet<string> = submitted;
const image: WorkerImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } };
const stream: AsyncIterable<SDKUserMessage> = sdkInputs('first', id, queue, signal, submitted, true, undefined, [image],
  async messageId => { submitted.has(messageId); }, ['skill']);
const memory: AsyncIterable<SDKUserMessage> = sdkInputs('organize', undefined, undefined, signal);
queue.settle([id]);
void [stream, memory];

// @ts-expect-error Follow-ups must have message text.
queue.push({ id });
// @ts-expect-error The SDK identifies prompts with UUIDs.
queue.push({ id: 'arbitrary', text: 'test' });
// @ts-expect-error A run with related messages needs the shared submission set.
sdkInputs('first', id, queue, signal);
// @ts-expect-error Read-only submission sets cannot acknowledge the follow-up.
sdkInputs('first', id, queue, signal, readonlySubmitted);
// @ts-expect-error The worker sends inline images, not URL sources.
sdkInputs('first', id, queue, signal, submitted, false, '', [{ type: 'image', source: { type: 'url', url: 'https://example.invalid' } }]);
// @ts-expect-error Unsupported image formats must be converted before entering the stream.
image.source.media_type = 'image/svg+xml';
// @ts-expect-error Receipt handlers are called with the prompt ID.
sdkInputs('first', id, queue, signal, submitted, true, '', [], (inputId: number) => {});
