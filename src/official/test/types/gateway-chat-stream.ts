import {
  chatReasoningContent, streamChatResponse, validateReplayToolIds,
  type ChatReasoningSink, type ChatStreamEventName, type ChatStreamOutputKind, type ChatStreamSend,
} from '../../typed/worker/gateway-chat.js';

const stream: AsyncIterable<Uint8Array> = (async function* () { yield new Uint8Array(); }());
const events: ChatStreamEventName[] = [];
const reasoning: ChatReasoningSink = {
  fragment(id, content) { void [id, content]; },
  complete(id, toolIds) { void [id, toolIds]; },
};
const result: Promise<void> = streamChatResponse(
  stream,
  'fixed-model',
  (...[event]) => { events.push(event); },
  usage => { const inputTokens: number | undefined = usage.inputTokens; void inputTokens; },
  (arrivedAt, kind) => { const elapsed: number = arrivedAt; const output: ChatStreamOutputKind = kind; void [elapsed, output]; },
  reasoning,
);
const content = chatReasoningContent({ reasoning_content: 'private trace' } satisfies Record<string, unknown>);
void [result, content];

declare const send: ChatStreamSend;
send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } });
send('message_stop');
validateReplayToolIds(['tool-1'], new Set(['tool-0']));
// @ts-expect-error Tool argument fragments must use partial_json.
send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', text: '{}' } });
// @ts-expect-error A message_start frame needs a message.
send('message_start');
// @ts-expect-error A replay identifier is a string, not an array index.
validateReplayToolIds([0], new Set<string>());

// @ts-expect-error Stream chunks are byte sequences decoded by the SSE parser.
streamChatResponse((async function* () { yield 'data: {}'; }()), 'fixed-model', () => {}, () => {});
// @ts-expect-error Stream events are a closed protocol event set.
events.push('unknown');
// @ts-expect-error Output activity uses text, tool or reasoning.
const invalidOutput: ChatStreamOutputKind = 'thinking';
// @ts-expect-error Reasoning fragments must include a string payload.
reasoning.fragment('message-id', 42);
void invalidOutput;
