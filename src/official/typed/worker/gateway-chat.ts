import { randomUUID } from 'node:crypto';
import { hasText, objectRecord } from './gateway-values.js';

export interface ReportedProviderPrice {
  amount: number;
  currency?: string;
}

export interface WorkerChatUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  reportedPrice?: ReportedProviderPrice;
}

export class GatewayInputError extends Error {}

export class MissingXiaomiReasoningHistory extends GatewayInputError {
  constructor() {
    super('这段会话缺少小米工具调用的推理历史。请新建项目会话。如果模型菜单提供 Off，也可切换后继续。');
  }
}

const arkModel = 'deepseek-v4-1-flash-economy-261017';
const arkThinkingEfforts = new Set(['low', 'high', 'max']);
const xiaomiModels = new Set(['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']);
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export function isArkReasoningRoute(model: unknown, endpoint: URL): boolean {
  return model === arkModel && /^ark\.[a-z0-9-]+\.volces\.com$/u.test(endpoint.hostname);
}

export function isXiaomiReasoningRoute(model: unknown, endpoint: URL | undefined): boolean {
  return typeof model === 'string' && xiaomiModels.has(model) && endpoint?.origin === 'https://api.xiaomimimo.com'
    && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
    && /^\/v1(?:\/chat\/completions)?\/?$/u.test(endpoint.pathname);
}

export function usesChatReasoningReplay(model: unknown, endpoint: URL, reasoning: unknown): boolean {
  return isXiaomiReasoningRoute(model, endpoint) || (isArkReasoningRoute(model, endpoint) && reasoning !== 'off');
}

export type ChatMessageRole = 'system' | 'assistant' | 'user' | 'tool';
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };
export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type ChatCompletionMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | { role: 'tool'; tool_call_id: string; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[]; reasoning_content?: string };
export interface ChatCompletionRequest {
  model: string;
  messages: ChatCompletionMessage[];
  stream: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  [key: string]: unknown;
}

export type ChatStopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'tool_use';
export type ChatResponseContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
export type ChatToolUseContentBlock = Extract<ChatResponseContentBlock, { type: 'tool_use' }>;
export interface ChatAnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}
export interface ChatAnthropicMessage {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: ChatResponseContentBlock[];
  stop_reason: ChatStopReason | null;
  stop_sequence: null;
  usage: ChatAnthropicUsage;
}
export type ChatStreamEvent =
  | ['message_start', { message: ChatAnthropicMessage }]
  | ['content_block_start', { index: number; content_block: ChatResponseContentBlock }]
  | ['content_block_delta', { index: number; delta:
    { type: 'text_delta'; text: string } | { type: 'input_json_delta'; partial_json: string } }]
  | ['content_block_stop', { index: number }]
  | ['message_delta', { delta: { stop_reason: ChatStopReason; stop_sequence: null }; usage: ChatAnthropicUsage }]
  | ['message_stop']
  | ['ping'];
export type ChatStreamEventName = ChatStreamEvent[0];
export type ChatStreamOutputKind = 'text' | 'tool' | 'reasoning';
export interface ChatReasoningSink {
  fragment(id: string | undefined, content: string): unknown;
  flush?(): void;
  complete(id: string | undefined, toolIds: string[]): unknown;
}
export type ChatStreamSend = (...args: ChatStreamEvent) => void | Promise<void>;
export type ChatStreamUsageReporter = (usage: WorkerChatUsage, finished?: boolean) => void;
export type ChatStreamOutputReporter = (arrivedAt: number, kind: ChatStreamOutputKind) => void;

interface ChatRequestBody {
  messages: unknown[];
  max_tokens: number;
  stream?: boolean;
  system?: unknown;
  stop_sequences?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  [key: string]: unknown;
}

interface ChatRequestOptions {
  reasoning?: unknown;
  reasoningReplay?: ReadonlyMap<string, string>;
}

const maxEventLength = 8 * 1024 * 1024;
const sdkPingIntervalMs = 15_000;
const replayToolId = /^[A-Za-z0-9_-]{1,160}$/u;

export function validateReplayToolIds(ids: readonly string[], previousTools: ReadonlySet<string>): void {
  // The SDK uses these IDs in its subsequent tool results. Accept stable IDs
  // that can make the same round trip through both protocols.
  if (ids.some(id => !replayToolId.test(id) || previousTools.has(id)) || new Set(ids).size !== ids.length) {
    throw new Error('Model response has invalid or duplicate tool IDs for reasoning replay.');
  }
}

