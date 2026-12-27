import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { beginGatewayActivity, type GatewayActivity } from './gateway-activity.js';
import {
  chatReasoningContent, chatUsage, fromChatResponse, GatewayInputError, MissingXiaomiReasoningHistory,
  providerReportedPrice, streamChatResponse, toChatRequest, usesChatReasoningReplay, validateReplayToolIds,
  type ChatCompletionMessage, type ChatReasoningSink, type ChatStreamSend, type WorkerChatUsage,
} from './gateway-chat.js';
import { apiError, forwardUpstreamError, json, upstreamError } from './gateway-errors.js';
import { fetchModel, removeExcludedTools, requestBody, type GatewayForwardOptions } from './gateway-http.js';
import { hasText, objectRecord, safelyNotify } from './gateway-values.js';
import { createStreamRefresh } from './stream-refresh.js';

const maxReplayReasoning = 2 * 1024 * 1024;

export interface ChatForwardOptions extends GatewayForwardOptions {
  acceptsImages: boolean;
  reasoning?: unknown;
  reasoningReplay: Map<string, string>;
  chatFormat: { singleSystem: boolean };
  onReasoning?: (event: { id: string | undefined; text: string }) => unknown;
  finishReasoning?: (
    id: string | undefined, text: string, toolIds: string[], replayText: string | undefined, requestSignal: AbortSignal,
  ) => unknown;
}

export function observeChatReasoning(
  previousTools: ReadonlySet<string> | undefined,
  onReasoning: ChatForwardOptions['onReasoning'],
  finishReasoning: ChatForwardOptions['finishReasoning'],
  signal: AbortSignal,
): ChatReasoningSink & { cancel(): void } {
  let text = '';
  let reportedText = '';
  let messageId: string | undefined;
  const displayText = () => text.replace(/[\uD800-\uDBFF]$/u, '');
  const refresh = createStreamRefresh(() => {
    const display = displayText();
    if (signal.aborted || display === reportedText) return false;
    reportedText = display;
    safelyNotify(onReasoning, { id: messageId, text: display });
    return true;
  });
  return {
    fragment(id, fragment) {
      messageId = id;
      text += fragment;
      if (onReasoning) refresh.update();
    },
    flush: refresh.flush,
    cancel: refresh.cancel,
    async complete(id, toolIds) {
      signal.throwIfAborted();
      refresh.flush();
      if (previousTools && toolIds.length) {
        validateReplayToolIds(toolIds, previousTools);
        if (text.length > maxReplayReasoning) throw new Error('Model reasoning is too large to replay.');
      }
      await finishReasoning?.(id, displayText(), toolIds, previousTools && toolIds.length ? text : undefined, signal);
    },
  };
}

function mergeSystemMessages(messages: ChatCompletionMessage[]): ChatCompletionMessage[] {
  const content = messages.filter(message => message.role === 'system').map(message => message.content).join('\n\n');
  return [{ role: 'system', content }, ...messages.filter(message => message.role !== 'system')];
}

export async function forwardChat(request: IncomingMessage, response: ServerResponse, {
  upstream, model, apiKey, maxTokens, acceptsImages, scope, onUsage, onModelActivity, onRequest, onReceipt,
  reasoning, reasoningReplay, onReasoning, finishReasoning, onReasoningRejection, excludedTools, canUseSkill, chatFormat,
}: ChatForwardOptions): Promise<void> {
  const disconnect = new AbortController();
  const signal = AbortSignal.any([scope, disconnect.signal]);
  const onClose = () => { if (!response.writableFinished) disconnect.abort(); };
  response.once('close', onClose);
  let attempted = false;
  let completed = false;
  let usage: WorkerChatUsage = {};
  let activity: GatewayActivity | undefined;
  let thinking: ReturnType<typeof observeChatReasoning> | undefined;

  try {
    const input = await requestBody(request, canUseSkill);
    removeExcludedTools(input, excludedTools);
    const body = toChatRequest(input, model, upstream, maxTokens, acceptsImages, { reasoning, reasoningReplay });
    signal.throwIfAborted();
    const previousTools = usesChatReasoningReplay(model, upstream, reasoning)
      ? new Set(body.messages.flatMap(message =>
        message.role === 'assistant' ? message.tool_calls?.map(call => call.id) ?? [] : []))
      : undefined;
    thinking = previousTools || onReasoning || finishReasoning
      ? observeChatReasoning(previousTools, onReasoning, finishReasoning, signal)
      : undefined;
    attempted = true;
    activity = beginGatewayActivity({ onModelActivity, onRequest, onReceipt, body: input, upstreamBody: body });
    const hasInlineSystem = body.messages.some((message, index) => index > 0 && message.role === 'system');
    const singleSystem = hasInlineSystem && chatFormat.singleSystem;
    const sendChat = async (): Promise<Response> => {
      const remote = await fetchModel(upstream, {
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
        ...options, inlineSystemLastRole: hasInlineSystem && !singleSystem ? body.messages.at(-1)?.role : undefined,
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
      const result: unknown = await remote.json();
      const reply = objectRecord(result);
      usage = chatUsage(reply?.usage);
      const price = providerReportedPrice(reply?.usage, result);
      if (price) usage.reportedPrice = price;
      const answer = fromChatResponse(result, model);
      const choice: unknown = Array.isArray(reply?.choices) ? reply.choices[0] : undefined;
      const readable = chatReasoningContent(objectRecord(choice)?.message);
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

    const send: ChatStreamSend = async (...[type, fields]) => {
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
    if (!remote.body) throw new Error('Model stream is missing.');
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
    thinking?.cancel();
    response.removeListener('close', onClose);
    activity?.report(usage, false);
    activity?.end(response.statusCode);
    if (attempted && typeof onUsage === 'function') {
      onUsage({ ...usage, complete: completed && usage.inputTokens !== undefined && usage.outputTokens !== undefined });
    }
  }
}
