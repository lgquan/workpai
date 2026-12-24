import type { SDKAssistantMessage, SDKMessage, SDKPartialAssistantMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { sdkExecutionEvent, sdkMainEvent, sdkMemoryUsage, sdkToolInputDelta } from '../../typed/worker/claude-messages.js';
import { createSdkChatTranscript } from '../../typed/worker/claude-stream.js';
import { sdkTurnUsage } from '../../typed/worker/usage.js';

declare const message: SDKMessage;
declare const assistant: SDKAssistantMessage;
declare const stream: SDKPartialAssistantMessage;
declare const result: SDKResultMessage;

sdkExecutionEvent(message, null);
sdkToolInputDelta(stream);
sdkTurnUsage(assistant.message.usage, false);
sdkMemoryUsage(result, () => undefined);
const observe = createSdkChatTranscript(() => false, new Set<string>(), event => {
  if (event.type === 'chat-turn') event.inputIds.map(id => id.toUpperCase());
});
observe(result, { inputTokens: 0, complete: true });
const event = sdkMainEvent(message, () => false);
if (event?.type === 'result') sdkTurnUsage(event.usage, event.complete);

// @ts-expect-error SDK assistant frames do not expose a top-level usage.
sdkTurnUsage(assistant.usage, true);
// @ts-expect-error A partial block cannot settle a memory turn.
sdkMemoryUsage(assistant, () => undefined);
// @ts-expect-error The Worker does not have a completed request stage.
sdkExecutionEvent(message, 'completed');
// @ts-expect-error Chat totals use normalized Worker fields.
observe(result, { input_tokens: 1, complete: true });
if (stream.event.type === 'content_block_delta') {
  // @ts-expect-error Only input_json_delta contains partial tool input.
  stream.event.delta.partial_json;
}
if (message.type === 'system' && message.subtype === 'compact_boundary') {
  // @ts-expect-error The SDK does not declare parent_tool_use_id on compact boundaries.
  message.parent_tool_use_id;
}
