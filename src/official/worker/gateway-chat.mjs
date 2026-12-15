import { randomUUID } from 'node:crypto';

export class GatewayInputError extends Error {}

export class MissingXiaomiReasoningHistory extends GatewayInputError {
  constructor() {
    super('这段会话缺少小米工具调用的推理历史。请新建项目会话。如果模型菜单提供 Off，也可切换后继续。');
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasText = value => typeof value === 'string' && value.length > 0;
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const currencyCode = value => typeof value === 'string' && /^[A-Za-z]{3}$/u.test(value) ? value.toUpperCase() : undefined;
const maxEventLength = 8 * 1024 * 1024;
const sdkPingIntervalMs = 15_000;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const arkModel = 'deepseek-v4-1-flash-economy-261017';
const arkThinkingEfforts = new Set(['low', 'high', 'max']);
const xiaomiModels = new Set(['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']);
const replayToolId = /^[A-Za-z0-9_-]{1,160}$/u;

export function isArkReasoningRoute(model, endpoint) {
  return model === arkModel && /^ark\.[a-z0-9-]+\.volces\.com$/u.test(endpoint.hostname);
}

export function isXiaomiReasoningRoute(model, endpoint) {
  return xiaomiModels.has(model) && endpoint?.origin === 'https://api.xiaomimimo.com'
    && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
    && /^\/v1(?:\/chat\/completions)?\/?$/u.test(endpoint.pathname);
}

export function usesChatReasoningReplay(model, endpoint, reasoning) {
  return isXiaomiReasoningRoute(model, endpoint) || (isArkReasoningRoute(model, endpoint) && reasoning !== 'off');
}

function blocksOf(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  throw new GatewayInputError('消息内容无效。');
}

function textOf(block) {
  if (block?.type !== 'text' || typeof block.text !== 'string') {
    throw new GatewayInputError('当前模型网关仅支持文本和函数工具。');
  }
  return block.text;
}

function systemTexts(content) {
  return blocksOf(content).map(textOf).filter(text => !/^x-anthropic-billing-header:(?:\s*\w+=[^;\s]*;)*\s*$/.test(text));
}

function assistantMessage(blocks, reasoningReplay, requiresReasoning) {
  const text = [];
  const calls = [];
  for (const block of blocks) {
    if (block?.type === 'thinking' || block?.type === 'redacted_thinking') continue;
    if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id &&
      typeof block.name === 'string' && block.name && isObject(block.input)) {
      calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input) } });
    } else {
      text.push(textOf(block));
    }
  }
  const content = text.join('\n\n');
  if (calls.length) {
    const saved = calls.map(call => reasoningReplay?.get(call.id));
    if (requiresReasoning && saved.some(text => typeof text !== 'string')) {
      throw new MissingXiaomiReasoningHistory();
    }
    const histories = new Set(requiresReasoning ? saved : saved.filter(hasText));
    if (histories.size > 1) throw new GatewayInputError('模型推理历史与工具调用不匹配。');
    const [reasoning] = histories;
    return { role: 'assistant', content: content || null, tool_calls: calls,
      ...(reasoning !== undefined && { reasoning_content: reasoning }) };
  }
  if (content) return { role: 'assistant', content };
}

function chatImage(block) {
  const { type, media_type: mime, data } = block.source ?? {};
  if (type === 'base64' && imageTypes.has(mime) && hasText(data) && !/[^A-Za-z0-9+/=]/u.test(data)) {
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } };
  }
}

function toolResultContent(result, pendingImages) {
  const text = [];
  const images = [];
  for (const block of blocksOf(result.content ?? '')) {
    if (block?.type !== 'image') {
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
    pendingImages.push({ type: 'text', text: `工具调用 ${result.tool_use_id} 返回的图片：` }, ...images);
  }
  return text.join('\n\n');
}

function userMessages(blocks, pendingImages) {
  const results = [];
  const content = [];
  for (const block of blocks) {
    if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const result = toolResultContent(block, pendingImages);
      results.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.is_error ? `工具执行失败\n${result}` : result });
    } else if (block?.type === 'image') {
      content.push((pendingImages && chatImage(block)) || { type: 'text', text: '[图片内容已省略。]' });
    } else {
      content.push({ type: 'text', text: textOf(block) });
    }
  }
  const userContent = content.some(part => part.type === 'image_url') ? content : content.map(part => part.text).join('\n\n');
  if (userContent || !results.length) results.push({ role: 'user', content: userContent });
  return results;
}

