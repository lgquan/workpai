import type { ExecutionEvent, ExecutionStage, ModelActivityEvent } from '../../typed/worker/execution-status.js';
import { createExecutionStatus } from '../../typed/worker/execution-status.js';

declare const signal: AbortSignal;
declare const event: ModelActivityEvent;
declare const stage: ExecutionStage;
const runtime = { execution: undefined, health: { activity() {} } };
const status = createExecutionStatus({ runtime, signal, publish() {}, assistantEntryId: (id, session) => `assistant:${id}:${session}` });
status.onModelActivity(event);
status.onExecution({ type: 'execution', stage, at: new Date().toISOString() });
status.setExecution('waiting-model');
status.failure(new Error());
status.toolAssistantId('tool');
status.retryCandidate();
status.onReasoningRejection('reason');
status.subscribeModelActivity(() => {});
const eventAt: ExecutionEvent = { type: 'execution', stage: null };

// @ts-expect-error Execution stages are a closed set.
status.setExecution('unknown');
// @ts-expect-error Execution events cannot use an arbitrary stage.
status.onExecution({ type: 'execution', stage: 'completed' });
// @ts-expect-error An activity event must include its request identifier.
status.onModelActivity({ type: 'start', at: new Date().toISOString() });
// @ts-expect-error Tool events need their tool-use ID.
status.onModelActivity({ type: 'tool-call', requestId: 'r', at: new Date().toISOString() });
// @ts-expect-error Failure diagnostics are text, not numbers.
status.onReasoningRejection(500);
