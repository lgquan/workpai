import type { SDKResultError, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeWorkerError, outputLimitMessage } from './errors.js';

export class ClaudeContextWindowError extends ClaudeWorkerError {
  readonly code = 'CLAUDE_CONTEXT_WINDOW_EXCEEDED';
  readonly canRetryFreshSession: boolean;

  constructor(canRetryFreshSession = false) {
    super('会话上下文已满，当前消息无法继续处理。');
    this.canRetryFreshSession = canRetryFreshSession;
  }
}

export class ClaudeSessionUnavailableError extends ClaudeWorkerError {
  readonly code = 'CLAUDE_SESSION_UNAVAILABLE';
  readonly canRetryFreshSession: boolean;

  constructor(canRetryFreshSession = false) {
    super('会话记录不可用，请新建任务继续。');
    this.canRetryFreshSession = canRetryFreshSession;
  }
}

type ResultFields = Pick<SDKResultMessage, 'type' | 'subtype' | 'terminal_reason'> & Pick<SDKResultError, 'errors'>;

interface SessionFailureInput {
  result?: Partial<ResultFields & Pick<SDKResultMessage, 'is_error' | 'user_message_uuid' | 'user_message_uuids'>>;
  error?: unknown;
  sessionId?: string;
  promptId?: string;
  submitted: ReadonlySet<string>;
  progressed: boolean;
  initialized: boolean;
}

function errorMessage(error: unknown): unknown {
  // Match error?.message even for proxies that expose the value only on read.
  if (error != null) return Reflect.get(Object(error), 'message');
}

export function sdkSessionFailure({
  result, error, sessionId, promptId, submitted, progressed, initialized,
}: SessionFailureInput) {
  const onlyInitial = promptId === undefined ? submitted.size === 0 : submitted.size === 1 && submitted.has(promptId);
  const canRetry = Boolean(sessionId && onlyInitial && !progressed);
  if (result?.terminal_reason === 'prompt_too_long' && (result.is_error || result.subtype !== 'success')) {
    const ids = result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : []);
    const initialRefused = promptId === undefined ? ids.length === 0 : ids.length === 1 && ids[0] === promptId;
    return new ClaudeContextWindowError(canRetry && initialRefused);
  }
  if (sessionId) {
    const missing = `No conversation found with session ID: ${sessionId}`;
    if (result?.errors?.includes(missing) || errorMessage(error) === `Claude Code returned an error result: ${missing}`
      || errorMessage(error) === missing) {
      return new ClaudeSessionUnavailableError(canRetry && !initialized);
    }
  }
  return undefined;
}

type ExecutionError = ClaudeWorkerError & {
  sdkSubtype: SDKResultMessage['subtype'] | undefined;
  sdkErrorCode: string | undefined;
  diagnosticCode: `SDK_${string}`;
  status?: 400 | 401 | 402 | 429;
};

export function sdkExecutionError(
  reason: unknown, result?: Partial<ResultFields & Pick<SDKResultMessage, 'stop_reason'>>,
): ExecutionError {
  const workerError = new ClaudeWorkerError('任务执行失败，请检查模型、账户或连接后重试。');
  const subtype = typeof result?.subtype === 'string' && /^[a-z0-9_]{1,48}$/u.test(result.subtype) ? result.subtype : undefined;
  const sdkErrorCode = Array.isArray(result?.errors)
    ? result.errors.find(value => typeof value === 'string' && /^[a-z0-9_]{1,64}$/u.test(value)) : undefined;
  const failure = typeof reason === 'string' && /^[a-z0-9_]{1,64}$/u.test(reason) ? reason : sdkErrorCode;
  const diagnosticCode: ExecutionError['diagnosticCode'] = failure ? `SDK_${failure.toUpperCase()}`
    : subtype ? `SDK_${subtype.toUpperCase()}` : 'SDK_EXECUTION_FAILED';
  const error: ExecutionError = Object.assign(workerError, { sdkSubtype: subtype, sdkErrorCode, diagnosticCode });
  if (result?.terminal_reason === 'max_turns' || result?.subtype === 'error_max_turns'
      || result?.errors?.includes('max_turns_reached')) {
    error.message = '已达到本次任务的执行轮次上限。';
    error.diagnosticCode = 'SDK_MAX_TURNS';
    return error;
  }
  if (failure === 'max_output_tokens' || result?.stop_reason === 'max_tokens') {
    error.message = outputLimitMessage;
    error.diagnosticCode = 'SDK_MAX_OUTPUT_TOKENS';
    return error;
  }
  switch (reason) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
      error.message = 'API Key 验证失败，请检查模型提供商设置。';
      error.status = 401;
      break;
    case 'billing_error':
    case 'account_on_hold':
    case 'verification_required':
      error.message = '模型服务账户当前不可用，请检查账户状态和额度。';
      error.status = 402;
      break;
    case 'model_not_found':
    case 'invalid_request':
      error.message = '模型请求无效，请检查模型配置和任务内容。';
      error.status = 400;
      break;
    case 'rate_limit':
    case 'overloaded':
      error.message = '模型服务当前繁忙，请稍后再试。';
      error.status = 429;
      break;
  }
  return error;
}
