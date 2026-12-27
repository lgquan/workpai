import type { IncomingMessage } from 'node:http';
import { Agent, Dispatcher1Wrapper } from 'undici';
import type { GatewayActivityOptions } from './gateway-activity.js';
import { GatewayInputError } from './gateway-chat.js';
import { objectRecord } from './gateway-values.js';
import type { UsageTotal } from './usage.js';
import type { ResponsesErrorEvent, ResponsesStreamError } from './gateway-responses-stream.js';
import type { ResponsesErrorInfo } from './gateway-errors.js';

// Only local enums and transport metadata may enter the per-attempt ledger.
export interface ResponsesFailure extends Partial<ResponsesErrorInfo> {
  stage: 'connect' | 'http' | 'json' | 'stream' | 'upstream-event' | 'replay' | 'delivery' | ResponsesStreamError['stage'];
  stream: boolean;
  upstreamStatus?: number;
  gatewayStatus: number;
  hadOutput: boolean;
  event?: ResponsesErrorEvent;
}

export interface GatewayForwardOptions extends Omit<GatewayActivityOptions, 'body' | 'upstreamBody'> {
  upstream: URL;
  model: string;
  apiKey: string;
  maxTokens?: number;
  scope: AbortSignal;
  excludedTools?: ReadonlySet<string>;
  canUseSkill?: (name: string) => boolean;
  onUsage?: (usage: UsageTotal & { reportedPrice?: unknown; responseFailure?: ResponsesFailure }) => unknown;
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

const skillHeader = '<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n';
const reminderEnd = '\n</system-reminder>';

// On resume the SDK replays earlier skill listings even after a mode change. Only narrow
// its dedicated reminder blocks on the outgoing request. Leave the transcript and tool results intact.
function filterSkillReminders(body: unknown, canUseSkill: (name: string) => boolean) {
  const messages = objectRecord(body)?.messages;
  if (!Array.isArray(messages)) return;
  for (const entry of messages) {
    const message = objectRecord(entry);
    if (message?.role !== 'user' || !Array.isArray(message.content)) continue;
    const blocks: unknown[] = message.content;
    if (blocks.length < 2) continue;
    // sdkUserContent places the human prompt before images, native instructions and voice guidance.
    // Tool results can instead be followed by an SDK listing with no human prompt.
    const prompt = blocks.findLastIndex(value => {
      const block = objectRecord(value);
      return block?.type === 'text' && typeof block.text === 'string'
        && !block.text.startsWith('<voice-reply-guidance>\n') && !block.text.startsWith('<skill_content name="');
    });
    const toolUpdate = prompt === blocks.length - 1 && blocks.some(b => objectRecord(b)?.type === 'tool_result');
    for (let i = toolUpdate ? prompt : prompt - 1; i >= 0; i--) {
      const block = objectRecord(blocks[i]);
      if (block?.type !== 'text' || typeof block.text !== 'string'
        || !block.text.startsWith(skillHeader) || !block.text.endsWith(reminderEnd)) continue;
      const rows = block.text.slice(skillHeader.length, -reminderEnd.length).split(/\n(?=- [\w.:-]+: )/u);
      const keep = rows.filter(row => {
        const name = /^- ([\w.:-]+): /u.exec(row)?.[1];
        return !name || canUseSkill(name);
      });
      if (!keep.length) blocks.splice(i, 1);
      else if (keep.length !== rows.length) block.text = skillHeader + keep.join('\n') + reminderEnd;
    }
  }
}

export async function requestBody(request: IncomingMessage, canUseSkill?: GatewayForwardOptions['canUseSkill']): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Keep the socket available for a 413 if the limit is crossed mid-upload.
  const source: AsyncIterable<Uint8Array> = request.iterator({ destroyOnReturn: false });
  for await (const chunk of source) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new GatewayInputError('请求超过网关允许的大小。', { cause: 413 });
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new GatewayInputError('请求必须是有效的 JSON。');
  }
  if (canUseSkill) filterSkillReminders(body, canUseSkill);
  return body;
}

export function removeExcludedTools(body: unknown, excludedTools?: ReadonlySet<string>): void {
  if (!excludedTools?.size || !body || typeof body !== 'object' || !('tools' in body) || !Array.isArray(body.tools)) return;
  const excluded: ReadonlySet<unknown> = excludedTools;
  body.tools = body.tools.filter((tool: unknown) => {
    const name = tool && typeof tool === 'object' && 'name' in tool ? tool.name : undefined;
    return !excluded.has(name);
  });
}