function isChatRequest(body: Record<string, unknown> | undefined): body is ChatRequestBody {
  return !!body && Array.isArray(body.messages) && body.messages.length > 0
    && tokenCount(body.max_tokens) !== undefined && (body.stream === undefined || typeof body.stream === 'boolean');
}

function blocksOf(content: unknown): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  throw new GatewayInputError('消息内容无效。');
}

function textOf(block: unknown): string {
  const record = objectRecord(block);
  if (record?.type !== 'text' || typeof record.text !== 'string') {
    throw new GatewayInputError('当前模型网关仅支持文本和函数工具。');
  }
  return record.text;
}

function systemTexts(content: unknown): string[] {
  return blocksOf(content).map(textOf).filter(text => !/^x-anthropic-billing-header:(?:\s*\w+=[^;\s]*;)*\s*$/u.test(text));
}

function assistantMessage(
  blocks: unknown[], reasoningReplay: ReadonlyMap<string, string> | undefined, requiresReasoning: boolean,
): Extract<ChatCompletionMessage, { role: 'assistant' }> | undefined {
  const text: string[] = [];
  const calls: ChatToolCall[] = [];
  for (const value of blocks) {
    const block = objectRecord(value);
    if (block?.type === 'thinking' || block?.type === 'redacted_thinking') continue;
    if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id
      && typeof block.name === 'string' && block.name && objectRecord(block.input)) {
      calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input) } });
    } else {
      text.push(textOf(value));
    }
  }
  const content = text.join('\n\n');
  if (calls.length) {
    const saved = calls.map(call => reasoningReplay?.get(call.id));
    if (requiresReasoning && saved.some(reasoning => typeof reasoning !== 'string')) {
      throw new MissingXiaomiReasoningHistory();
    }
    const histories = new Set(requiresReasoning
      ? saved.filter((reasoning): reasoning is string => typeof reasoning === 'string')
      : saved.filter(hasText));
    if (histories.size > 1) throw new GatewayInputError('模型推理历史与工具调用不匹配。');
    const [reasoning] = histories;
    return { role: 'assistant', content: content || null, tool_calls: calls,
      ...(reasoning !== undefined && { reasoning_content: reasoning }) };
  }
  if (content) return { role: 'assistant', content };
}

function chatImage(value: unknown): Extract<ChatContentPart, { type: 'image_url' }> | undefined {
  const block = objectRecord(value);
  const source = objectRecord(block?.source);
  const mime = source?.media_type;
  const data = source?.data;
  if (source?.type === 'base64' && typeof mime === 'string' && imageTypes.has(mime) && hasText(data)
    && !/[^A-Za-z0-9+/=]/u.test(data)) {
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } };
  }
}

function toolResultContent(
  value: Record<string, unknown>, pendingImages: ChatContentPart[] | undefined,
): string {
  const text: string[] = [];
  const images: Extract<ChatContentPart, { type: 'image_url' }>[] = [];
  for (const block of blocksOf(value.content ?? '')) {
    if (objectRecord(block)?.type !== 'image') {
      text.push(textOf(block));
      continue;
    }
    const image = pendingImages && chatImage(block);
    if (!pendingImages) {
      text.push('[图片内容已省略。此模型未声明图片输入，可继续处理文件名、元数据和其他文字结果。]');
    } else if (image) {
      images.push(image);
    } else {
      text.push('[图片内容已省略。工具返回的图片格式无法转换。]');
    }
  }
  if (images.length) {
    text.push('[图片已附在随后的工具图片消息中。]');
    pendingImages?.push({ type: 'text', text: `工具调用 ${String(value.tool_use_id)} 返回的图片：` }, ...images);
  }
  return text.join('\n\n');
}

function userMessages(
  blocks: unknown[], pendingImages: ChatContentPart[] | undefined,
): Array<Extract<ChatCompletionMessage, { role: 'tool' | 'user' }>> {
  const results: Array<Extract<ChatCompletionMessage, { role: 'tool' | 'user' }>> = [];
  const content: ChatContentPart[] = [];
  for (const value of blocks) {
    const block = objectRecord(value);
    if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const result = toolResultContent(block, pendingImages);
      results.push({ role: 'tool', tool_call_id: block.tool_use_id,
        content: block.is_error ? `工具执行失败\n${result}` : result });
    } else if (block?.type === 'image') {
      content.push((pendingImages && chatImage(block)) || { type: 'text', text: '[图片内容已省略。]' });
    } else {
      content.push({ type: 'text', text: textOf(value) });
    }
  }
  const userContent = content.some(part => part.type === 'image_url')
    ? content
    : content.map(part => part.type === 'text' ? part.text : '').join('\n\n');
  if (userContent || !results.length) results.push({ role: 'user', content: userContent });
  return results;
}

