import { outputLimitMessage } from './errors.mjs';
import { assistantEntryId } from './worker-session.mjs';
import { createExecutionStatus as createTypedExecutionStatus } from '../generated/worker/execution-status.js';

// Keep the historical JavaScript entry and its local session identity adapter.
export function createExecutionStatus({ runtime, signal, publish }) {
  return createTypedExecutionStatus({ runtime, signal, publish, assistantEntryId, outputLimitMessage });
}
