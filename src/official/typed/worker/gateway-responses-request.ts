import { GatewayInputError } from './gateway-chat.js';
import { objectRecord } from './gateway-values.js';

type Item = Record<string, unknown>;
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export function isResponsesEffort(value: unknown): value is (typeof efforts)[number] {
  return efforts.some(level => level === value);
}

export interface ResponsesRequestOptions {
  reasoning?: string | { effort: string };
  replay?: (input: Item[]) => Item[];
  includeReasoning?: boolean;
  summary?: boolean;
}

export interface ResponsesRequest {
  model: string;
  input: Item[];
  instructions?: string;
  max_output_tokens: number;
  stream: boolean;
  store: false;
  tools?: { type: 'function'; name: string; description?: string; parameters: Item; strict: false }[];
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; name: string };
  parallel_tool_calls?: false;
  reasoning?: { effort?: string; summary?: 'auto' };
  include?: ['reasoning.encrypted_content'];
}

function blocks(content: unknown): Item[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) throw new GatewayInputError('消息内容无效。');
  return content.map(value => {
    const block = objectRecord(value);
    if (!block) throw new GatewayInputError('消息内容无效。');
    return block;
  });
}

function textOf(block: Item): string {
  if (block.type !== 'text' || typeof block.text !== 'string') throw new GatewayInputError('不支持此消息内容。');
  return block.text;
}

function instructionsOf(content: unknown): string[] {
  return blocks(content).map(textOf)
    .filter(text => !/^x-anthropic-billing-header:(?:\s*\w+=[^;\s]*;)*\s*$/u.test(text));
}

function assistantText(block: Item, message: Item): Item {
  const phase = block.phase ?? message.phase;
  return { role: 'assistant', content: textOf(block),
    ...((phase === 'commentary' || phase === 'final_answer') && { phase }) };
}

function appendAssistant(input: Item[], message: Item, seen: Set<string>, pending: Set<string>) {
  for (const block of blocks(message.content)) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
    if (block.type !== 'tool_use') {
      input.push(assistantText(block, message));
      continue;
    }
    const id = block.id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/u.test(id) || seen.has(id)
      || !toolName(block.name) || !objectRecord(block.input)) {
      throw new GatewayInputError('历史工具调用无效。');
    }
    seen.add(id);
    pending.add(id);
    input.push({ type: 'function_call', call_id: id, name: block.name, arguments: JSON.stringify(block.input) });
  }
}

const maxImageBytes = 6 * 1024 * 1024;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

type InputPart = { type: 'input_image'; detail: 'auto'; image_url: string } | { type: 'input_text'; text: string };

function imagePart(block: Item): InputPart | undefined {
  const source = objectRecord(block.source);
  const mime = source?.media_type;
  const data = source?.data;
  if (source?.type !== 'base64' || typeof mime !== 'string' || !imageTypes.has(mime)
    || typeof data !== 'string' || !data.length || Buffer.byteLength(data, 'base64') > maxImageBytes
    || Buffer.from(data, 'base64').toString('base64') !== data) return undefined;
  return { type: 'input_image', detail: 'auto', image_url: 'data:' + mime + ';base64,' + data };
}

function inputPart(block: Item, acceptsImages: boolean, source: 'user' | 'tool'): InputPart {
  if (block.type !== 'image') return { type: 'input_text', text: textOf(block) };
  const image = acceptsImages && imagePart(block);
  if (image) return image;
  if (source === 'tool') return { type: 'input_text', text: acceptsImages
    ? '[图片内容已省略。工具返回的图片格式无效或超过大小限制。]'
    : '[图片内容已省略。此模型未声明图片输入，可继续处理文件名、元数据和其他文字结果。]' };
  if (!acceptsImages) throw new GatewayInputError('当前模型未启用图片输入，请切换到支持图片的模型。');
  throw new GatewayInputError('图片格式无效或超过大小限制，请重新上传。');
}

function toolOutput(block: Item, acceptsImages: boolean): InputPart[] | string {
  const parts = blocks(block.content ?? '').map(part => inputPart(part, acceptsImages, 'tool'));
  if (parts.every(part => part.type === 'input_text')) {
    const text = parts.map(part => part.text).join('\n\n');
    return block.is_error ? '工具执行失败\n' + text : text;
  }
  if (block.is_error) parts.unshift({ type: 'input_text', text: '工具执行失败\n' });
  return parts;
}

