import type { IncomingMessage, Server } from 'node:http';
import { listenFetchCompatiblePort } from '../../typed/fetch-port.js';
import { startWorkerGateway, type WorkerGateway, type WorkerGatewayOptions } from '../../typed/worker/gateway.js';
import { fetchModel, removeExcludedTools, requestBody } from '../../typed/worker/gateway-http.js';
import { hasText, objectRecord, propertyRecord, safelyNotify } from '../../typed/worker/gateway-values.js';

declare const server: Server;
declare const request: IncomingMessage;
const port: Promise<number> = listenFetchCompatiblePort(server, '127.0.0.1');
const body: unknown = await requestBody(request);
const model = objectRecord(body)?.model;
const observe = (value: string) => value.length;
if (hasText(model)) safelyNotify(observe, model);
const code: unknown = propertyRecord(request)?.code;
void code;
removeExcludedTools(body, new Set(['inactive']));
const options: WorkerGatewayOptions = {
  baseUrl: 'https://model.invalid/v1', model: 'fixed', apiKey: 'fixture',
  reasoning: { effort: 'high' }, signal: AbortSignal.timeout(1000),
  onReasoningEnd({ id, text, replay }) {
    const saved: string | undefined = replay?.get('tool-1');
    void [id, text, saved];
  },
};
const gateway: WorkerGateway = await startWorkerGateway(options);
const closing: Promise<void> = gateway.close();
void startWorkerGateway({ ...options, protocol: 'anthropic-messages', captureNativeUsage: true });
void [port, closing];

// @ts-expect-error Port allocation requires a TCP server.
listenFetchCompatiblePort(request, 'localhost');
// @ts-expect-error A parsed request body must be checked before accessing the model.
void body.model;
// @ts-expect-error Checking the JSON envelope does not establish a string model.
safelyNotify(observe, model);
// @ts-expect-error A numeric event cannot be passed to a string observer.
safelyNotify(observe, 42);
// @ts-expect-error The exclusion set contains tool names.
removeExcludedTools(body, new Set([0]));
// @ts-expect-error The transport accepts the resolved URL.
void fetchModel(options.baseUrl, { method: 'POST' });
void startWorkerGateway({ ...options, protocol: 'openai-responses' });
// @ts-expect-error Unknown protocols must never fall back to Chat.
void startWorkerGateway({ ...options, protocol: 'unrecognized' });
// @ts-expect-error The token limit must be numeric.
void startWorkerGateway({ ...options, maxTokens: '100' });
// @ts-expect-error A request scope is aborted by the gateway, not by its callers.
void startWorkerGateway({ ...options, scope: new AbortController().signal });
