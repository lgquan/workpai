import type { IncomingMessage, ServerResponse } from 'node:http';
import { forwardMessages, type MessagesForwardOptions } from '../../typed/worker/gateway-forward-messages.js';

declare const request: IncomingMessage;
declare const response: ServerResponse;
const options: MessagesForwardOptions = {
  upstream: new URL('https://model.invalid'), model: 'test', apiKey: 'fixture',
  scope: new AbortController().signal, auth: 'api-key', path: '/v1/messages', captureNativeUsage: true,
  excludedTools: new Set(['unused']),
  onUsage(usage) {
    const complete: boolean = usage.complete;
    const output: number | undefined = usage.outputTokens;
    void [complete, output];
  },
};
const result: Promise<void> = forwardMessages(request, response, options);
void result;
void forwardMessages(request, response, { ...options, auth: 'bearer', path: '/v1/messages/count_tokens' });

// @ts-expect-error Only the Messages and count_tokens paths are forwarded by this adapter.
void forwardMessages(request, response, { ...options, path: '/v1/chat/completions' });
// @ts-expect-error Upstream authentication is selected from the supported header schemes.
void forwardMessages(request, response, { ...options, auth: 'basic' });
// @ts-expect-error Native usage capture requires an explicit boolean.
void forwardMessages(request, response, { ...options, captureNativeUsage: 'true' });
