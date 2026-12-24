import type { IncomingMessage, ServerResponse } from 'node:http';
import { forwardChat, type ChatForwardOptions } from '../../typed/worker/gateway-forward-chat.js';

declare const request: IncomingMessage;
declare const response: ServerResponse;
const options: ChatForwardOptions = {
  upstream: new URL('https://model.invalid/v1/chat/completions'),
  model: 'fixed-model',
  apiKey: 'fixture',
  scope: new AbortController().signal,
  acceptsImages: false,
  reasoningReplay: new Map([['tool-1', 'saved']]),
  excludedTools: new Set(['inactive']),
  chatFormat: { singleSystem: false },
  onReasoning({ id, text }) { return id?.concat(text); },
  finishReasoning(id, text, toolIds, replayText, signal) {
    signal.throwIfAborted();
    const saved: string | undefined = replayText;
    const tools: string[] = toolIds;
    void [id, text, tools, saved];
  },
};
const forwarded: Promise<void> = forwardChat(request, response, options);
void forwarded;

// @ts-expect-error Replay data must map each tool ID to the original reasoning text.
forwardChat(request, response, { ...options, reasoningReplay: new Map([['tool-1', 42]]) });
// @ts-expect-error System-message compatibility is a per-gateway boolean.
forwardChat(request, response, { ...options, chatFormat: { singleSystem: 'auto' } });
// @ts-expect-error Reasoning completion receives the cancellation signal of the current request.
options.finishReasoning?.('message', 'shown', ['tool-1'], 'original');
