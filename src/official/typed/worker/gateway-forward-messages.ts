import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { beginGatewayActivity, type GatewayActivity } from './gateway-activity.js';
import { GatewayInputError, providerReportedPrice } from './gateway-chat.js';
import { apiError, forwardUpstreamError, json, upstreamError } from './gateway-errors.js';
import { fetchModel, removeExcludedTools, requestBody, type GatewayForwardOptions } from './gateway-http.js';
import { messageOutputKind, observeMessagesJson, observeMessagesStream } from './gateway-messages.js';
import { hasText, objectRecord, safelyNotify } from './gateway-values.js';
import { sdkTurnUsage, type UsageTotal } from './usage.js';

export interface MessagesForwardOptions extends GatewayForwardOptions {
  auth: 'bearer' | 'api-key';
  path: '/v1/messages' | '/v1/messages/count_tokens';
  captureNativeUsage: boolean;
}

function turnUsage(usage: Record<string, unknown>, completed: boolean): UsageTotal {
  const numeric = (value: unknown) => typeof value === 'number' ? value : undefined;
  return sdkTurnUsage({
    input_tokens: numeric(usage.input_tokens),
    output_tokens: numeric(usage.output_tokens),
    cache_read_input_tokens: numeric(usage.cache_read_input_tokens),
    cache_creation_input_tokens: numeric(usage.cache_creation_input_tokens),
    output_tokens_details: { thinking_tokens: numeric(objectRecord(usage.output_tokens_details)?.thinking_tokens) },
  }, completed);
}

