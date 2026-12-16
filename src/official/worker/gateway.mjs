import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { Agent, Dispatcher1Wrapper } from 'undici';
import { listenFetchCompatiblePort } from '../fetch-port.mjs';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  chatReasoningContent, chatUsage, fromChatResponse, GatewayInputError, isXiaomiReasoningRoute, MissingXiaomiReasoningHistory,
  providerReportedPrice,
  streamChatResponse, toChatRequest, usesChatReasoningReplay, validateReplayToolIds,
} from './gateway-chat.mjs';
import { measureRequestContext } from './context-usage.mjs';
import { workerMessageId, sdkTurnUsage } from './usage.mjs';

// Node 24 fetch uses the legacy dispatcher interface. Scope these limits to model HTTP only.
const modelDispatcher = new Dispatcher1Wrapper(new Agent({
  headersTimeout: 10 * 60_000,
  bodyTimeout: 10 * 60_000, // Inactivity between reads, not the duration of a generation.
  allowH2: false,
}));
const sdkIdleMs = 5 * 60_000;
const host = '127.0.0.1';
const maxRequestBytes = 16 * 1024 * 1024;
const maxErrorBytes = 16 * 1024;
const maxObservedLine = 64 * 1024;
const outputActivityInterval = 5_000;
const reasoningUpdateInterval = 100;
const maxReplayReasoning = 2 * 1024 * 1024;
const hasText = value => typeof value === 'string' && value.length > 0;

