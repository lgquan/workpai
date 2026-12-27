import { chatToolBlock, validateReplayToolIds, providerReportedPrice, type ChatStopReason, type ChatResponseContentBlock, type WorkerChatUsage } from './gateway-chat.js';
import { objectRecord } from './gateway-values.js';

type Fields = Record<string, unknown>;

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function responsesUsage(envelope: Fields): WorkerChatUsage {
  const source = objectRecord(envelope.usage);
  const input = count(source?.input_tokens);
  const output = count(source?.output_tokens);
  const cached = count(objectRecord(source?.input_tokens_details)?.cached_tokens);
  const reasoning = count(objectRecord(source?.output_tokens_details)?.reasoning_tokens);
  const price = providerReportedPrice(source, envelope);
  return {
    ...(input !== undefined && { inputTokens: input }),
    ...(output !== undefined && { outputTokens: output }),
    ...(input !== undefined && cached !== undefined && cached <= input && { cacheReadTokens: cached }),
    ...(output !== undefined && reasoning !== undefined && reasoning <= output && { reasoningTokens: reasoning }),
    ...(price && { reportedPrice: price }),
  };
}

function validateCalls(request: unknown, calls: Fields[]): void {
  const body = objectRecord(request);
  const choice = body?.tool_choice;
  const named = objectRecord(choice);
  const allowed = new Set((Array.isArray(body?.tools) ? body.tools : []).map(objectRecord)
    .filter(tool => tool?.type === 'function').map(tool => tool?.name));
  const history = (Array.isArray(body?.input) ? body.input : []).map(objectRecord);
  const previous = new Set(history.flatMap(item => typeof item?.call_id === 'string' ? [item.call_id] : []));
  if ((choice === 'none' && calls.length) || ((choice === 'required' || named) && !calls.length)
      || (body?.parallel_tool_calls === false && calls.length > 1)
      || calls.some(call => !allowed.has(call.name) || (named && named.name !== call.name))) {
    throw new Error('Responses output violates tool choice.');
  }
  validateReplayToolIds(calls.map(call => typeof call.call_id === 'string' ? call.call_id : ''), previous);
}

export function responsesContent(response: Fields, request: unknown) {
  const limited = response.status === 'incomplete' && objectRecord(response.incomplete_details)?.reason === 'max_output_tokens';
  if ((!limited && response.status !== 'completed') || !Array.isArray(response.output)) throw new Error('Invalid Responses result.');
  const refused = response.output.some(value => {
    const item = objectRecord(value);
    return item?.type === 'message' && Array.isArray(item.content)
      && item.content.some(part => objectRecord(part)?.type === 'refusal');
  });
  const content: ChatResponseContentBlock[] = [];
  const output: Fields[] = [];
  const calls: Fields[] = [];
  for (const value of response.output) {
    const item = objectRecord(value);
    if (item?.type === 'function_call' && (limited || refused)) continue;
    if (!limited && item?.status != null && item.status !== 'completed') throw new Error('Unfinished Responses item.');
    if (item?.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary.map(value => {
        const part = objectRecord(value);
        if (part?.type !== 'summary_text' || typeof part.text !== 'string') throw new Error('Invalid Responses summary.');
        return { type: 'summary_text', text: part.text };
      }) : [];
      output.push({ type: 'reasoning', summary, ...(typeof item.id === 'string' && { id: item.id }),
        ...(typeof item.encrypted_content === 'string' && { encrypted_content: item.encrypted_content }) });
      continue;
    }
    if (item?.type === 'function_call') {
      const { name, call_id, arguments: args } = item;
      if (typeof args !== 'string' || !args) throw new Error('Invalid Responses tool arguments.');
      try {
        const block = chatToolBlock(call_id, name, args);
        // Validate downstream serialization before delivering the first member of the group.
        // Overflows would otherwise silently become null; excessive nesting could fail mid-delivery.
        JSON.stringify(block.input, (_, value: unknown) => {
          if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid number.');
          return value;
        });
        content.push(block);
      } catch {
        // JSON.parse errors can contain part of the arguments.
        throw new Error('Invalid Responses tool call.');
      }
      calls.push(item);
      output.push({ type: 'function_call', name, call_id, arguments: args });
      continue;
    }
    if (item?.type !== 'message' || !Array.isArray(item.content)) throw new Error('Invalid Responses message.');
    const parts: Fields[] = [];
    for (const value of item.content) {
      const part = objectRecord(value);
      if (part?.type === 'refusal' && typeof part.refusal === 'string') {
        if (part.refusal) content.push({ type: 'text', text: part.refusal });
        continue;
      }
      if (part?.type !== 'output_text' || typeof part.text !== 'string') throw new Error('Invalid Responses text.');
      if (part.text) content.push({ type: 'text', text: part.text });
      parts.push({ type: 'output_text', text: part.text });
    }
    const phase = item.phase;
    output.push({ type: 'message', role: 'assistant', content: parts,
      ...((phase === 'commentary' || phase === 'final_answer') && { phase }) });
  }
  if (!limited && !refused) validateCalls(request, calls);
  if (!limited && !content.length) throw new Error('Empty Responses result.');
  const stop: ChatStopReason = limited ? 'max_tokens' : refused ? 'refusal' : calls.length ? 'tool_use' : 'end_turn';
  return { content, output: calls.length ? output : [], stop };
}
