import {
  chatAnthropicMessage, chatAnthropicUsage, type ChatAnthropicMessage, type ChatStreamEvent, type ChatStreamOutputReporter,
  type ChatStreamSend, type ChatStreamUsageReporter, type WorkerChatUsage,
} from './gateway-chat.js';
import { isResponsesEffort } from './gateway-responses-request.js';
import { responsesContent, responsesUsage } from './gateway-responses-response.js';
import { objectRecord } from './gateway-values.js';

type Fields = Record<string, unknown>;
export type ResponsesErrorEvent = 'error' | 'response.failed' | 'response.cancelled' | 'embedded' | 'json';
export interface ResponsesConversionOptions {
  model: string;
  request: unknown;
  send?: ChatStreamSend;
  reportUsage?: ChatStreamUsageReporter;
  onOutput?: ChatStreamOutputReporter;
  onReasoning?: (id: string, fragment: string) => unknown;
  beforeDelivery?: (answer: ChatAnthropicMessage, output: Fields[]) => unknown;
  onError?: (error: unknown, event: ResponsesErrorEvent) => unknown;
  onEffort?: (effort: string) => unknown;
}

const maxFrame = 8 * 1024 * 1024;
const maxBuffer = 16 * 1024 * 1024;
const maxItems = 1024;
const maxFrames = 250_000;

export class ResponsesStreamError extends Error {
  constructor(readonly stage: 'malformed-frame' | 'event-type' | 'invalid-event' | 'missing-terminal') {
    super(stage === 'missing-terminal' ? 'Responses stream ended without a terminal result.' : 'Invalid or conflicting Responses event.');
  }
}

function invalid(): never {
  throw new ResponsesStreamError('invalid-event');
}

function position(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < maxItems ? value : invalid();
}

function parseFrame(data: string, type: string): Fields {
  let event: Fields | undefined;
  try {
    event = objectRecord(JSON.parse(data) as unknown);
  } catch {
    // Never echo raw SSE payloads (including opaque reasoning) in parsing errors.
    throw new ResponsesStreamError('malformed-frame');
  }
  if (!event) invalid();
  if (type && type !== 'message') {
    if (event.type !== undefined && type !== event.type) throw new ResponsesStreamError('event-type');
    event.type = type;
  }
  if (typeof event.type !== 'string') throw new ResponsesStreamError('event-type');
  return event;
}

async function* responsesEvents(source: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const sequence = new Map<number, string>();
  let total = 0;
  let frames = 0;
  let data = '';
  let type = '';
  let pending = '';
  let skipLF = false;

  function* consume(chunk: string, at: number) {
    // A CR can terminate the last frame in a packet. Do not wait for another read to handle it.
    if (!chunk) return;
    if (skipLF && chunk.startsWith('\n')) chunk = chunk.slice(1);
    skipLF = chunk.endsWith('\r');
    if (!chunk) return;
    const lines = chunk.split(/\r\n|[\n\r]/u);
    lines[0] = pending + lines[0];
    pending = lines.pop()!;
    if (pending.length > maxFrame) invalid();
    for (const line of lines) {
      if (line.length > maxFrame) invalid();
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line === 'data' || line.startsWith('data:')) {
        data += line.slice(5).replace(/^ /u, '') + '\n';
        if (data.length > maxFrame) invalid();
      } else if (!line) {
        const payload = data.trim();
        const name = type;
        data = type = '';
        if (!payload) continue;
        if (payload === '[DONE]') throw new ResponsesStreamError('missing-terminal');
        total += payload.length;
        if (++frames > maxFrames || total > 4 * maxBuffer) invalid();
        const event = parseFrame(payload, name);
        const index = event.sequence_number;
        if (index !== undefined) {
          if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) invalid();
          if (sequence.has(index)) {
            if (sequence.get(index) !== payload) invalid();
            continue;
          }
          sequence.set(index, payload);
        }
        yield { event, at };
      }
    }
  }

  for await (const bytes of source) {
    yield* consume(decoder.decode(bytes, { stream: true }), performance.now());
  }
  yield* consume(decoder.decode() + '\n\n\n', performance.now());
  throw new ResponsesStreamError('missing-terminal');
}

type Part = { type: string; value: string; done: boolean };
interface Item {
  type: string;
  metadata: Fields;
  parts: Map<number, Part>;
  done: boolean;
}

