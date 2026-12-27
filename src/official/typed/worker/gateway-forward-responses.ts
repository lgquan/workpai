import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { beginGatewayActivity, type GatewayActivity } from './gateway-activity.js';
import { GatewayInputError, type ChatStreamSend, type WorkerChatUsage } from './gateway-chat.js';
import { apiError, forwardUpstreamError, json, modelRejection, modelRejectionMessages, responsesErrorCategory,
  responsesErrorStatus, upstreamError } from './gateway-errors.js';
import { observeChatReasoning, type ChatForwardOptions } from './gateway-forward-chat.js';
import { fetchModel, removeExcludedTools, requestBody, type GatewayForwardOptions, type ResponsesFailure } from './gateway-http.js';
import { InvalidResponsesHistory, type ResponsesReplay } from './gateway-responses-replay.js';
import { toResponsesRequest } from './gateway-responses-request.js';
import { convertResponsesResponse, ResponsesStreamError } from './gateway-responses-stream.js';
import { objectRecord, safelyNotify } from './gateway-values.js';

interface ResponsesForwardOptions extends GatewayForwardOptions {
  acceptsImages: boolean;
  responsesReplay: ResponsesReplay;
  reasoning?: string | { effort: string };
  onReasoning?: ChatForwardOptions['onReasoning'];
  onReasoningEnd?: (event: { id: string | undefined; text: string }) => unknown;
}