function history(
  messages: unknown[], system: unknown, acceptsImages: boolean, replay: ResponsesRequestOptions['replay'],
): Pick<ResponsesRequest, 'instructions' | 'input'> {
  const instructions = system === undefined ? [] : instructionsOf(system);
  const input: Item[] = [];
  const seen = new Set<string>();
  const pending = new Set<string>();
  const deferred: Item[] = [];
  for (const [index, value] of messages.entries()) {
    const message = objectRecord(value);
    if (message?.role === 'system') {
      const parts = instructionsOf(message.content);
      const environment = index === 1 && objectRecord(messages[0])?.role === 'user' && /^# Environment\r?\n/u.test(parts[0] ?? '');
      if (!input.length || environment) instructions.push(...parts);
      else if (parts.length) deferred.push({ role: 'system', content: parts.join('\n\n') });
    } else if (message?.role === 'assistant') {
      appendAssistant(input, message, seen, pending);
    } else if (message?.role === 'user') {
      const content: Item[] = [];
      for (const block of blocks(message.content)) {
        if (block.type !== 'tool_result') {
          content.push(inputPart(block, acceptsImages, 'user'));
          continue;
        }
        if (typeof block.tool_use_id !== 'string' || !pending.delete(block.tool_use_id)
          || (block.is_error !== undefined && typeof block.is_error !== 'boolean')) {
          throw new GatewayInputError('工具结果找不到对应的历史调用。');
        }
        input.push({ type: 'function_call_output', call_id: block.tool_use_id, output: toolOutput(block, acceptsImages) });
      }
      if (content.length) deferred.push({ role: 'user', content });
    } else throw new GatewayInputError('消息角色无效。');
    // Keep reminders and follow-ups behind the entire group of parallel results.
    if (!pending.size && deferred.length) {
      for (const item of deferred) input.push(item);
      deferred.length = 0;
    }
  }
  if (pending.size) throw new GatewayInputError('历史工具调用缺少对应结果。');
  if (!input.length) throw new GatewayInputError('消息内容为空。');
  const joined = instructions.join('\n\n');
  return { input: replay ? replay(input) : input, ...(joined && { instructions: joined }) };
}

function toolName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/u.test(value);
}

function toolOptions(body: Item): Pick<ResponsesRequest, 'tools' | 'tool_choice' | 'parallel_tool_calls'> {
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new GatewayInputError('工具定义无效。');
  const tools: NonNullable<ResponsesRequest['tools']> = [];
  const names = new Set<string>();
  for (const value of body.tools ?? []) {
    const tool = objectRecord(value);
    const parameters = objectRecord(tool?.input_schema);
    if (!tool || (tool.type !== undefined && tool.type !== 'custom') || !parameters || parameters.type !== 'object'
      || (tool.description !== undefined && typeof tool.description !== 'string')) {
      throw new GatewayInputError('Responses 仅支持具备对象参数的函数工具。');
    }
    if (!toolName(tool.name) || names.has(tool.name)) throw new GatewayInputError('工具名称不合法或重复。');
    names.add(tool.name);
    tools.push({ type: 'function', name: tool.name, parameters, strict: false,
      ...(tool.description !== undefined && { description: tool.description }) });
  }
  const result: ReturnType<typeof toolOptions> = tools.length ? { tools } : {};
  if (body.tool_choice === undefined) return result;
  const choice = objectRecord(body.tool_choice);
  if (!choice || (choice.disable_parallel_tool_use !== undefined && typeof choice.disable_parallel_tool_use !== 'boolean')) {
    throw new GatewayInputError('工具选择无效。');
  }
  if (choice.type === 'auto' || choice.type === 'none') result.tool_choice = choice.type;
  else if (choice.type === 'any' && names.size) result.tool_choice = 'required';
  else if (choice.type === 'tool' && toolName(choice.name) && names.has(choice.name)) {
    result.tool_choice = { type: 'function', name: choice.name };
  } else throw new GatewayInputError('工具选择无效或指定工具不可用。');
  if (choice.disable_parallel_tool_use) result.parallel_tool_calls = false;
  return result;
}

function tokenLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function toResponsesRequest(
  input: unknown, model: string, maxTokens: number | undefined, acceptsImages: boolean,
  options: ResponsesRequestOptions = {},
): ResponsesRequest {
  const body = objectRecord(input);
  if (!Array.isArray(body?.messages) || !body.messages.length || !tokenLimit(body.max_tokens)
    || (maxTokens !== undefined && !tokenLimit(maxTokens)) || !model?.trim()
    || (body.stream !== undefined && typeof body.stream !== 'boolean')) {
    throw new GatewayInputError('模型请求无效。');
  }
  if (body.stop_sequences !== undefined && (!Array.isArray(body.stop_sequences) || body.stop_sequences.length)) {
    throw new GatewayInputError('Responses 协议不支持自定义停止序列。');
  }
  const effort = options.reasoning === 'default' ? undefined
    : typeof options.reasoning === 'string' ? options.reasoning : options.reasoning?.effort;
  if (effort !== undefined && !isResponsesEffort(effort)) throw new GatewayInputError('模型推理档位无效。');
  const reasoning: ResponsesRequest['reasoning'] = {};
  if (effort) reasoning.effort = effort;
  if (options.summary) reasoning.summary = 'auto';
  return {
    model, stream: body.stream === true, store: false,
    max_output_tokens: Math.min(maxTokens ?? body.max_tokens, body.max_tokens),
    ...toolOptions(body),
    ...history(body.messages, body.system, acceptsImages, options.replay),
    ...((effort || options.summary) && { reasoning }),
    ...(options.includeReasoning && { include: ['reasoning.encrypted_content'] }),
  };
}