function toolOptions(body: ChatRequestBody): Record<string, unknown> {
  const input = body.tools;
  const length = typeof input === 'string' ? input.length
    : Array.isArray(input) ? input.length : objectRecord(input)?.length;
  if (input === undefined || length === 0) return {};
  if (!Array.isArray(input)) throw new GatewayInputError('工具定义无效。');
  const tools = input.map(value => {
    const tool = objectRecord(value);
    if (!tool?.name || !objectRecord(tool.input_schema)) throw new GatewayInputError('当前模型网关仅支持函数工具。');
    return { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema } };
  });
  const choice = objectRecord(body.tool_choice);
  const type = choice?.type;
  const name = choice?.name;
  const disableParallel = choice?.disable_parallel_tool_use;
  const result: Record<string, unknown> = { tools };
  if (type === 'tool' && name) result.tool_choice = { type: 'function', function: { name } };
  else if (type === 'any') result.tool_choice = 'required';
  else if (type === 'auto' || type === 'none') result.tool_choice = type;
  if (disableParallel) result.parallel_tool_calls = false;
  return result;
}

export function toChatRequest(
  body: unknown,
  model: string,
  endpoint: URL,
  maxTokens: number | undefined,
  acceptsImages: boolean,
  { reasoning, reasoningReplay }: ChatRequestOptions = {},
): ChatCompletionRequest {
  const input = objectRecord(body);
  if (!isChatRequest(input)) throw new GatewayInputError('模型请求无效。');
  const ark = isArkReasoningRoute(model, endpoint);
  const xiaomi = isXiaomiReasoningRoute(model, endpoint);
  const replayThinking = usesChatReasoningReplay(model, endpoint, reasoning);
  const messages: ChatCompletionMessage[] = [];
  let pendingImages: ChatContentPart[] | undefined = acceptsImages ? [] : undefined;
  const pendingInstructions: Extract<ChatCompletionMessage, { role: 'system' }>[] = [];
  function append(message?: ChatCompletionMessage): void {
    if (message?.role !== 'tool' && pendingImages?.length) {
      messages.push({ role: 'user', content: pendingImages });
      pendingImages = [];
    }
    if (message?.role !== 'tool' && pendingInstructions.length) {
      messages.push(...pendingInstructions);
      pendingInstructions.length = 0;
    }
    if (message) messages.push(message);
  }
  const instructions = input.system === undefined ? [] : systemTexts(input.system);
  for (const [index, value] of input.messages.entries()) {
    const message = objectRecord(value);
    if (message?.role === 'assistant') {
      append(assistantMessage(blocksOf(message.content), replayThinking ? reasoningReplay : undefined,
        xiaomi && reasoning !== 'off'));
    } else if (message?.role === 'user') {
      for (const userMessage of userMessages(blocksOf(message.content), pendingImages)) append(userMessage);
    } else if (message?.role === 'system') {
      const parts = systemTexts(message.content);
      const firstMessage = objectRecord(input.messages[0]);
      const environment = index === 1 && firstMessage?.role === 'user' && /^# Environment\r?\n/u.test(parts[0] ?? '');
      if (!messages.length || environment) {
        instructions.push(...parts);
      } else {
        const content = parts.join('\n\n');
        if (content) pendingInstructions.push({ role: 'system', content });
      }
    } else {
      throw new GatewayInputError('消息角色无效。');
    }
  }
  append();
  const system = instructions.join('\n\n');
  if (system) messages.unshift({ role: 'system', content: system });

  const stream = input.stream === true;
  const isOpenAI = endpoint.hostname === 'api.openai.com';
  const limitField = isOpenAI || xiaomi ? 'max_completion_tokens' : 'max_tokens';
  const limit = maxTokens ? Math.min(maxTokens, input.max_tokens) : input.max_tokens;
  const openAIReasoningModel = isOpenAI && /^(?:gpt-[5-9](?:[.-]|$)|o[1-9](?:-|$))/u.test(model);
  const disableThinking = endpoint.hostname === 'api.deepseek.com' || ((ark || xiaomi) && reasoning === 'off');
  const enableThinking = (ark && typeof reasoning === 'string' && arkThinkingEfforts.has(reasoning))
    || (xiaomi && reasoning === 'high');
  const configuredReasoning = !ark && !xiaomi && !disableThinking ? objectRecord(reasoning) : undefined;
  const effort = ark && enableThinking ? reasoning : configuredReasoning?.effort;
  const stopSequences = input.stop_sequences as { length?: unknown } | undefined;
  return {
    model,
    messages,
    [limitField]: limit,
    stream,
    ...(stream && { stream_options: { include_usage: true } }),
    ...(!openAIReasoningModel && stopSequences?.length ? { stop: input.stop_sequences } : {}),
    ...(!openAIReasoningModel && input.temperature !== undefined && { temperature: input.temperature }),
    ...(!openAIReasoningModel && input.top_p !== undefined && { top_p: input.top_p }),
    ...toolOptions(input),
    ...(disableThinking && { thinking: { type: 'disabled' } }),
    ...(enableThinking && { thinking: { type: 'enabled' } }),
    ...(hasText(effort) && { reasoning_effort: effort }),
  };
}