function modelEndpoint(baseUrl) {
  let url;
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

function matches(secret, value) {
  return typeof value === 'string' && value.length === secret.length &&
    Buffer.byteLength(value) === secret.length && timingSafeEqual(secret, Buffer.from(value));
}

function authenticated(request, secret) {
  const bearer = /^Bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '')?.[1];
  return matches(secret, request.headers['x-api-key']) || matches(secret, bearer);
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function apiError(type, message) {
  return { type: 'error', error: { type, message } };
}

function upstreamError(response, status) {
  const known = {
    400: ['invalid_request_error', '上游模型拒绝了请求，请检查模型协议和工具调用支持。'],
    401: ['authentication_error', '上游模型认证失败，请检查模型提供商的凭据。'],
    402: ['billing_error', '上游模型账户或额度不可用。'],
    403: ['permission_error', '上游模型没有访问权限，请检查模型提供商配置。'],
    404: ['not_found_error', '上游模型或 API 路径不存在，请检查模型提供商配置。'],
    413: ['request_too_large', '请求超过上游模型允许的大小。'],
    422: ['invalid_request_error', '上游模型拒绝了请求，请检查模型协议和工具调用支持。'],
    429: ['rate_limit_error', '上游模型达到频率或额度限制，请稍后重试。'],
    503: ['overloaded_error', '上游模型暂时不可用，请稍后重试。'],
    529: ['overloaded_error', '上游模型暂时不可用，请稍后重试。'],
  }[status];
  const [type, message] = known ?? ['api_error', '无法连接上游模型，请检查模型提供商和网络后重试。'];
  json(response, known ? status : 502, apiError(type, message));
}

const contextErrorCodes = new Set([
  'context_length_exceeded', 'context_window_exceeded', 'contextwindowexceedederror',
  'invalidparameter.contextwindowexceeded', 'prompt_too_long',
]);
const contextErrorText = /\b(?:prompt is too long|maximum context length|exceeds? (?:the |its |the model's )?context window)\b/iu;
const reasoningParameter = /^(?:reasoning_effort|output_config\.effort)$/iu;
const rejectedEffortField = /\b(?:invalid|unsupported|unknown|unrecognized|does not support|doesn't support)\s*(?:(?:value for|field|parameter)\s*)?[:=]?\s*["'`]?\b(?:reasoning_effort|output_config\.effort)\b/iu;
const rejectedEffortValue = /\b(?:reasoning_effort|output_config\.effort)\b["'`]?(?:\s+specified in (?:the|this) request)?\s*[:=]?\s*(?:["'`][\w-]+["'`]\s*)?(?:(?:is|was)\s+)?(?:invalid\b|unsupported\b|not (?:supported|allowed|valid)\b|must be one of\b)/iu;
export const reasoningRejectionMessage = '上游模型拒绝了当前推理档位，请选择该模型支持的档位。';

async function readUpstreamError(remote, signal) {
  const contentType = remote.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!remote.body || !(contentType === 'application/json' || contentType?.endsWith('+json'))
      || Number(remote.headers.get('content-length')) > maxErrorBytes) return undefined;
  const reader = remote.body.getReader();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  deadline.addEventListener('abort', cancel, { once: true });
  try {
    const chunks = [];
    let bytes = 0;
    while (!deadline.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxErrorBytes) return undefined;
      chunks.push(value);
    }
    if (deadline.aborted) return undefined;
    const body = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    return body?.error ?? body;
  } catch {
    return undefined;
  } finally {
    deadline.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function rejectsSystemPlacement(message, lastRole) {
  if (/\b(?:only (?:one|a single)|at most one) system message\b|\bmultiple system messages (?:are )?not (?:supported|allowed)\b/iu.test(message)) return true;
  if (/\bsystem (?:messages?|role) (?:must|can only|should|are only allowed|is only allowed) (?:be |appear |occur |come )?(?:the |at the )?(?:first|beginning|start)\b/iu.test(message)) return true;
  if (/(?:仅支持|只允许|只支持)一条(?:系统|system)消息|(?:系统|system)消息必须(?:在|放在|位于)(?:开头|首位|第一位)/iu.test(message)) return true;
  return lastRole === 'system' && /\b(?:last|final) message (?:must|should) (?:be (?:a |an )?|have role )?["']?(?:user|tool)\b/iu.test(message);
}

async function forwardUpstreamError(response, remote, signal, {
  modelRequest = true, effortRequested, onReasoningRejection, inlineSystemLastRole,
} = {}) {
  if (modelRequest && [400, 413, 422].includes(remote.status)) {
    const detail = await readUpstreamError(remote, signal);
    if (signal.aborted) return;
    const message = typeof detail?.message === 'string' ? detail.message : '';
    if ([detail?.code, detail?.type].some(code => typeof code === 'string' && contextErrorCodes.has(code.toLowerCase()))
        || contextErrorText.test(message)) {
      // Let Claude's compaction recovery recognize the error without forwarding provider data.
      json(response, 400, apiError('invalid_request_error', 'Prompt is too long'));
      return;
    }
    if (effortRequested && remote.status !== 413 && (
      [detail?.param, detail?.parameter, detail?.field].some(field => typeof field === 'string' && reasoningParameter.test(field))
      || rejectedEffortField.test(message.slice(0, 768)) || rejectedEffortValue.test(message.slice(0, 768))
    )) {
      safelyNotify(onReasoningRejection);
      json(response, remote.status, apiError('invalid_request_error', reasoningRejectionMessage));
      return;
    }
    if (inlineSystemLastRole && remote.status !== 413 && rejectsSystemPlacement(message.slice(0, 768), inlineSystemLastRole)) {
      return 'retry-single-system';
    }
  }
  await remote.body?.cancel().catch(() => {});
  if (!signal.aborted) upstreamError(response, remote.status);
}

async function requestBody(request) {
  const chunks = [];
  let size = 0;
  // Keep the socket available for a 413 if the limit is crossed mid-upload.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new GatewayInputError('请求超过网关允许的大小。', { cause: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size));
  } catch {
    throw new GatewayInputError('请求必须是有效的 JSON。');
  }
}

function safelyNotify(observer, event) {
  try {
    void Promise.resolve(observer?.(event)).catch(() => {});
  } catch {
    // Observers cannot interrupt model requests.
  }
}

function beginModelActivity(onModelActivity, onRequest, onReceipt, body, upstreamBody = body) {
  if (!onModelActivity && !onRequest && !onReceipt) return undefined;
  const requestId = randomUUID();
  const start = performance.now();
  const startedAt = Date.now();
  let attemptAt = startedAt;
  let headersAt;
  let diagnostic;
  let firstOutput;
  let lastOutput;
  let assistantId;
  let reported = false;
  let nextOutputAt = 0;
  let previousOutputKind;
  const timestamp = time => new Date(startedAt + Math.round(time - start)).toISOString();
  const latestMessage = Array.isArray(body?.messages) ? body.messages.at(-1) : undefined;
  const toolResultIds = latestMessage?.role === 'user' && Array.isArray(latestMessage.content)
    ? latestMessage.content.flatMap(block => block?.type === 'tool_result' && workerMessageId(block.tool_use_id)
      ? [block.tool_use_id] : []) : [];
  const emit = (type, time, details) => safelyNotify(onModelActivity, {
    type, requestId, at: timestamp(time), ...details,
    ...(type === 'start' && toolResultIds.length && { toolResultIds }),
  });
  emit('start', start, body.stream === false ? { nonStreaming: true } : undefined);
  return {
    retry() {
      // One SDK step can make a second upstream attempt with a compatible prompt.
      if (onReceipt) safelyNotify(onReceipt, { requestId: randomUUID(), startedAt: attemptAt, success: false });
      attemptAt = Date.now();
    },
    headers(status) {
      headersAt = performance.now();
      if (status === 408 || status === 504) diagnostic = 'headers-timeout';
    },
    stopReason(reason) {
      if (reason === 'max_tokens') diagnostic = 'output-limit';
    },
    failure(error, disconnected) {
      const code = error?.cause?.code ?? error?.code;
      if (code === 'UND_ERR_HEADERS_TIMEOUT') diagnostic = 'headers-timeout';
      else if (code === 'UND_ERR_BODY_TIMEOUT') diagnostic = 'idle-timeout';
      else if (disconnected) {
        // The SDK can close a silent stream before the transport timeout fires.
        if (performance.now() - (lastOutput ?? headersAt ?? start) >= sdkIdleMs) {
          diagnostic = headersAt === undefined ? 'headers-timeout' : 'idle-timeout';
        } else if (code === 'UND_ERR_SOCKET') diagnostic = 'stream-interrupted';
      } else if (headersAt === undefined) diagnostic = 'connection-failed';
      else diagnostic = 'stream-interrupted';
    },
    assistant(id) { assistantId ??= workerMessageId(id); },
    toolCall(block) {
      const toolUseId = block?.type === 'tool_use' && workerMessageId(block.id);
      if (toolUseId) safelyNotify(onModelActivity, {
        type: 'tool-call', requestId, at: timestamp(performance.now()), toolUseId, ...(assistantId && { assistantId }),
      });
    },
    output(now, outputKind) {
      firstOutput ??= now;
      lastOutput = now;
      if (now < nextOutputAt && outputKind === previousOutputKind) return;
      previousOutputKind = outputKind;
      nextOutputAt = now + outputActivityInterval;
      emit('output', now, { outputKind });
    },
    report(usage, complete, success = complete) {
      if (reported) return;
      reported = true;
      if (onReceipt) safelyNotify(onReceipt, { requestId, startedAt: attemptAt, usage, success });
      if (!onRequest) return;
      // Frames buffered in the same read have the same timestamp and provide no rate measurement.
      const duration = Math.round(lastOutput - firstOutput);
      safelyNotify(onRequest, {
        ...(complete && { context: measureRequestContext(upstreamBody, usage.inputTokens) }),
        requestId, startedAt: timestamp(start), finishedAt: timestamp(performance.now()),
        ...(assistantId && { assistantId }),
        ...(firstOutput !== undefined && { firstOutputAt: timestamp(firstOutput), lastOutputAt: timestamp(lastOutput) }),
        ...(duration > 0 && { outputDurationMs: duration }),
        ...(complete && duration > 0 && usage.outputTokens > 0 && {
          outputTokensPerSecond: usage.outputTokens * 1000 / duration,
        }),
        usage: { ...usage, complete: complete && usage.inputTokens !== undefined && usage.outputTokens !== undefined },
      });
    },
    end(httpStatus) {
      emit('end', performance.now(), {
        ...(httpStatus >= 400 && { httpStatus }),
        ...(diagnostic && { diagnostic }),
      });
    },
  };
}

function observeChatReasoning(previousTools, onReasoning, finishReasoning) {
  let text = '';
  let reportedText = '';
  let nextUpdate = 0;
  const displayText = () => text.replace(/[\uD800-\uDBFF]$/u, '');
  function notify(id, display) {
    if (display === reportedText) return;
    reportedText = display;
    safelyNotify(onReasoning, { id, text: display });
  }
  return {
    fragment(id, fragment) {
      text += fragment;
      const now = performance.now();
      if (now >= nextUpdate) {
        nextUpdate = now + reasoningUpdateInterval;
        notify(id, displayText());
      }
    },
    async complete(id, toolIds) {
      const display = displayText();
      notify(id, display);
      if (previousTools && toolIds.length) {
        validateReplayToolIds(toolIds, previousTools);
        if (text.length > maxReplayReasoning) throw new Error('Model reasoning is too large to replay.');
      }
      await finishReasoning(id, display, toolIds, previousTools && toolIds.length ? text : undefined);
    },
  };
}

function removeExcludedTools(body, excludedTools) {
  if (Array.isArray(body?.tools) && excludedTools?.size) {
    body.tools = body.tools.filter(tool => !excludedTools.has(tool?.name));
  }
}

function mergeSystemMessages(messages) {
  const content = messages.filter(message => message.role === 'system').map(message => message.content).join('\n\n');
  return [{ role: 'system', content }, ...messages.filter(message => message.role !== 'system')];
}

async function forwardChat(request, response, {
  upstream, model, apiKey, maxTokens, acceptsImages, scope, onUsage, onModelActivity, onRequest, onReceipt,
  reasoning, reasoningReplay, onReasoning, finishReasoning, onReasoningRejection, excludedTools, chatFormat,
}) {
  const disconnect = new AbortController();
  const signal = AbortSignal.any([scope, disconnect.signal]);
  const onClose = () => { if (!response.writableFinished) disconnect.abort(); };
  response.once('close', onClose);
  let attempted = false;
  let completed = false;
  let usage = {};
  let activity;

  try {
    const input = await requestBody(request);
    removeExcludedTools(input, excludedTools);
    const body = toChatRequest(input, model, upstream, maxTokens, acceptsImages, { reasoning, reasoningReplay });
    signal.throwIfAborted();
    const previousTools = usesChatReasoningReplay(model, upstream, reasoning)
      ? new Set(body.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []))
      : undefined;
    const thinking = previousTools || onReasoning || finishReasoning
      ? observeChatReasoning(previousTools, onReasoning, (id, text, toolIds, replayText) =>
        finishReasoning?.(id, text, toolIds, replayText, signal))
      : undefined;
    attempted = true;
    activity = beginModelActivity(onModelActivity, onRequest, onReceipt, input, body);
    const hasInlineSystem = body.messages.some((message, index) => index > 0 && message.role === 'system');
    const singleSystem = hasInlineSystem && chatFormat.singleSystem;
    const sendChat = async () => {
      const remote = await fetch(upstream, {
        dispatcher: modelDispatcher,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: body.stream ? 'text/event-stream' : 'application/json',
          ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
      activity?.headers(remote.status);
      return remote;
    };

    if (singleSystem) body.messages = mergeSystemMessages(body.messages);
    let remote = await sendChat();
    if (!remote.ok) {
      const options = { effortRequested: hasText(body.reasoning_effort), onReasoningRejection };
      const action = await forwardUpstreamError(response, remote, signal, {
        ...options, inlineSystemLastRole: hasInlineSystem && !singleSystem ? body.messages.at(-1).role : undefined,
      });
      if (action !== 'retry-single-system') return;
      body.messages = mergeSystemMessages(body.messages);
      signal.throwIfAborted();
      activity?.retry();
      remote = await sendChat();
      if (!remote.ok) {
        await forwardUpstreamError(response, remote, signal, options);
        return;
      }
      chatFormat.singleSystem = true;
    }
    if (!body.stream) {
      const result = await remote.json();
      usage = chatUsage(result?.usage);
      const price = providerReportedPrice(result?.usage, result);
      if (price) usage.reportedPrice = price;
      const answer = fromChatResponse(result, model);
      const readable = chatReasoningContent(result?.choices?.[0]?.message);
      if (readable) thinking?.fragment(answer.id, readable);
      await thinking?.complete(answer.id, answer.content.filter(block => block.type === 'tool_use').map(block => block.id));
      completed = true;
      activity?.assistant(answer.id);
      activity?.stopReason(answer.stop_reason);
      for (const block of answer.content) activity?.toolCall(block);
      activity?.report(usage, completed);
      json(response, 200, answer);
      return;
    }

    const send = async (type, fields) => {
      signal.throwIfAborted();
      if (type === 'message_start') activity?.assistant(fields.message.id);
      if (type === 'message_delta') activity?.stopReason(fields.delta.stop_reason);
      if (type === 'content_block_start') activity?.toolCall(fields.content_block);
      // Record the matching sample before the SDK can finish this turn.
      if (type === 'message_stop') activity?.report(usage, completed);
      if (!response.headersSent) {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-store',
          'X-Accel-Buffering': 'no',
        });
      }
      if (!response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)) {
        await once(response, 'drain', { signal });
      }
    };
    await streamChatResponse(remote.body, model, send, (actual, finished = false) => {
      usage = actual;
      completed = finished;
    }, activity?.output, thinking);
    response.end();
  } catch (error) {
    completed = false;
    if (!scope.aborted) activity?.failure(error, disconnect.signal.aborted);
    if (signal.aborted || response.destroyed) return;
    if (error instanceof GatewayInputError) {
      if (error instanceof MissingXiaomiReasoningHistory) safelyNotify(onReasoningRejection, error.message);
      request.resume();
      const status = error.cause === 413 ? 413 : 400;
      json(response, status, apiError(status === 413 ? 'request_too_large' : 'invalid_request_error', error.message));
    } else if (response.headersSent) {
      response.end(`event: error\ndata: ${JSON.stringify(apiError('api_error', '上游模型响应中断或格式无效。'))}\n\n`);
    } else {
      upstreamError(response);
    }
  } finally {
    response.removeListener('close', onClose);
    activity?.report(usage, false);
    activity?.end(response.statusCode);
    if (attempted && typeof onUsage === 'function') onUsage({ ...usage, complete: completed && usage.inputTokens !== undefined && usage.outputTokens !== undefined });
  }
}

function messageOutputKind(event) {
  const block = event?.type === 'content_block_start' ? event.content_block
    : event?.type === 'content_block_delta' ? event.delta : undefined;
  switch (block?.type) {
    case 'text':
    case 'text_delta': return hasText(block.text) ? 'text' : undefined;
    case 'thinking':
    case 'thinking_delta': return hasText(block.thinking) ? 'reasoning' : undefined;
    case 'redacted_thinking': return hasText(block.data) ? 'reasoning' : undefined;
    case 'input_json_delta': return hasText(block.partial_json) ? 'tool' : undefined;
    case 'tool_use':
    case 'server_tool_use': return block.input && typeof block.input === 'object' && Object.keys(block.input).length
      ? 'tool' : undefined;
    default: return undefined;
  }
}

async function* observeMessagesStream(source, onEvent) {
  const decoder = new TextDecoder();
  let pending = '';
  let data = '';
  let endedWithCR = false;
  // A null buffer skips an oversized event until its next blank line. The
  // probe never modifies bytes or waits for the full response.
  function appendLine(fragment) {
    return pending !== null && pending.length + fragment.length <= maxObservedLine ? pending + fragment : null;
  }
  for await (const bytes of source) {
    const arrivedAt = performance.now();
    const decoded = decoder.decode(bytes, { stream: true });
    if (decoded) {
      const text = endedWithCR && decoded.startsWith('\n') ? decoded.slice(1) : decoded;
      endedWithCR = text.endsWith('\r');
      const lines = text.split(/\r\n|[\r\n]/u);
      const trailing = lines.pop();
      for (const fragment of lines) {
        const line = appendLine(fragment);
        pending = '';
        if (line === '') {
          if (data) {
            let event;
            try { event = JSON.parse(data); } catch { /* Leave protocol handling to the SDK. */ }
            if (event) onEvent(event, arrivedAt);
          }
          data = '';
        } else if (line === null || data !== null && data.length + line.length > maxObservedLine) {
          data = null;
        } else if (data !== null && line.startsWith('data:')) {
          data += line.slice(5).replace(/^ /u, '') + '\n';
        }
      }
      pending = appendLine(trailing);
    }
    yield bytes;
  }
}

async function* observeMessagesJson(source, onMessage) {
  const chunks = [];
  let size = 0;
  for await (const bytes of source) {
    size += bytes.length;
    if (size <= maxObservedLine) chunks.push(bytes);
    else chunks.length = 0;
    yield bytes;
  }
  if (chunks.length) {
    let message;
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* Relay upstream bytes as received. */ }
    if (message?.type === 'message') onMessage(message);
  }
}

async function forwardMessages(request, response, {
  upstream, model, apiKey, maxTokens, scope, auth, path, onUsage, captureNativeUsage, onModelActivity, onRequest, onReceipt, onReasoningRejection, excludedTools,
}) {
  const disconnect = new AbortController();
  const signal = AbortSignal.any([scope, disconnect.signal]);
  const onClose = () => { if (!response.writableFinished) disconnect.abort(); };
  response.once('close', onClose);
  let activity;
  let usage = {};
  let attempted = false;
  let completed = false;
  try {
    const body = await requestBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new GatewayInputError('模型请求无效。');
    removeExcludedTools(body, excludedTools);
    if (model) body.model = model;
    if (path === '/v1/messages' && maxTokens && Number.isSafeInteger(body.max_tokens)) {
      body.max_tokens = Math.min(maxTokens, body.max_tokens);
    }
    const target = new URL(upstream);
    target.pathname = `${upstream.pathname.replace(/\/+$/, '')}${path}`;
    target.search = new URL(request.url, 'http://localhost').searchParams.get('beta') === 'true' ? '?beta=true' : '';
    const headers = new Headers({ 'content-type': 'application/json' });
    for (const name of ['accept', 'anthropic-version', 'anthropic-beta', 'user-agent']) {
      if (typeof request.headers[name] === 'string') headers.set(name, request.headers[name]);
    }
    headers.set(auth === 'bearer' ? 'authorization' : 'x-api-key', auth === 'bearer' ? `Bearer ${apiKey}` : apiKey);
    signal.throwIfAborted();
    if (path === '/v1/messages') {
      attempted = true;
      activity = beginModelActivity(onModelActivity, onRequest, onReceipt, body);
    }
    const remote = await fetch(target, {
      dispatcher: modelDispatcher, method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual',
    });
    activity?.headers(remote.status);
    if (remote.status >= 300 && remote.status < 400) {
      await remote.body?.cancel();
      json(response, 400, apiError('invalid_request_error', '模型地址返回了重定向，请在模型页填写最终地址。'));
      return;
    }
    if (!remote.ok) {
      await forwardUpstreamError(response, remote, signal, {
        modelRequest: path === '/v1/messages', effortRequested: hasText(body.output_config?.effort), onReasoningRejection,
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
      const source = Readable.fromWeb(remote.body);
      if ((activity || observeUsage) && (/^text\/event-stream(?:\s*;|$)/iu.test(contentType ?? '') || !contentType && body.stream === true)) {
        let terminalUsage = false;
        let messageOpen = false;
        await pipeline(source, bytes => observeMessagesStream(bytes, (event, arrivedAt) => {
          if (event.type === 'message_start') {
            messageOpen = true;
            activity?.assistant(event.message?.id);
            usage = event.message?.usage ?? {};
            const price = providerReportedPrice(event.message?.usage, event.message);
            if (price) usage.reportedPrice = price;
          } else if (event.type === 'content_block_start') {
            activity?.toolCall(event.content_block);
          } else if (event.type === 'message_delta') {
            activity?.stopReason(event.delta?.stop_reason);
            if (Number.isSafeInteger(event.usage?.output_tokens) && event.usage.output_tokens >= 0) terminalUsage = true;
            const details = { ...usage.output_tokens_details, ...event.usage?.output_tokens_details };
            usage = { ...usage, ...event.usage, output_tokens_details: details };
            const price = providerReportedPrice(event.usage, event, event.message);
            if (price) usage.reportedPrice = price;
          } else if (event.type === 'message_stop') {
            messageOpen = false;
            completed = terminalUsage;
            activity?.report(sdkTurnUsage(usage, terminalUsage), terminalUsage, true);
          }
          const kind = messageOutputKind(event);
          if (kind) activity?.output(arrivedAt, kind);
        }), response, { signal });
        if (messageOpen) activity?.failure();
      } else if (activity || observeUsage) {
        await pipeline(source, bytes => observeMessagesJson(bytes, message => {
          activity?.assistant(message.id);
          activity?.stopReason(message.stop_reason);
          for (const block of Array.isArray(message.content) ? message.content : []) activity?.toolCall(block);
          usage = message.usage ?? {};
          const price = providerReportedPrice(message.usage, message);
          if (price) usage.reportedPrice = price;
          completed = true;
          activity?.report(sdkTurnUsage(usage, true), true);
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
    if (!completed) activity?.report(sdkTurnUsage(usage, false), false);
    activity?.end(response.statusCode);
    if (attempted && captureNativeUsage === true && typeof onUsage === 'function') {
      const price = usage.reportedPrice ?? providerReportedPrice(usage);
      safelyNotify(onUsage, { ...sdkTurnUsage(usage, completed), ...(price && { reportedPrice: price }) });
    }
  }
}

export async function startWorkerGateway({
  baseUrl, apiKey, model, maxTokens, acceptsImages, signal, onUsage, onModelActivity, onRequest, onReceipt,
  protocol = 'openai-completions', auth = 'api-key', captureNativeUsage = false, reasoning, reasoningReplay = new Map(), onReasoning, onReasoningEnd, onReasoningRejection,
  excludedTools,
}) {
  const messages = protocol === 'anthropic-messages';
  if (!messages && protocol !== 'openai-completions') throw new TypeError('模型协议无效。');
  const upstream = modelEndpoint(baseUrl);
  if (!messages) {
    const path = upstream.pathname.replace(/\/+$/, '');
    if (!path.endsWith('/chat/completions')) upstream.pathname = `${path}/chat/completions`;
    if (typeof model !== 'string' || !model.trim()) throw new TypeError('模型不能为空。');
  }
  const xiaomi = !messages && isXiaomiReasoningRoute(model, upstream);
  const replayThinking = !messages && usesChatReasoningReplay(model, upstream, reasoning);
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
    throw new TypeError('模型的输出 Token 上限无效。');
  }
  signal?.throwIfAborted();

  const scope = new AbortController();
  const secret = randomBytes(32).toString('base64url');
  const expected = Buffer.from(secret);
  const active = new Set();
  const chatFormat = { singleSystem: false };
  let pendingReplay = Promise.resolve();

  function finishReasoning(id, text, toolIds, replayText, requestSignal) {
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
  }

  const server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, (request, response) => {
    if (!authenticated(request, expected)) {
      request.resume();
      json(response, 401, apiError('authentication_error', 'Worker 网关凭据无效。'));
      return;
    }
    const path = request.url.split('?', 1)[0];
    if (request.method !== 'POST' || (path !== '/v1/messages' && (!messages || path !== '/v1/messages/count_tokens'))) {
      request.resume();
      json(response, 404, apiError('not_found_error', 'Worker 网关支持 /v1/messages。'));
      return;
    }
    const operation = (messages ? forwardMessages : forwardChat)(request, response, {
      upstream, model, apiKey, maxTokens, acceptsImages, scope: scope.signal, onUsage, captureNativeUsage, onModelActivity, onRequest, onReceipt, auth, path,
      reasoning, reasoningReplay, onReasoning, finishReasoning: onReasoningEnd || replayThinking ? finishReasoning : undefined,
      onReasoningRejection, excludedTools, chatFormat,
    });
    active.add(operation);
    operation.then(() => active.delete(operation), () => active.delete(operation));
  });

  const port = await listenFetchCompatiblePort(server, host);
  let closing;
  function close() {
    if (closing) return closing;
    signal?.removeEventListener('abort', close);
    scope.abort();
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    closing = Promise.allSettled([stopped, ...active]).then(() => undefined);
    return closing;
  }
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  return { baseUrl: `http://${host}:${port}`, apiKey: secret, close };
}
