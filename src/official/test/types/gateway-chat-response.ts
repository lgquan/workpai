import {
  chatAnthropicMessage, chatAnthropicUsage, chatStopReason, chatToolBlock, fromChatResponse,
  type ChatAnthropicMessage, type ChatAnthropicUsage, type ChatResponseContentBlock, type ChatStopReason,
} from '../../typed/worker/gateway-chat.js';

declare const body: unknown;
declare const model: string;
declare const providerUsage: Parameters<typeof chatAnthropicUsage>[0];
const response = fromChatResponse(body, model);
const checkedResponse: ChatAnthropicMessage = response;
const stopReason: ChatStopReason = response.stop_reason ?? 'end_turn';
const usage: ChatAnthropicUsage = chatAnthropicUsage(providerUsage);
const tool: ChatResponseContentBlock = chatToolBlock('tool-id', 'Read', '{"file_path":"README.md"}');
if (tool.type === 'tool_use') {
  const toolId: string = tool.id;
  const input: Record<string, unknown> = tool.input;
  void [toolId, input];
}
const message = chatAnthropicMessage(model, [tool], 'tool_use', usage);
void [checkedResponse, stopReason, usage, message];

// @ts-expect-error The public adapter requires a string model identifier.
const invalidInput = fromChatResponse({ choices: [] }, 4);
// @ts-expect-error Anthropic stop reasons are a closed set.
const invalidStopReason: ChatStopReason = 'completed';
// @ts-expect-error Usage counters are normalized to numeric Worker fields first.
chatAnthropicUsage({ inputTokens: '10' });
// @ts-expect-error A tool block requires an object input after JSON parsing.
const invalidTool: ChatResponseContentBlock = { type: 'tool_use', id: 'tool-id', name: 'Read', input: 'file.txt' };
// @ts-expect-error A message response must retain the Anthropic message shape.
const invalidMessage: ChatAnthropicMessage = { id: 'message', type: 'message', role: 'user', model, content: [], stop_reason: 'end_turn', stop_sequence: null, usage };
void [invalidInput, invalidStopReason, invalidTool, invalidMessage];
