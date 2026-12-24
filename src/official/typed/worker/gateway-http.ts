import type { IncomingMessage } from 'node:http';
import { Agent, Dispatcher1Wrapper } from 'undici';
import type { GatewayActivityOptions } from './gateway-activity.js';
import { GatewayInputError } from './gateway-chat.js';
import type { UsageTotal } from './usage.js';

export interface GatewayForwardOptions extends Omit<GatewayActivityOptions, 'body' | 'upstreamBody'> {
  upstream: URL;
  model: string;
  apiKey: string;
  maxTokens?: number;
  scope: AbortSignal;
  excludedTools?: ReadonlySet<string>;
  onUsage?: (usage: UsageTotal & { reportedPrice?: unknown }) => unknown;
  onReasoningRejection?: (message?: string) => unknown;
}

// Node 24 fetch uses the legacy dispatcher interface. Scope these limits to model HTTP only.
const modelDispatcher = new Dispatcher1Wrapper(new Agent({
  headersTimeout: 10 * 60_000,
  bodyTimeout: 10 * 60_000, // Inactivity between reads, not the duration of a generation.
  allowH2: false,
}));
const maxRequestBytes = 16 * 1024 * 1024;

export function fetchModel(target: URL, init: RequestInit): Promise<Response> {
  const options = { ...init, dispatcher: modelDispatcher };
  return fetch(target, options);
}

export async function requestBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Keep the socket available for a 413 if the limit is crossed mid-upload.
  const source: AsyncIterable<Uint8Array> = request.iterator({ destroyOnReturn: false });
  for await (const chunk of source) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new GatewayInputError('请求超过网关允许的大小。', { cause: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new GatewayInputError('请求必须是有效的 JSON。');
  }
}

export function removeExcludedTools(body: unknown, excludedTools?: ReadonlySet<string>): void {
  if (!excludedTools?.size || !body || typeof body !== 'object' || !('tools' in body) || !Array.isArray(body.tools)) return;
  const excluded: ReadonlySet<unknown> = excludedTools;
  body.tools = body.tools.filter((tool: unknown) => {
    const name = tool && typeof tool === 'object' && 'name' in tool ? tool.name : undefined;
    return !excluded.has(name);
  });
}