// Output positions are independent of SDK block indices. A later item can arrive before an earlier call is finished.
class PendingOutput {
  readonly items = new Map<number, Item>();
  private ids = new Map<string, number>();
  private size = 0;
  private partCount = 0;
  private tools = 0;
  private argumentsSize = 0;
  private metadataSize = 0;

  private item(index: number, type: unknown, fields: Fields): Item {
    if (type !== 'function_call' && type !== 'message' && type !== 'reasoning') invalid();
    const previousItem = this.items.get(index);
    if (!previousItem && type === 'function_call' && ++this.tools > 128) invalid();
    const item: Item = previousItem ?? { type, metadata: {}, parts: new Map(), done: false };
    if (item.type !== type) invalid();
    this.items.set(index, item);
    for (const key of ['id', 'name', 'call_id', 'phase', 'encrypted_content']) {
      const field = fields[key];
      if (field == null) continue;
      const previous = item.metadata[key];
      if (typeof field !== 'string' || (previous !== undefined && field !== previous)) invalid();
      if (key === 'id') {
        if (!field || field.length > 512 || (this.ids.has(field) && this.ids.get(field) !== index)) invalid();
        this.ids.set(field, index);
      }
      if (previous === undefined) {
        this.metadataSize += field.length;
        if (this.metadataSize > maxFrame) invalid();
      }
      item.metadata[key] = field;
    }
    return item;
  }

  private part(item: Item, index: number, type: unknown, value: unknown, mode: 'delta' | 'added' | 'done') {
    if (typeof value !== 'string' || typeof type !== 'string') invalid();
    if (item.type === 'reasoning' && type !== 'summary_text') invalid();
    if (item.type === 'message' && type !== 'output_text' && type !== 'refusal') invalid();
    const previous = item.parts.get(index);
    if (!previous && (++this.partCount > 4096 || item.done)) invalid();
    const part = previous ?? { value: '', done: false, type };
    if (part.type !== type || (mode !== 'delta' && !value.startsWith(part.value))) invalid();
    const suffix = mode === 'delta' ? value : value.slice(part.value.length);
    if ((part.done || item.done) && suffix) invalid();
    if (item.type === 'function_call') {
      this.argumentsSize += suffix.length;
      if (this.argumentsSize > maxFrame) invalid();
    }
    this.size += suffix.length;
    if (this.size > maxBuffer) invalid();
    part.value += suffix;
    part.done ||= mode === 'done';
    item.parts.set(index, part);
    return suffix.length > 0;
  }

  snapshot(index: number, value: unknown, done: boolean) {
    const data = objectRecord(value);
    if (!data) invalid();
    if (data.type === 'message' && data.role != null && data.role !== 'assistant') invalid();
    const item = this.item(index, data.type, data);
    if (done && data.status != null && data.status !== 'completed') item.metadata.status = data.status;
    const mode = done ? 'done' : 'added';
    const before = this.size;
    if (item.type === 'function_call') {
      if (data.arguments != null) this.part(item, 0, 'arguments', data.arguments, mode);
    } else {
      const content = item.type === 'message' ? data.content : data.summary;
      if (content != null) {
        if (!Array.isArray(content) || content.length > maxItems) invalid();
        for (const [i, child] of content.entries()) {
          const part = objectRecord(child);
          if (!part) invalid();
          this.part(item, i, part.type, part.type === 'refusal' ? part.refusal : part.text, mode);
        }
        if (done && item.parts.size !== content.length) invalid();
      }
    }
    item.done ||= done;
    if (this.size > before) return item.type === 'message' ? 'text' : item.type === 'function_call' ? 'tool' : 'reasoning';
  }