export async function forwardMessages(request: IncomingMessage, response: ServerResponse, {
  upstream, model, apiKey, maxTokens, scope, auth, path, onUsage, captureNativeUsage,
  onModelActivity, onRequest, onReceipt, onReasoningRejection, excludedTools, canUseSkill,
}: MessagesForwardOptions): Promise<void> {
  const disconnect = new AbortController();
  const signal = AbortSignal.any([scope, disconnect.signal]);
  const onClose = () => { if (!response.writableFinished) disconnect.abort(); };
  response.once('close', onClose);
  let activity: GatewayActivity | undefined;
  let usage: Record<string, unknown> = {};
  let attempted = false;
  let completed = false;

  function readMessageUsage(message: Record<string, unknown> | undefined): void {
    const raw = message?.usage ?? {};
    usage = objectRecord(raw) ?? {};
    const price = providerReportedPrice(raw, message);
    if (price) {
      // The original adapter fails if it cannot attach a price to a primitive usage value.
      if (typeof raw !== 'object') throw new TypeError('Invalid model usage.');
      usage.reportedPrice = price;
    }
  }

  try {
    const body = objectRecord(await requestBody(request, canUseSkill));
    if (!body) throw new GatewayInputError('模型请求无效。');
    removeExcludedTools(body, excludedTools);
    if (model) body.model = model;
    if (path === '/v1/messages' && maxTokens && typeof body.max_tokens === 'number' && Number.isSafeInteger(body.max_tokens)) {
      body.max_tokens = Math.min(maxTokens, body.max_tokens);
    }
    const target = new URL(upstream);
    target.pathname = `${upstream.pathname.replace(/\/+$/, '')}${path}`;
    target.search = new URL(request.url ?? '', 'http://localhost').searchParams.get('beta') === 'true' ? '?beta=true' : '';
    const headers = new Headers({ 'content-type': 'application/json' });
    for (const name of ['accept', 'anthropic-version', 'anthropic-beta', 'user-agent']) {
      const value = request.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    headers.set(auth === 'bearer' ? 'authorization' : 'x-api-key', auth === 'bearer' ? `Bearer ${apiKey}` : apiKey);
    signal.throwIfAborted();
    if (path === '/v1/messages') {
      attempted = true;
      activity = beginGatewayActivity({ onModelActivity, onRequest, onReceipt, body });
    }
    const remote = await fetchModel(target, {
      method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual',
    });
    activity?.headers(remote.status);
    if (remote.status >= 300 && remote.status < 400) {
      await remote.body?.cancel();
      json(response, 400, apiError('invalid_request_error', '模型地址返回了重定向，请在模型页填写最终地址。'));
      return;
    }
    if (!remote.ok) {
      await forwardUpstreamError(response, remote, signal, {
        modelRequest: path === '/v1/messages', effortRequested: hasText(objectRecord(body.output_config)?.effort), onReasoningRejection,
      });
      return;
    }
    const contentType = remote.headers.get('content-type');
    const observeUsage = path === '/v1/messages' && captureNativeUsage === true && typeof onUsage === 'function';
    response.writeHead(remote.status, {
      'Content-Type': contentType ?? 'application/json',
      'Cache-Control': 'no-store',
    });
    if (remote.body) {
      // Node fetch returns a node:stream/web stream, though DOM and Node disagree on pipeThrough.
      const source = Readable.fromWeb(remote.body as NodeReadableStream<Uint8Array>);
      if ((activity || observeUsage) && (/^text\/event-stream(?:\s*;|$)/iu.test(contentType ?? '') || !contentType && body.stream === true)) {
        let terminalUsage = false;
        let messageOpen = false;
        await pipeline(source, (bytes: AsyncIterable<Uint8Array>) => observeMessagesStream(bytes, (value, arrivedAt) => {
          const event = objectRecord(value);
          if (!event) return;
          if (event.type === 'message_start') {
            messageOpen = true;
            const message = objectRecord(event.message);
            activity?.assistant(message?.id);
            readMessageUsage(message);
          } else if (event.type === 'content_block_start') {
            activity?.toolCall(event.content_block);
          } else if (event.type === 'message_delta') {
            activity?.stopReason(objectRecord(event.delta)?.stop_reason);
            const delta = objectRecord(event.usage);
            const output = delta?.output_tokens;
            if (typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) terminalUsage = true;
            const details = { ...objectRecord(usage.output_tokens_details), ...objectRecord(delta?.output_tokens_details) };
            usage = { ...usage, ...delta, output_tokens_details: details };
            const price = providerReportedPrice(event.usage, event, event.message);
            if (price) usage.reportedPrice = price;
          } else if (event.type === 'message_stop') {
            messageOpen = false;
            completed = terminalUsage;
            activity?.report(turnUsage(usage, terminalUsage), terminalUsage, true);
          }
          const kind = messageOutputKind(event);
          if (kind) activity?.output(arrivedAt, kind);
        }), response, { signal });
        if (messageOpen) activity?.failure(undefined, false);
      } else if (activity || observeUsage) {
        await pipeline(source, (bytes: AsyncIterable<Uint8Array>) => observeMessagesJson(bytes, value => {
          const message = objectRecord(value);
          if (!message) return;
          activity?.assistant(message.id);
          activity?.stopReason(message.stop_reason);
          for (const block of Array.isArray(message.content) ? message.content : []) activity?.toolCall(block);
          readMessageUsage(message);
          completed = true;
          activity?.report(turnUsage(usage, true), true);
        }), response, { signal });
      } else {
        await pipeline(source, response, { signal });
      }
    } else response.end();
  } catch (error) {
    if (!scope.aborted) activity?.failure(error, disconnect.signal.aborted);
    if (signal.aborted || response.destroyed) return;
    if (response.headersSent) response.destroy();
    else if (error instanceof GatewayInputError) {
      request.resume();
      const status = error.cause === 413 ? 413 : 400;
      json(response, status, apiError(status === 413 ? 'request_too_large' : 'invalid_request_error', error.message));
    } else upstreamError(response);
  } finally {
    response.removeListener('close', onClose);
    if (!completed) activity?.report(turnUsage(usage, false), false);
    activity?.end(response.statusCode);
    if (attempted && captureNativeUsage === true && typeof onUsage === 'function') {
      const price = usage.reportedPrice ?? providerReportedPrice(usage);
      safelyNotify(onUsage, { ...turnUsage(usage, completed), ...(price ? { reportedPrice: price } : {}) });
    }
  }
}