export function chatAnthropicMessage(
  model: string,
  content: ChatResponseContentBlock[],
  stopReason: ChatStopReason | null,
  usage: ChatAnthropicUsage,
): ChatAnthropicMessage {
  return {
    id: `msg_${randomUUID().replaceAll('-', '')}`,
    type: 'message', role: 'assistant', model, content,
    stop_reason: stopReason, stop_sequence: null, usage,
  };
}

export function chatAnthropicUsage(usage: WorkerChatUsage): ChatAnthropicUsage {
  return {
    input_tokens: Math.max(0, (usage.inputTokens ?? 0) - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0)),
    output_tokens: usage.outputTokens ?? 0,
    ...(usage.cacheReadTokens !== undefined && { cache_read_input_tokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens !== undefined && { cache_creation_input_tokens: usage.cacheWriteTokens }),
  };
}

export function chatStopReason(reason: unknown, hasTools: unknown, refused: unknown): ChatStopReason {
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter' || refused) return 'refusal';
  if (hasTools) return 'tool_use';
  if (reason === 'tool_calls' || reason === 'function_call') {
    throw new Error('Model response did not include its tool call.');
  }
  return 'end_turn';
}

export function chatToolBlock(id: unknown, name: unknown, argumentText: unknown): ChatToolUseContentBlock {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) throw new Error('Invalid tool call.');
  const input: unknown = JSON.parse((argumentText || '{}') as string);
  const record = objectRecord(input);
  if (!record) throw new Error('Invalid tool arguments.');
  return { type: 'tool_use', id, name, input: record };
}

export function fromChatResponse(body: unknown, model: string): ChatAnthropicMessage {
  const response = objectRecord(body);
  const choices = response?.choices;
  const choice = Array.isArray(choices) ? objectRecord(choices[0]) : undefined;
  const responseMessage = objectRecord(choice?.message);
  if (!response || response.error || !choice || !responseMessage) throw new Error('Invalid model response.');

  const text = responseMessage.content;
  const calls = responseMessage.tool_calls;
  const refusal = responseMessage.refusal;
  if ((text != null && typeof text !== 'string') || (refusal != null && typeof refusal !== 'string')) {
    throw new Error('Invalid model response text.');
  }
  if (calls != null && !Array.isArray(calls)) throw new Error('Invalid model response.');
  const toolCalls: unknown[] = Array.isArray(calls) ? calls : [];

  const content: ChatResponseContentBlock[] = [];
  if (text || refusal) content.push({ type: 'text', text: `${text ?? ''}${refusal ?? ''}` });
  const reason = chatStopReason(choice.finish_reason, toolCalls.length, refusal);
  if (reason === 'tool_use') {
    const blocks = toolCalls.map(value => {
      const call = objectRecord(value);
      const fn = objectRecord(call?.function);
      return chatToolBlock(call?.id, fn?.name, fn?.arguments);
    });
    content.push(...blocks);
  }
  return chatAnthropicMessage(model, content, reason, chatAnthropicUsage(chatUsage(response.usage)));
}

export function chatReasoningContent(message: unknown): string {
  const record = objectRecord(message);
  return hasText(record?.reasoning_content) ? record.reasoning_content
    : hasText(record?.reasoning) ? record.reasoning : '';
}

interface ChatSseFrame {
  text: string;
  arrivedAt: number;
}

