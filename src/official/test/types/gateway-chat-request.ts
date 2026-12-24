import {
  isArkReasoningRoute, isXiaomiReasoningRoute, toChatRequest, usesChatReasoningReplay,
  type ChatCompletionMessage, type ChatCompletionRequest, type ChatContentPart, type ChatToolCall,
} from '../../typed/worker/gateway-chat.js';

declare const body: unknown;
declare const model: string;
declare const endpoint: URL;
const request = toChatRequest(body, model, endpoint, 512, true, {
  reasoning: 'high',
  reasoningReplay: new Map([['tool-use-id', 'reasoning']]),
});
const checkedRequest: ChatCompletionRequest = request;
const role: ChatCompletionMessage['role'] = request.messages[0].role;
const call: ChatToolCall = {
  id: 'tool-use-id', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' },
};
const image: ChatContentPart = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
const isArk: boolean = isArkReasoningRoute(model, endpoint);
const isXiaomi: boolean = isXiaomiReasoningRoute(model, endpoint);
const replay: boolean = usesChatReasoningReplay(model, endpoint, 'high');
void [checkedRequest, role, call, image, isArk, isXiaomi, replay];

// @ts-expect-error A request needs a string model and a message list.
const invalidRequest: ChatCompletionRequest = { model: 5, messages: [], stream: false };
// @ts-expect-error Image parts require a nested image_url.url string.
const invalidImage: ChatContentPart = { type: 'image_url', image_url: 'data:image/png;base64,AA==' };
// @ts-expect-error Function calls need serialized arguments.
const invalidCall: ChatToolCall = { id: 'tool-use-id', type: 'function', function: { name: 'Read' } };
// @ts-expect-error A chat message must use one of the supported roles.
const invalidMessage: ChatCompletionMessage = { role: 'developer', content: 'text' };
void [invalidRequest, invalidImage, invalidCall, invalidMessage];