function toolOptions(body) {
  if (body.tools === undefined || body.tools?.length === 0) return {};
  if (!Array.isArray(body.tools)) throw new GatewayInputError('工具定义无效。');
  const tools = body.tools.map(tool => {
    if (!tool?.name || !isObject(tool.input_schema)) throw new GatewayInputError('当前模型网关仅支持函数工具。');
    const { name, description, input_schema: parameters } = tool;
    return { type: 'function', function: { name, description, parameters } };
  });
  const { type, name, disable_parallel_tool_use: disableParallel } = body.tool_choice ?? {};
  const result = { tools };
  if (type === 'tool' && name) result.tool_choice = { type: 'function', function: { name } };
  else if (type === 'any') result.tool_choice = 'required';
  else if (type === 'auto' || type === 'none') result.tool_choice = type;
  if (disableParallel) result.parallel_tool_calls = false;
  return result;
}

export function toChatRequest(body, model, endpoint, maxTokens, acceptsImages, { reasoning, reasoningReplay } = {}) {
  if (!Array.isArray(body?.messages) || !body.messages.length || !tokenCount(body.max_tokens) ||
    (body.stream !== undefined && typeof body.stream !== 'boolean')) {
    throw new GatewayInputError('模型请求无效。');
  }
  const ark = isArkReasoningRoute(model, endpoint);
  const xiaomi = isXiaomiReasoningRoute(model, endpoint);
  const replayThinking = usesChatReasoningReplay(model, endpoint, reasoning);
  const messages = [];
  let pendingImages = acceptsImages ? [] : undefined;
  // Chat Completions accepts images in user messages. Keep parallel tool replies contiguous first.
  const pendingInstructions = [];
  function append(message) {
    if (message?.role !== 'tool' && pendingImages?.length) {
      messages.push({ role: 'user', content: pendingImages });
      pendingImages = [];
    }
    // Inline reminders must never split a parallel tool result group or its images.
    if (message?.role !== 'tool' && pendingInstructions.length) {
      messages.push(...pendingInstructions);
      pendingInstructions.length = 0;
    }
    if (message) messages.push(message);
  }
  const instructions = body.system === undefined ? [] : systemTexts(body.system);
  for (const [index, message] of body.messages.entries()) {
    if (message?.role === 'assistant') {
      append(assistantMessage(blocksOf(message.content), replayThinking ? reasoningReplay : undefined, xiaomi && reasoning !== 'off'));
    } else if (message?.role === 'user') {
      for (const userMessage of userMessages(blocksOf(message.content), pendingImages)) append(userMessage);
    } else if (message?.role === 'system') {
      const parts = systemTexts(message.content);
      // The SDK emits the fixed environment just after the initial user message.
      const environment = index === 1 && body.messages[0].role === 'user' && /^# Environment\r?\n/u.test(parts[0]);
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

  const stream = body.stream === true;
  const isOpenAI = endpoint.hostname === 'api.openai.com';
  const limitField = isOpenAI || xiaomi ? 'max_completion_tokens' : 'max_tokens';
  const limit = maxTokens ? Math.min(maxTokens, body.max_tokens) : body.max_tokens;
  const openAIReasoningModel = isOpenAI && /^(?:gpt-[5-9](?:[.-]|$)|o[1-9](?:-|$))/.test(model);
  // DeepSeek direct requires complete reasoning even for assistant turns without tool IDs.
  const disableThinking = endpoint.hostname === 'api.deepseek.com' || ((ark || xiaomi) && reasoning === 'off');
  const enableThinking = (ark && arkThinkingEfforts.has(reasoning)) || (xiaomi && reasoning === 'high');
  const configuredReasoning = !ark && !xiaomi && !disableThinking && isObject(reasoning) ? reasoning : undefined;
  const effort = ark && enableThinking ? reasoning : configuredReasoning?.effort;
  return {
    model,
    messages,
    [limitField]: limit,
    stream,
    ...(stream && { stream_options: { include_usage: true } }),
    ...(!openAIReasoningModel && body.stop_sequences?.length && { stop: body.stop_sequences }),
    ...(!openAIReasoningModel && body.temperature !== undefined && { temperature: body.temperature }),
    ...(!openAIReasoningModel && body.top_p !== undefined && { top_p: body.top_p }),
    ...toolOptions(body),
    ...(disableThinking && { thinking: { type: 'disabled' } }),
    ...(enableThinking && { thinking: { type: 'enabled' } }),
    ...(hasText(effort) && { reasoning_effort: effort }),
  };
}

export function chatReasoningContent(message) {
  return hasText(message?.reasoning_content) ? message.reasoning_content : hasText(message?.reasoning) ? message.reasoning : '';
}

export function validateReplayToolIds(ids, previousTools) {
  // The SDK uses these IDs in its subsequent tool results. Accept stable IDs
  // that can make the same round trip through both protocols.
  if (ids.some(id => !replayToolId.test(id) || previousTools.has(id)) || new Set(ids).size !== ids.length) {
    throw new Error('Model response has invalid or duplicate tool IDs for reasoning replay.');
  }
}

export function chatUsage(usage) {
  const counts = {
    inputTokens: tokenCount(usage?.prompt_tokens),
    outputTokens: tokenCount(usage?.completion_tokens),
    cacheReadTokens: tokenCount(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens),
    cacheWriteTokens: tokenCount(usage?.prompt_tokens_details?.cache_write_tokens ?? usage?.prompt_tokens_details?.cache_creation_tokens),
    reasoningTokens: tokenCount(usage?.completion_tokens_details?.reasoning_tokens),
  };
  const result = Object.fromEntries(Object.entries(counts).filter(([, value]) => value !== undefined));
  const price = providerReportedPrice(usage);
  if (price) result.reportedPrice = price;
  return result;
}

export function providerReportedPrice(...sources) {
  for (const source of sources) {
    if (!isObject(source)) continue;
    for (const field of ['total_cost_usd', 'cost_usd', 'total_cost', 'cost']) {
      const value = source[field];
      const amount = isObject(value) ? value.amount : value;
      const parsed = typeof amount === 'number' ? amount
        : typeof amount === 'string' && amount.trim() ? Number(amount) : NaN;
      if (!Number.isFinite(parsed) || parsed < 0) continue;
      const currency = currencyCode(isObject(value) ? value.currency : source.currency)
        ?? (field.endsWith('_usd') ? 'USD' : undefined);
      return { amount: parsed, ...(currency && { currency }) };
    }
  }
  return undefined;
}

function message(model, content, stopReason, usage) {
  return {
    id: `msg_${randomUUID().replaceAll('-', '')}`,
    type: 'message', role: 'assistant', model, content,
    stop_reason: stopReason, stop_sequence: null, usage,
  };
}

function anthropicUsage(usage) {
  return {
    input_tokens: Math.max(0, (usage.inputTokens ?? 0) - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0)),
    output_tokens: usage.outputTokens ?? 0,
    ...(usage.cacheReadTokens !== undefined && { cache_read_input_tokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens !== undefined && { cache_creation_input_tokens: usage.cacheWriteTokens }),
  };
}

function stopReason(reason, hasTools, refused) {
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter' || refused) return 'refusal';
  if (hasTools) return 'tool_use';
  if (reason === 'tool_calls' || reason === 'function_call') throw new Error('Model response did not include its tool call.');
  return 'end_turn';
}

function toolBlock(id, name, argumentText) {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) throw new Error('Invalid tool call.');
  const input = JSON.parse(argumentText || '{}');
  if (!isObject(input)) throw new Error('Invalid tool arguments.');
  return { type: 'tool_use', id, name, input };
}

export function fromChatResponse(body, model) {
  const choice = body?.choices?.[0];
  if (body?.error || !choice?.message) throw new Error('Invalid model response.');
  const { content: text, tool_calls: calls, refusal } = choice.message;
  if ((text != null && typeof text !== 'string') || (refusal != null && typeof refusal !== 'string')) {
    throw new Error('Invalid model response text.');
  }
  const content = [];
  if (text || refusal) content.push({ type: 'text', text: `${text ?? ''}${refusal ?? ''}` });
  const reason = stopReason(choice.finish_reason, calls?.length, refusal);
  if (reason === 'tool_use') {
    content.push(...calls.map(call => toolBlock(call.id, call.function?.name, call.function?.arguments)));
  }
  return message(model, content, reason, anthropicUsage(chatUsage(body.usage)));
}

async function* sseData(stream) {
  const decoder = new TextDecoder();
  const endOfLine = /\r\n|[\r\n]/g;
  let pending = '';
  let data = [];
  let dataLength = 0;
  let arrivedAt;
  for await (const bytes of stream) {
    arrivedAt = performance.now();
    pending += decoder.decode(bytes, { stream: true });
    const buffered = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
    let lineStart = 0;
    endOfLine.lastIndex = 0;
    let delimiter;
    while ((delimiter = endOfLine.exec(buffered))) {
      const line = buffered.slice(lineStart, delimiter.index);
      lineStart = endOfLine.lastIndex;
      if (!line && data.length) {
        yield { text: data.join('\n'), arrivedAt };
        data = [];
        dataLength = 0;
      } else if (line.startsWith('data:')) {
        const field = line.slice(5).replace(/^ /, '');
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

export async function streamChatResponse(stream, model, send, reportUsage, onOutput, reasoning) {
  let id;
  let textStarted = false;
  let finish;
  let sawChoice = false;
  let done = false;
  let refused = false;
  let usage = {};
  const tools = new Map();
  let argumentLength = 0;
  let lastSentAt;

  const start = async arrivedAt => {
    if (id) return;
    lastSentAt = arrivedAt;
    const entry = message(model, [], null, anthropicUsage(usage));
    id = entry.id;
    await send('message_start', { message: entry });
  };
  for await (const { text: data, arrivedAt } of sseData(stream)) {
    if (data.trim() === '[DONE]') {
      done = true;
      break;
    }
    if (!data.trim()) continue;
    const event = JSON.parse(data);
    if (event?.error) throw new Error('Model streaming request failed.');
    if (event?.usage) {
      usage = { ...usage, ...chatUsage(event.usage) };
      const price = providerReportedPrice(event.usage, event);
      if (price) usage.reportedPrice = price;
      reportUsage(usage);
    }
    const choice = event?.choices?.find(candidate => candidate?.index === 0 || candidate?.index === undefined);
    if (!choice) continue;
    sawChoice = true;
    await start(arrivedAt);
    const delta = choice.delta ?? {};
    finish = choice.finish_reason || finish;
    if ((delta.content != null && typeof delta.content !== 'string') ||
      (delta.refusal != null && typeof delta.refusal !== 'string')) {
      throw new Error('Invalid model response text.');
    }
    if (delta.refusal) refused = true;
    const fragment = `${delta.content ?? ''}${delta.refusal ?? ''}`;
    const thinking = chatReasoningContent(delta);
    const outputKind = fragment ? 'text' : delta.tool_calls?.some(call =>
      hasText(call.function?.name) || hasText(call.function?.arguments)) ? 'tool'
      : thinking ? 'reasoning' : undefined;
    if (outputKind) onOutput?.(arrivedAt, outputKind);
    if (thinking) reasoning?.fragment(id, thinking);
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
    for (const call of delta.tool_calls ?? []) {
      const index = call.index;
      if (!Number.isSafeInteger(index) || index < 0 || index >= 128) throw new Error('Invalid tool call index.');
      const tool = tools.get(index) ?? { id: '', name: '', chunks: [] };
      if (call.id && tool.id !== call.id) tool.id += call.id;
      if (call.function?.name && tool.name !== call.function.name) tool.name += call.function.name;
      const args = call.function?.arguments;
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
  const reason = stopReason(finish, tools.size, refused);
  // OpenAI can interleave deltas for multiple tools. Emit one complete block at
  // a time so a Claude client never has to reconstruct interleaved blocks.
  const validated = reason === 'tool_use' ? [...tools.entries()].sort(([a], [b]) => a - b)
    .map(([, { id, name, chunks }]) => ({ block: toolBlock(id, name, chunks.join('')), chunks })) : [];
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
  await send('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: anthropicUsage(usage) });
  await send('message_stop');
}