async function* sseData(stream: AsyncIterable<Uint8Array>): AsyncGenerator<ChatSseFrame> {
  const decoder = new TextDecoder();
  const endOfLine = /\r\n|[\r\n]/g;
  let pending = '';
  let data: string[] = [];
  let dataLength = 0;
  let arrivedAt = 0;
  for await (const bytes of stream) {
    arrivedAt = performance.now();
    pending += decoder.decode(bytes, { stream: true });
    const buffered = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
    let lineStart = 0;
    endOfLine.lastIndex = 0;
    let delimiter: RegExpExecArray | null;
    while ((delimiter = endOfLine.exec(buffered))) {
      const line = buffered.slice(lineStart, delimiter.index);
      lineStart = endOfLine.lastIndex;
      if (!line && data.length) {
        yield { text: data.join('\n'), arrivedAt };
        data = [];
        dataLength = 0;
      } else if (line.startsWith('data:')) {
        const field = line.slice(5).replace(/^ /u, '');
        dataLength += field.length + 1;
        if (dataLength > maxEventLength) throw new Error('Model response event is too large.');
        data.push(field);
      }
    }
    pending = pending.slice(lineStart);
    if (pending.length > maxEventLength) throw new Error('Model response event is too large.');
  }
  // Some compatible servers close immediately after the final data line.
  pending += decoder.decode();
  if (pending.startsWith('data:')) data.push(pending.slice(5).trimStart());
  if (data.length) yield { text: data.join('\n'), arrivedAt };
}

interface BufferedChatTool {
  id: string;
  name: string;
  chunks: string[];
}

export async function streamChatResponse(
  stream: AsyncIterable<Uint8Array>,
  model: string,
  send: ChatStreamSend,
  reportUsage: ChatStreamUsageReporter,
  onOutput?: ChatStreamOutputReporter,
  reasoning?: ChatReasoningSink,
): Promise<void> {
  let id: string | undefined;
  let textStarted = false;
  let finish: unknown;
  let sawChoice = false;
  let done = false;
  let refused = false;
  let usage: WorkerChatUsage = {};
  const tools = new Map<number, BufferedChatTool>();
  let argumentLength = 0;
  let lastSentAt = 0;

  const start = async (arrivedAt: number): Promise<void> => {
    if (id) return;
    lastSentAt = arrivedAt;
    const entry = chatAnthropicMessage(model, [], null, chatAnthropicUsage(usage));
    id = entry.id;
    await send('message_start', { message: entry });
  };
  for await (const { text: data, arrivedAt } of sseData(stream)) {
    if (data.trim() === '[DONE]') {
      done = true;
      break;
    }
    if (!data.trim()) continue;
    const event = objectRecord(JSON.parse(data) as unknown);
    if (event?.error) throw new Error('Model streaming request failed.');
    const eventUsage = event?.usage;
    if (eventUsage) {
      usage = { ...usage, ...chatUsage(eventUsage) };
      const price = providerReportedPrice(eventUsage, event);
      if (price) usage.reportedPrice = price;
      reportUsage(usage);
    }
    const choices = Array.isArray(event?.choices) ? event.choices : [];
    const choice = choices.map(objectRecord).find(candidate => candidate?.index === 0 || candidate?.index === undefined);
    if (!choice) continue;
    sawChoice = true;
    await start(arrivedAt);
    const delta = objectRecord(choice.delta) ?? {};
    finish = choice.finish_reason || finish;
    const textDelta = delta.content;
    const refusalDelta = delta.refusal;
    if ((textDelta != null && typeof textDelta !== 'string') ||
      (refusalDelta != null && typeof refusalDelta !== 'string')) {
      throw new Error('Invalid model response text.');
    }
    if (refusalDelta) refused = true;
    const fragment = `${textDelta ?? ''}${refusalDelta ?? ''}`;
    const thinking = chatReasoningContent(delta);
    const toolDeltaValue = delta.tool_calls;
    if (toolDeltaValue != null && !Array.isArray(toolDeltaValue)) throw new Error('Invalid model response tools.');
    const toolDeltas: unknown[] = Array.isArray(toolDeltaValue) ? toolDeltaValue : [];
    const hasToolOutput = toolDeltas.some(value => {
      const call = objectRecord(value);
      const fn = objectRecord(call?.function);
      return hasText(fn?.name) || hasText(fn?.arguments);
    });
    const outputKind: ChatStreamOutputKind | undefined = fragment ? 'text'
      : hasToolOutput ? 'tool' : thinking ? 'reasoning' : undefined;
    if (thinking) reasoning?.fragment(id, thinking);
    if (fragment || hasToolOutput) reasoning?.flush?.();
    if (outputKind) onOutput?.(arrivedAt, outputKind);
    if (fragment) {
      if (!textStarted) {
        textStarted = true;
        await send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      }
      await send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: fragment } });
      lastSentAt = arrivedAt;
    } else if (outputKind && arrivedAt - lastSentAt >= sdkPingIntervalMs) {
      // Reasoning goes to the UI and interleaved tool arguments are buffered.
      // Signal real progress to the SDK without keeping a stalled upstream alive.
      await send('ping');
      lastSentAt = arrivedAt;
    }
    for (const value of toolDeltas) {
      const call = objectRecord(value);
      const index = call?.index;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 128) {
        throw new Error('Invalid tool call index.');
      }
      const tool = tools.get(index) ?? { id: '', name: '', chunks: [] };
      const callId = call?.id;
      if (callId && tool.id !== callId) tool.id += String(callId);
      const fn = objectRecord(call?.function);
      const name = fn?.name;
      if (name && tool.name !== name) tool.name += String(name);
      const args = fn?.arguments;
      if (hasText(args)) {
        argumentLength += args.length;
        if (argumentLength > maxEventLength) throw new Error('Tool arguments are too large.');
        tool.chunks.push(args);
      }
      tools.set(index, tool);
    }
  }

  if (!sawChoice || (!done && !finish)) throw new Error('Model stream ended early.');
  reportUsage(usage, true);
  const reason = chatStopReason(finish, tools.size, refused);
  // OpenAI can interleave deltas for multiple tools. Emit one complete block at
  // a time so a Claude client never has to reconstruct interleaved blocks.
  const validated = reason === 'tool_use' ? [...tools.entries()].sort(([a], [b]) => a - b)
    .map(([, { id: toolId, name, chunks }]) => ({ block: chatToolBlock(toolId, name, chunks.join('')), chunks })) : [];
  await reasoning?.complete(id, validated.map(({ block }) => block.id));
  let index = 0;
  if (textStarted) await send('content_block_stop', { index: index++ });
  for (const { block, chunks } of validated) {
    await send('content_block_start', { index, content_block: { ...block, input: {} } });
    for (const partial_json of chunks) {
      await send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } });
    }
    await send('content_block_stop', { index });
    index++;
  }
  await send('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: chatAnthropicUsage(usage) });
  await send('message_stop');
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function currencyCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z]{3}$/u.test(value) ? value.toUpperCase() : undefined;
}

