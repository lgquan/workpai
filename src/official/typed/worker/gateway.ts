import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { listenFetchCompatiblePort } from '../fetch-port.js';
import { isXiaomiReasoningRoute, usesChatReasoningReplay } from './gateway-chat.js';
import type { WorkerProtocol } from './models.js';
import { createResponsesReplay, type ResponsesReplay } from './gateway-responses-replay.js';
import { responsesEndpoint } from './gateway-responses-endpoint.js';
import { forwardResponses } from './gateway-forward-responses.js';
import { apiError, json } from './gateway-errors.js';
import { forwardChat, type ChatForwardOptions } from './gateway-forward-chat.js';
import { forwardMessages, type MessagesForwardOptions } from './gateway-forward-messages.js';
import type { GatewayForwardOptions } from './gateway-http.js';

export interface WorkerGatewayOptions extends Omit<GatewayForwardOptions, 'upstream' | 'scope' | 'canUseSkill'> {
  baseUrl: string;
  protocol?: WorkerProtocol;
  auth?: MessagesForwardOptions['auth'];
  acceptsImages?: boolean;
  signal?: AbortSignal;
  captureNativeUsage?: boolean;
  reasoning?: string | { effort: string };
  responsesReplay?: ResponsesReplay;
  reasoningReplay?: Map<string, string>;
  onReasoning?: ChatForwardOptions['onReasoning'];
  onReasoningEnd?: (event: { id: string | undefined; text: string; replay?: Map<string, string> }) => unknown;
}

export interface WorkerGateway {
  baseUrl: string;
  apiKey: string;
  setSkillFilter(filter: (name: string) => boolean): void;
  close(): Promise<void>;
}

const host = '127.0.0.1';

function modelEndpoint(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError('模型的 API 地址无效。');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
    url.username || url.password || url.search || url.hash) {
    throw new TypeError('模型的 API 地址无效。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

function matches(secret: Buffer, value: unknown): boolean {
  return typeof value === 'string' && value.length === secret.length &&
    Buffer.byteLength(value) === secret.length && timingSafeEqual(secret, Buffer.from(value));
}

function authenticated(request: IncomingMessage, secret: Buffer): boolean {
  const bearer = /^Bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '')?.[1];
  return matches(secret, request.headers['x-api-key']) || matches(secret, bearer);
}

export async function startWorkerGateway({
  baseUrl, apiKey, model, maxTokens, acceptsImages = false, signal, onUsage, onModelActivity, onRequest, onReceipt,
  protocol = 'openai-completions', auth = 'api-key', captureNativeUsage = false, reasoning,
  responsesReplay, reasoningReplay = new Map<string, string>(), onReasoning, onReasoningEnd, onReasoningRejection, excludedTools,
}: WorkerGatewayOptions): Promise<WorkerGateway> {
  const messages = protocol === 'anthropic-messages';
  const chat = protocol === 'openai-completions';
  if (!messages && !chat && protocol !== 'openai-responses') throw new TypeError('模型协议无效。');
  const endpoint = modelEndpoint(baseUrl);
  const upstream = protocol === 'openai-responses' ? responsesEndpoint(endpoint.href) : endpoint;
  if (!messages && (typeof model !== 'string' || !model.trim())) throw new TypeError('模型不能为空。');
  if (chat) {
    const path = upstream.pathname.replace(/\/+$/, '');
    if (!path.endsWith('/chat/completions')) upstream.pathname = `${path}/chat/completions`;
  }
  const xiaomi = chat && isXiaomiReasoningRoute(model, upstream);
  const replayThinking = chat && usesChatReasoningReplay(model, upstream, reasoning);
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
    throw new TypeError('模型的输出 Token 上限无效。');
  }
  signal?.throwIfAborted();

  const scope = new AbortController();
  const secret = randomBytes(32).toString('base64url');
  const expected = Buffer.from(secret);
  const active = new Set<Promise<void>>();
  const chatFormat = { singleSystem: false };
  if (protocol === 'openai-responses') responsesReplay ??= createResponsesReplay();
  let pendingReplay = Promise.resolve();
  let canUseSkill: GatewayForwardOptions['canUseSkill'];

  const finishReasoning: NonNullable<ChatForwardOptions['finishReasoning']> = (id, text, toolIds, replayText, requestSignal) => {
    if (replayText === undefined || !toolIds.length) {
      if (text) return onReasoningEnd?.({ id, text });
      return;
    }
    const saved = pendingReplay.then(async () => {
      requestSignal.throwIfAborted();
      const replay = new Map(reasoningReplay);
      for (const toolId of toolIds) {
        const previous = replay.get(toolId);
        if (previous !== undefined && previous !== replayText) throw new Error('Model reused a tool ID with different reasoning.');
        if (replayText || xiaomi) replay.set(toolId, replayText);
      }
      const changed = replay.size !== reasoningReplay.size;
      if (text || changed) await onReasoningEnd?.({ id, text, ...(changed && { replay }) });
      if (changed) for (const toolId of toolIds) reasoningReplay.set(toolId, replayText);
    });
    pendingReplay = saved.catch(() => {});
    return saved;
  };

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, (request, response) => {
    if (!authenticated(request, expected)) {
      request.resume();
      json(response, 401, apiError('authentication_error', 'Worker 网关凭据无效。'));
      return;
    }
    const path = request.url?.split('?', 1)[0];
    if (request.method !== 'POST' || (path !== '/v1/messages' && (!messages || path !== '/v1/messages/count_tokens'))) {
      request.resume();
      json(response, 404, apiError('not_found_error', 'Worker 网关支持 /v1/messages。'));
      return;
    }
    const shared: GatewayForwardOptions = {
      upstream, model, apiKey, maxTokens, scope: scope.signal, onUsage, onModelActivity, onRequest, onReceipt,
      onReasoningRejection, excludedTools, canUseSkill,
    };
    let operation: Promise<void>;
    if (messages) {
      operation = forwardMessages(request, response, { ...shared, captureNativeUsage, auth, path });
    } else if (chat) {
      operation = forwardChat(request, response, {
        ...shared, acceptsImages, reasoning, reasoningReplay, onReasoning, chatFormat,
        finishReasoning: onReasoningEnd || replayThinking ? finishReasoning : undefined,
      });
    } else if (responsesReplay) {
      operation = forwardResponses(request, response, {
        ...shared, acceptsImages, reasoning, onReasoning, onReasoningEnd, responsesReplay,
      });
    } else {
      json(response, 400, apiError('invalid_request_error', '模型协议无效。'));
      return;
    }
    active.add(operation);
    operation.then(() => active.delete(operation), () => active.delete(operation));
  });

  const port = await listenFetchCompatiblePort(server, host);
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    signal?.removeEventListener('abort', close);
    scope.abort();
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    closing = Promise.allSettled([stopped, ...active]).then(() => undefined);
    return closing;
  }
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  return { baseUrl: `http://${host}:${port}`, apiKey: secret, close,
    setSkillFilter(filter) { canUseSkill = filter; } };
}
