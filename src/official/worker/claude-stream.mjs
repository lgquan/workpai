import { isClaudeNoResponseMarker } from './transcript.mjs';
import { createSdkChatTranscript as createTranscript } from '../generated/worker/claude-stream.js';
export { sdkExecutionEvent } from '../generated/worker/claude-messages.js';
export { sdkInputs } from '../generated/worker/claude-inputs.js';

export function createSdkChatTranscript(submitted, emit, takeHandoff, assistantIds, projectPromptId, signal) {
  return createTranscript(isClaudeNoResponseMarker, submitted, emit, takeHandoff, assistantIds, projectPromptId, signal);
}