// A server can answer a streaming request with a single JSON response.
async function readJson(body: AsyncIterable<Uint8Array>): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.byteLength;
    if (length > 16 * 1024 * 1024) throw new Error('Responses payload too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}

export async function forwardResponses(request: IncomingMessage, response: ServerResponse, {
  upstream, model, apiKey, maxTokens, acceptsImages, scope, onUsage, onModelActivity, onRequest, onReceipt,
  reasoning, responsesReplay, onReasoning, onReasoningEnd, onReasoningRejection, excludedTools, canUseSkill,
}: ResponsesForwardOptions): Promise<void> {
  const disconnect = new AbortController();
  const signal = AbortSignal.any([scope, disconnect.signal]);
  const onClose = () => { if (!response.writableFinished) disconnect.abort(); };
  response.once('close', onClose);
  let requestedStream: boolean | undefined;
  let completed = false;
  let upstreamStatus: number | undefined;
  let stage: ResponsesFailure['stage'] = 'connect';
  let hadOutput = false;
  let issue: Pick<ResponsesFailure, 'event' | 'category' | 'rejection'> | undefined;
  let rejection: ReturnType<typeof modelRejection>;
  let usage: WorkerChatUsage = {};
  let activity: GatewayActivity | undefined;
  // SDK subagents share their parent's session ID, and can legitimately reuse the same tool IDs.
  const agent = request.headers['x-claude-code-agent-id'];
  if (agent !== undefined) {
    if (typeof agent !== 'string' || !/^[\w-]{1,256}$/u.test(agent)) {
      request.resume();
      json(response, 400, apiError('invalid_request_error', '子智能体标识无效。'));
      return;
    }
    onReasoning = onReasoningEnd = undefined;
  }
  const summary = observeChatReasoning(undefined, onReasoning, (id, text) => {
    if (text) return onReasoningEnd?.({ id, text });
  }, signal);
  try {
    const input = await requestBody(request, canUseSkill);
    removeExcludedTools(input, excludedTools);
    const tools = objectRecord(input)?.tools;
    const body = toResponsesRequest(input, model, maxTokens, acceptsImages, {
      reasoning, replay: items => responsesReplay.apply(items, agent),
      summary: upstream.hostname === 'api.openai.com' && Boolean(onReasoning && reasoning),
      includeReasoning: Array.isArray(tools) && tools.length > 0,
    });
    signal.throwIfAborted();
    // The SDK owns retries and fallback. Some routes reject a transport change during a retry.
    activity = beginGatewayActivity({ onModelActivity, onRequest, onReceipt, body: input, upstreamBody: body },
      { model, subagent: Boolean(agent) });
    requestedStream = body.stream;
    const remote = await fetchModel(upstream, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'Content-Type': 'application/json', Accept: body.stream ? 'text/event-stream' : 'application/json',
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify(body),
    });
    upstreamStatus = remote.status;
    activity?.headers(remote.status);
    stage = 'http';
    if (!remote.ok) {
      await forwardUpstreamError(response, remote, signal, {
        responses: { stream: body.stream, onError(info) { issue = info; } },
        effortRequested: Boolean(body.reasoning?.effort), onReasoningRejection,
      });
      return;
    }
    stage = 'stream';
    if (!remote.body) throw new Error('Missing Responses body.');
    const send: ChatStreamSend = async (...[type, fields]) => {
      signal.throwIfAborted();
      if (type === 'message_start') activity?.assistant(fields.message.id);
      if (type === 'message_delta') activity?.stopReason(fields.delta.stop_reason);
      if (type === 'content_block_start') activity?.toolCall(fields.content_block);
      if (type === 'message_stop') activity?.report(usage, completed);
      if (!response.headersSent) response.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no',
      });
      if (!response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)) {
        await once(response, 'drain', { signal });
      }
    };
    const type = remote.headers.get('content-type')?.split(';', 1)[0].toLowerCase().trim();
    const stream = type === 'text/event-stream' || (!type && body.stream);
    if (!stream) stage = 'json';
    const answer = await convertResponsesResponse(stream ? { stream: remote.body } : { json: await readJson(remote.body) }, {
      model, request: body, send: body.stream ? send : undefined,
      onOutput(at, kind) { hadOutput = true; activity?.output(at, kind); },
      reportUsage(actual, finished = false) { usage = actual; completed = finished; },
      onReasoning: summary.fragment,
      onEffort(reported) {
        if (body.reasoning?.effort) activity?.effort(body.reasoning.effort, reported);
      },
      onError(detail, event) {
        stage = 'upstream-event';
        rejection = modelRejection(detail, Boolean(body.reasoning?.effort), true);
        issue = { event, category: responsesErrorCategory(detail), ...(rejection && { rejection }) };
      },
      async beforeDelivery(answer, output) {
        stage = 'replay';
        signal.throwIfAborted();
        if (!agent) await responsesReplay.prune(body.input, signal);
        // BeatAPI's Flash route supplies only the public item, even when encrypted content was requested.
        if (output.length) await responsesReplay.capture(answer.id, output, signal, agent, upstream.hostname === 'api.beatapi.io');
        signal.throwIfAborted();
        await summary.complete(answer.id, []);
        stage = 'delivery';
      },
    });
    if (body.stream) {
      response.end();
    } else {
      activity?.assistant(answer.id);
      activity?.stopReason(answer.stop_reason);
      for (const block of answer.content) activity?.toolCall(block);
      activity?.report(usage, completed);
      json(response, 200, answer);
    }
  } catch (error) {
    completed = false;
    if (error instanceof ResponsesStreamError) stage = error.stage;
    if (error instanceof InvalidResponsesHistory) rejection = 'history';
    const status = issue?.category && responsesErrorStatus[issue.category];
    if (!scope.aborted && !rejection && (response.headersSent || !status || status === 502)) {
      activity?.failure(error, disconnect.signal.aborted);
    }
    if (signal.aborted || response.destroyed) return;
    if (rejection && rejection !== 'context') safelyNotify(onReasoningRejection, modelRejectionMessages[rejection]);
    const failure = rejection
      ? apiError('invalid_request_error', modelRejectionMessages[rejection])
      : apiError('api_error', '上游 Responses 响应中断或格式无效。');
    if (response.headersSent) {
      response.end(`event: error\ndata: ${JSON.stringify(failure)}\n\n`);
    } else if (rejection) {
      json(response, 400, failure);
    } else if (error instanceof GatewayInputError) {
      request.resume();
      const large = error.cause === 413;
      json(response, large ? 413 : 400, apiError(large ? 'request_too_large' : 'invalid_request_error', error.message));
    } else {
      upstreamError(response, status);
    }
  } finally {
    summary.cancel();
    response.removeListener('close', onClose);
    activity?.report(usage, false);
    activity?.end(response.statusCode);
    if (requestedStream !== undefined) safelyNotify(onUsage, {
      ...usage, complete: completed && usage.inputTokens !== undefined && usage.outputTokens !== undefined,
      ...(!completed && !signal.aborted && { responseFailure: {
        stage, stream: requestedStream, ...(upstreamStatus !== undefined && { upstreamStatus }),
        gatewayStatus: response.statusCode, hadOutput, ...issue,
      } }),
    });
  }
}