  ingest(event: Fields) {
    const type = event.type;
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      return this.snapshot(position(event.output_index), event.item, type.endsWith('.done'));
    }
    if (typeof type !== 'string') invalid();
    const match = /^response\.(output_text|refusal|function_call_arguments|reasoning_summary_text|content_part|reasoning_summary_part)\.(added|delta|done)$/u.exec(type);
    if (!match) {
      // Progress extensions are optional, but upstream-hosted actions are never part of this route.
      if (/^response\.[a-z_]*(?:_call|_call_arguments|_call_input|_call_code)\./u.test(type)) invalid();
      return;
    }
    const tools = match[1] === 'function_call_arguments';
    const summary = match[1].startsWith('reasoning_summary');
    const known = typeof event.item_id === 'string' ? this.ids.get(event.item_id) : undefined;
    const index = position(event.output_index === undefined ? known : event.output_index);
    const item = this.item(index, tools ? 'function_call' : summary ? 'reasoning' : 'message', { ...event, id: event.item_id });
    const nested = objectRecord(event.part);
    const name = nested ? nested.type : tools ? 'arguments' : summary ? 'summary_text' : match[1];
    const field = name === 'refusal' ? 'refusal' : tools ? 'arguments' : 'text';
    const supplied = summary ? event.summary_index : event.content_index;
    const single = !item.parts.size || (item.parts.size === 1 && item.parts.has(0));
    const partIndex = tools || (supplied === undefined && single) ? 0 : position(supplied);
    // BeatAPI may acknowledge the preceding output_text.done without duplicating its snapshot.
    if (type === 'response.content_part.done' && event.part == null && item.parts.get(partIndex)?.done) return;
    const mode = match[2] === 'delta' ? 'delta' : match[2] === 'done' ? 'done' : 'added';
    // Some compatible servers announce the part type before its first text, without an empty string.
    const raw = mode === 'delta' ? event.delta : (nested ?? event)[field];
    const value = mode === 'added' && nested && raw == null ? '' : raw;
    if (this.part(item, partIndex, name, value, mode)) return tools ? 'tool' : summary ? 'reasoning' : 'text';
  }

  check(response: Fields, at: number, onOutput?: ChatStreamOutputReporter) {
    const output = response.output;
    if (response.status === 'completed' && response.incomplete_details != null) invalid();
    if (!Array.isArray(output) || output.length > maxItems) invalid();
    for (const [index, value] of output.entries()) {
      const kind = this.snapshot(index, value, true);
      if (kind) onOutput?.(at, kind);
    }
    if (this.items.size !== output.length) {
      // Only a truncated result can omit pending calls. Never infer a successful call from a delta.
      for (const [index, item] of this.items) {
        if (index >= output.length && (response.status !== 'incomplete' || item.type !== 'function_call')) invalid();
      }
    }
    // Some compatible servers include the encrypted item only on output_item.done.
    // Restore only the metadata tied to this exact slot, never a missing call or its arguments.
    return output.map((value, index) => {
      const item = this.items.get(index)!;
      const fields = objectRecord(value)!;
      if (item.type === 'reasoning' && fields.summary == null) {
        const summary = Array.from({ length: item.parts.size }, (_, i) => {
          const part = item.parts.get(i);
          if (!part?.done) invalid();
          return { type: 'summary_text', text: part.value };
        });
        return { ...fields, ...item.metadata, summary };
      }
      if (item.type !== 'function_call') return { ...fields, ...item.metadata };
      return item.metadata.status !== undefined ? { ...fields, status: item.metadata.status } : fields;
    });
  }
}

