import type { SDKAssistantMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  ClaudeContextWindowError, ClaudeSessionUnavailableError, sdkExecutionError, sdkSessionFailure,
} from '../../typed/worker/claude-failures.js';
import type { ClaudeWorkerError } from '../../typed/worker/errors.js';

declare const result: SDKResultMessage;
declare const assistant: SDKAssistantMessage;
declare const external: unknown;
declare const submitted: ReadonlySet<string>;

const state = { submitted, progressed: false, initialized: false, sessionId: 'prior', promptId: 'initial' };
const refusal = sdkSessionFailure({ ...state, result, error: external });
if (refusal) {
  const workerError: ClaudeWorkerError = refusal;
  const retry: boolean = refusal.canRetryFreshSession;
  if (refusal.code === 'CLAUDE_CONTEXT_WINDOW_EXCEEDED') {
    const context: ClaudeContextWindowError = refusal;
    void context;
  } else {
    const unavailable: ClaudeSessionUnavailableError = refusal;
    void unavailable;
  }
  void [workerError, retry];
}
sdkSessionFailure({ ...state, result: { subtype: 'error_during_execution', errors: ['failed'] } });
sdkSessionFailure({ submitted, progressed: true, initialized: true, error: external });
sdkExecutionError(assistant.error, { terminal_reason: 'max_turns' });
sdkExecutionError(undefined, { stop_reason: null });
const execution = sdkExecutionError(external, result);
const diagnostic: `SDK_${string}` = execution.diagnosticCode;
const subtype: SDKResultMessage['subtype'] | undefined = execution.sdkSubtype;
const status: number | undefined = execution.status;
const code: string | undefined = execution.sdkErrorCode;
void [diagnostic, subtype, status, code];

// @ts-expect-error An assistant frame cannot substitute for an SDK result.
sdkExecutionError(external, assistant);
// @ts-expect-error A terminal reason is separate from a result subtype.
sdkExecutionError(external, { subtype: 'prompt_too_long' });
// @ts-expect-error An arbitrary terminal reason cannot trigger recovery.
sdkSessionFailure({ ...state, result: { terminal_reason: 'context_full' } });
// @ts-expect-error User message IDs must be strings.
sdkSessionFailure({ ...state, result: { user_message_uuids: [1] } });
// @ts-expect-error Safe recovery depends on a set of submitted inputs.
sdkSessionFailure({ ...state, submitted: ['initial'] });
// @ts-expect-error Startup recovery requires the initialization state.
sdkSessionFailure({ submitted, progressed: false, error: external });
// @ts-expect-error A service diagnostic alone cannot authorize a fresh session.
void execution.canRetryFreshSession;
// @ts-expect-error Recovery eligibility must be a boolean.
new ClaudeSessionUnavailableError('retry');
