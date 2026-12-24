import type { ServerResponse } from 'node:http';
import {
  apiError, forwardUpstreamError, json, reasoningRejectionMessage, upstreamError,
} from '../../typed/worker/gateway-errors.js';

declare const response: ServerResponse;
declare const remote: Response;
const signal = new AbortController().signal;
const body = apiError('api_error', 'unavailable');
json(response, 502, body);
upstreamError(response, 503);
const retry: Promise<'retry-single-system' | undefined> = forwardUpstreamError(response, remote, signal, {
  modelRequest: true,
  effortRequested: true,
  inlineSystemLastRole: 'system',
  onReasoningRejection: message => { void message; },
});
void [retry, reasoningRejectionMessage];

// @ts-expect-error HTTP status must be a number.
json(response, '502', body);
// @ts-expect-error The last message must have a role supported by Chat Completions.
forwardUpstreamError(response, remote, signal, { inlineSystemLastRole: 'developer' });
// @ts-expect-error Error responses require a string message.
apiError('invalid_request_error', false);