export async function convertResponsesResponse(
  source: { stream: AsyncIterable<Uint8Array> } | { json: unknown },
  options: ResponsesConversionOptions,
): Promise<ChatAnthropicMessage> {
  const start = chatAnthropicMessage(options.model, [], null, chatAnthropicUsage({}));
  const pending = new PendingOutput();
  let started = false;
  let lastSentAt = 0;
  let block = 0;
  let sent = 0;
  let response = 'json' in source ? objectRecord(source.json) : undefined;

  async function begin() {
    if (!started) {
      started = true;
      lastSentAt = performance.now();
      await options.send?.('message_start', { message: start });
    }
  }

  async function send(...event: ChatStreamEvent) {
    await begin();
    lastSentAt = performance.now();
    await options.send?.(...event);
  }

  async function text(value: string) {
    const suffix = value.slice(sent);
    if (!suffix) return;
    if (!sent) await send('content_block_start', { index: block, content_block: { type: 'text', text: '' } });
    await send('content_block_delta', { index: block, delta: { type: 'text_delta', text: suffix } });
    sent = value.length;
  }

  // Summaries go to a separate projection. An uncommitted tool blocks subsequent SDK text but
  // must not suppress live summaries or allow those summaries to close an unrelated text block.
  const textCursor = { index: 0, part: 0 };
  const summaryCursor = { index: 0, part: 0 };
  let summarySent = 0;

  async function flush(kind: 'message' | 'reasoning') {
    const cursor = kind === 'message' ? textCursor : summaryCursor;
    for (;;) {
      const item = pending.items.get(cursor.index);
      if (!item || (kind === 'message' && item.type === 'function_call')) break;
      const part = item.type === kind && item.parts.get(cursor.part);
      if (!part) {
        if (item.type === kind && !item.done) break;
        cursor.index++;
        cursor.part = 0;
        continue;
      }
      if (kind === 'reasoning') {
        const suffix = part.value.slice(summarySent);
        if (suffix) {
          await begin();
          options.onReasoning?.(start.id, suffix);
          summarySent = part.value.length;
        }
      } else {
        await text(part.value);
      }
      if (!part.done) break;
      if (kind === 'reasoning') summarySent = 0;
      else if (sent) {
        await send('content_block_stop', { index: block++ });
        sent = 0;
      }
      cursor.part++;
    }
  }

  let usage: WorkerChatUsage = {};
  function fail(detail: unknown, source: ResponsesErrorEvent, ...records: (Fields | undefined)[]): never {
    // Error events may carry billing data beside the error, inside it or on the response.
    // Merge snapshots without summing them.
    for (const row of [objectRecord(detail), ...records]) {
      if (!row) continue;
      usage = { ...usage, ...responsesUsage(row) };
    }
    options.reportUsage?.(usage, false);
    options.onError?.(detail, source);
    throw new Error('Responses request failed.');
  }

  let receivedAt = performance.now();
  if ('stream' in source) {
    let responseId: string | undefined;
    for await (const { event, at } of responsesEvents(source.stream)) {
      const envelope = objectRecord(event.response);
      const id = envelope?.id ?? event.response_id;
      if (typeof id === 'string' && id) {
        if (responseId && id !== responseId) invalid();
        responseId = id;
      }
      if (event.type === 'response.created' || event.type === 'response.in_progress') await begin();
      const cancelled = event.type === 'response.cancelled' || envelope?.status === 'cancelled' || event.status === 'cancelled';
      if (cancelled || event.type === 'error' || event.type === 'response.failed'
          || envelope?.status === 'failed' || event.error || envelope?.error) {
        const source = cancelled ? 'response.cancelled'
          : event.type === 'error' || event.type === 'response.failed' ? event.type : 'embedded';
        fail(event.error ?? envelope?.error ?? event, source, event, envelope);
      }
      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        receivedAt = at;
        const status = event.type.slice('response.'.length);
        if (!envelope || (envelope.status !== undefined && envelope.status !== status)) invalid();
        response = { ...envelope, status };
        break;
      }
      if (envelope?.usage) {
        usage = { ...usage, ...responsesUsage(envelope) };
        options.reportUsage?.(usage, false);
      }
      const kind = pending.ingest(event);
      if (kind) {
        await begin();
        options.onOutput?.(at, kind);
      }
      await flush('reasoning');
      await flush('message');
      if (kind && at - lastSentAt >= 15_000) await send('ping');
    }
  }
  if (!response) throw new Error('Invalid Responses result.');
  if (response.error || response.status === 'failed' || response.status === 'cancelled') {
    fail(response.error, response.status === 'cancelled' ? 'response.cancelled' : 'json', response);
  }
  usage = { ...usage, ...responsesUsage(response) };
  const effort = objectRecord(response.reasoning)?.effort;
  if (isResponsesEffort(effort)) options.onEffort?.(effort);
  if (response.usage || response.status !== 'completed') options.reportUsage?.(usage, false);
  const items = pending.check(response, receivedAt, options.onOutput);
  const { content, output, stop } = responsesContent({ ...response, output: items }, options.request);
  const answer = { ...start, content, stop_reason: stop, usage: chatAnthropicUsage(usage) };
  await flush('reasoning');
  await flush('message');
  await options.beforeDelivery?.(answer, output);
  for (const entry of content.slice(block)) {
    if (entry.type === 'text') await text(entry.text);
    else {
      await send('content_block_start', { index: block, content_block: { ...entry, input: {} } });
      await send('content_block_delta', { index: block,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(entry.input) } });
    }
    await send('content_block_stop', { index: block++ });
    sent = 0;
  }
  options.reportUsage?.(usage, true);
  await send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: answer.usage });
  await send('message_stop');
  return answer;
}
