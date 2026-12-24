import { hasText, propertyRecord } from './gateway-values.js';

// JSON counts bytes. The SSE parser limits decoded strings in UTF-16 code units.
const observationLimit = 64 * 1024;

export type MessagesOutputKind = 'text' | 'tool' | 'reasoning';

export function messageOutputKind(event: unknown): MessagesOutputKind | undefined {
  const record = propertyRecord(event);
  const block = record?.type === 'content_block_start' ? propertyRecord(record.content_block)
    : record?.type === 'content_block_delta' ? propertyRecord(record.delta) : undefined;
  switch (block?.type) {
    case 'text':
    case 'text_delta': return hasText(block.text) ? 'text' : undefined;
    case 'thinking':
    case 'thinking_delta': return hasText(block.thinking) ? 'reasoning' : undefined;
    case 'redacted_thinking': return hasText(block.data) ? 'reasoning' : undefined;
    case 'input_json_delta': return hasText(block.partial_json) ? 'tool' : undefined;
    case 'tool_use':
    case 'server_tool_use': {
      const input = block.input;
      return input && typeof input === 'object' && Object.keys(input).length ? 'tool' : undefined;
    }
    default: return undefined;
  }
}

export async function* observeMessagesStream(
  source: AsyncIterable<Uint8Array>,
  onEvent: (event: unknown, arrivedAt: number) => void,
): AsyncGenerator<Uint8Array, void, unknown> {
  const decoder = new TextDecoder();
  let pending: string | null = '';
  let data: string | null = '';
  let endedWithCR = false;
  // A null buffer skips an oversized event until its next blank line. The
  // probe never modifies bytes or waits for the full response.
  function appendLine(fragment: string): string | null {
    return pending !== null && pending.length + fragment.length <= observationLimit ? pending + fragment : null;
  }
  for await (const bytes of source) {
    const arrivedAt = performance.now();
    const decoded = decoder.decode(bytes, { stream: true });
    if (decoded) {
      const decodedText: string = endedWithCR && decoded.startsWith('\n') ? decoded.slice(1) : decoded;
      endedWithCR = decodedText.endsWith('\r');
      const lines = decodedText.split(/\r\n|[\r\n]/u);
      const trailing = lines.pop();
      for (const fragment of lines) {
        const line = appendLine(fragment);
        pending = '';
        if (line === '') {
          if (data) {
            let event: unknown;
            try { event = JSON.parse(data); } catch { /* Leave protocol handling to the SDK. */ }
            if (event) onEvent(event, arrivedAt);
          }
          data = '';
        } else if (line === null || data !== null && data.length + line.length > observationLimit) {
          data = null;
        } else if (data !== null && line.startsWith('data:')) {
          data += line.slice(5).replace(/^ /u, '') + '\n';
        }
      }
      pending = appendLine(trailing ?? '');
    }
    yield bytes;
  }
}

export async function* observeMessagesJson(
  source: AsyncIterable<Uint8Array>,
  onMessage: (message: unknown) => void,
): AsyncGenerator<Uint8Array, void, unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const bytes of source) {
    size += bytes.length;
    if (size <= observationLimit) chunks.push(bytes);
    else chunks.length = 0;
    yield bytes;
  }
  if (chunks.length) {
    let message: unknown;
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* Relay upstream bytes as received. */ }
    if (propertyRecord(message)?.type === 'message') onMessage(message);
  }
}