export function chatUsage(usage: unknown): WorkerChatUsage {
  const source = objectRecord(usage);
  const promptDetails = objectRecord(source?.prompt_tokens_details);
  const completionDetails = objectRecord(source?.completion_tokens_details);
  const result: WorkerChatUsage = {};
  const inputTokens = tokenCount(source?.prompt_tokens);
  const outputTokens = tokenCount(source?.completion_tokens);
  const cacheReadTokens = tokenCount(promptDetails?.cached_tokens ?? source?.prompt_cache_hit_tokens);
  const cacheWriteTokens = tokenCount(promptDetails?.cache_write_tokens ?? promptDetails?.cache_creation_tokens);
  const reasoningTokens = tokenCount(completionDetails?.reasoning_tokens);
  if (inputTokens !== undefined) result.inputTokens = inputTokens;
  if (outputTokens !== undefined) result.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) result.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) result.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens !== undefined) result.reasoningTokens = reasoningTokens;
  const price = providerReportedPrice(usage);
  if (price) result.reportedPrice = price;
  return result;
}

export function providerReportedPrice(...sources: unknown[]): ReportedProviderPrice | undefined {
  for (const candidate of sources) {
    const source = objectRecord(candidate);
    if (!source) continue;
    for (const field of ['total_cost_usd', 'cost_usd', 'total_cost', 'cost']) {
      const value = source[field];
      const details = objectRecord(value);
      const amount = details ? details.amount : value;
      const parsed = typeof amount === 'number' ? amount
        : typeof amount === 'string' && amount.trim() ? Number(amount) : NaN;
      if (!Number.isFinite(parsed) || parsed < 0) continue;
      const currency = currencyCode(details ? details.currency : source.currency)
        ?? (field.endsWith('_usd') ? 'USD' : undefined);
      return { amount: parsed, ...(currency && { currency }) };
    }
  }
  return undefined;
}
