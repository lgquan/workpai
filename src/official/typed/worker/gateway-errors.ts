import type { ServerResponse } from 'node:http';
import type { ChatMessageRole } from './gateway-chat.js';
import { objectRecord, safelyNotify } from './gateway-values.js';

const maxErrorBytes = 16 * 1024;
const contextErrorCodes = new Set([
  'context_length_exceeded', 'context_window_exceeded', 'contextwindowexceedederror',
  'invalidparameter.contextwindowexceeded', 'prompt_too_long',
]);
const contextErrorText = /\b(?:prompt is too long|maximum context length|exceeds? (?:the |its |the model's )?context window)\b/iu;
const reasoningParameter = /^(?:reasoning_effort|output_config\.effort)$/iu;
const rejectedEffortField = /\b(?:invalid|unsupported|unknown|unrecognized|does not support|doesn't support)\s*(?:(?:value for|field|parameter)\s*)?[:=]?\s*["'`]?\b(?:reasoning_effort|output_config\.effort)\b/iu;
const rejectedEffortValue = /\b(?:reasoning_effort|output_config\.effort)\b["'`]?(?:\s+specified in (?:the|this) request)?\s*[:=]?\s*(?:["'`][\w-]+["'`]\s*)?(?:(?:is|was)\s+)?(?:invalid\b|unsupported\b|not (?:supported|allowed|valid)\b|must be one of\b)/iu;

export const reasoningRejectionMessage = '上游模型拒绝了当前推理档位，请选择该模型支持的档位。';

interface ApiErrorBody {
  type: 'error';
  error: { type: string; message: string };
}

export function apiError(type: string, message: string): ApiErrorBody {
  return { type: 'error', error: { type, message } };
}

export function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

export function upstreamError(response: ServerResponse, status = 502): void {
  const known: Record<number, [string, string] | undefined> = {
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
  };
  const matched = known[status];
  const [type, message] = matched ?? ['api_error', '无法连接上游模型，请检查模型提供商和网络后重试。'];
  json(response, matched ? status : 502, apiError(type, message));
}

async function readUpstreamError(remote: Response, signal: AbortSignal): Promise<unknown> {
  const contentType = remote.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (!remote.body || !(contentType === 'application/json' || contentType?.endsWith('+json'))
    || Number(remote.headers.get('content-length')) > maxErrorBytes) return undefined;
  const reader = remote.body.getReader();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
  const cancel = (): void => { void reader.cancel().catch(() => {}); };
  deadline.addEventListener('abort', cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (!deadline.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxErrorBytes) return undefined;
      chunks.push(value);
    }
    if (deadline.aborted) return undefined;
    const body: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    return objectRecord(body)?.error ?? body;
  } catch {
    return undefined;
  } finally {
    deadline.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function rejectsSystemPlacement(message: string, lastRole: string | undefined): boolean {
  if (/\b(?:only (?:one|a single)|at most one) system message\b|\bmultiple system messages (?:are )?not (?:supported|allowed)\b/iu.test(message)) return true;
  if (/\bsystem (?:messages?|role) (?:must|can only|should|are only allowed|is only allowed) (?:be |appear |occur |come )?(?:the |at the )?(?:first|beginning|start)\b/iu.test(message)) return true;
  if (/(?:仅支持|只允许|只支持)一条(?:系统|system)消息|(?:系统|system)消息必须(?:在|放在|位于)(?:开头|首位|第一位)/iu.test(message)) return true;
  return lastRole === 'system' && /\b(?:last|final) message (?:must|should) (?:be (?:a |an )?|have role )?["']?(?:user|tool)\b/iu.test(message);
}

export interface ForwardUpstreamErrorOptions {
  modelRequest?: boolean;
  effortRequested?: boolean;
  onReasoningRejection?: (message?: string) => unknown;
  inlineSystemLastRole?: ChatMessageRole;
}

export async function forwardUpstreamError(
  response: ServerResponse,
  remote: Response,
  signal: AbortSignal,
  {
    modelRequest = true, effortRequested, onReasoningRejection, inlineSystemLastRole,
  }: ForwardUpstreamErrorOptions = {},
): Promise<'retry-single-system' | undefined> {
  if (modelRequest && [400, 413, 422].includes(remote.status)) {
    const detail = objectRecord(await readUpstreamError(remote, signal));
    if (signal.aborted) return undefined;
    const message = typeof detail?.message === 'string' ? detail.message : '';
    if ([detail?.code, detail?.type].some(code => typeof code === 'string' && contextErrorCodes.has(code.toLowerCase()))
      || contextErrorText.test(message)) {
      // Let Claude's compaction recovery recognize the error without forwarding provider data.
      json(response, 400, apiError('invalid_request_error', 'Prompt is too long'));
      return undefined;
    }
    if (effortRequested && remote.status !== 413 && (
      [detail?.param, detail?.parameter, detail?.field].some(field => typeof field === 'string' && reasoningParameter.test(field))
      || rejectedEffortField.test(message.slice(0, 768)) || rejectedEffortValue.test(message.slice(0, 768))
    )) {
      safelyNotify(onReasoningRejection, undefined);
      json(response, remote.status, apiError('invalid_request_error', reasoningRejectionMessage));
      return undefined;
    }
    if (inlineSystemLastRole && remote.status !== 413 && rejectsSystemPlacement(message.slice(0, 768), inlineSystemLastRole)) {
      return 'retry-single-system';
    }
  }
  await remote.body?.cancel().catch(() => {});
  if (!signal.aborted) upstreamError(response, remote.status);
  return undefined;
}
