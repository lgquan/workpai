import { createHash } from 'node:crypto';
import { z } from 'zod';
import { GatewayInputError } from './gateway-chat.js';
import { modelRejectionMessages } from './gateway-errors.js';
import { objectRecord } from './gateway-values.js';

// The SDK transcript stores the visible tool exchange. Store only the missing protocol
// data, anchored to the corresponding group, never another copy of arguments or results.
type Item = Record<string, unknown>;
const maxBytes = 4 * 1024 * 1024;
const maxGroups = 256;
const groupSchema = z.object({
  agent: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  assistant: z.string().min(1).max(160),
  calls: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/u), digest: z.string().length(64) })).min(1).max(1024),
  parts: z.array(z.object({
    offset: z.number().int().min(-1024).max(1024),
    item: z.object({
      type: z.literal('reasoning'), id: z.string().max(512).optional(),
      encrypted_content: z.string().min(1).max(maxBytes).optional(),
      summary: z.array(z.object({ type: z.literal('summary_text'), text: z.string().max(maxBytes) })).max(1024),
    }).refine(item => Boolean(item.encrypted_content || (item.id && item.summary.length))),
  })).max(1024),
  phases: z.array(z.object({
    offset: z.number().int().min(-1024).max(1024), digest: z.string().length(64),
    phase: z.enum(['commentary', 'final_answer']),
  })).max(1024),
});
export type ResponsesGroup = z.infer<typeof groupSchema>;
export interface StoredResponsesReplay {
  version: 1;
  sessionId: string;
  groups: ResponsesGroup[];
  compacted?: true;
}

type ReplayChange = { kind: 'capture'; group: ResponsesGroup } | { kind: 'compact' }
  | { kind: 'prune'; discarded: ReadonlySet<string> };

export class InvalidResponsesHistory extends GatewayInputError {
  constructor() {
    super(modelRejectionMessages.history);
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fingerprint(call: Item) {
  if (typeof call.arguments !== 'string') throw new InvalidResponsesHistory();
  return digest([call.name, JSON.parse(call.arguments)]);
}

function groupFor(assistant: string, output: Item[], agent?: string, allowSummaryOnly?: boolean): ResponsesGroup | undefined {
  const calls: ResponsesGroup['calls'] = [];
  const parts: { offset: number; item: Item }[] = [];
  const phases: ResponsesGroup['phases'] = [];
  let position = 0;
  let anchor: number | undefined;
  for (const item of output) {
    if (item.type === 'reasoning') {
      const publicItem = allowSummaryOnly && item.id && Array.isArray(item.summary) && item.summary.length;
      if (item.encrypted_content || publicItem) parts.push({ offset: position, item });
    } else if (item.type === 'function_call' && typeof item.call_id === 'string') {
      anchor ??= position;
      calls.push({ id: item.call_id, digest: fingerprint(item) });
      position++;
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        const text = objectRecord(part)?.text;
        if (!text) continue;
        if (item.phase === 'commentary' || item.phase === 'final_answer') {
          phases.push({ offset: position, digest: digest(text), phase: item.phase });
        }
        position++;
      }
    }
  }
  if (anchor === undefined || (!parts.length && !phases.length)) return;
  for (const row of [...parts, ...phases]) row.offset -= anchor;
  const parsed = groupSchema.safeParse({ assistant, calls, parts, phases, ...(agent && { agent: digest(agent) }) });
  if (!parsed.success) throw new InvalidResponsesHistory();
  return parsed.data;
}

// One instance per gateway and SDK session. The caller only restores records for the
// same Worker, workspace, route and native session. No process-wide tool-ID lookup.
export function createResponsesReplay(
  restored: readonly StoredResponsesReplay[] = [],
  persist?: (change: ReplayChange) => Promise<void>,
) {
  const groups = new Map<string, ResponsesGroup>();
  let bytes = 0;
  let invalid = false;
  const key = (id: string, agent?: string) => (agent ?? '') + ':' + id;
  function remember(group: ResponsesGroup) {
    const size = Buffer.byteLength(JSON.stringify(group));
    if (bytes + size > maxBytes || new Set(groups.values()).size >= maxGroups
      || group.calls.some(call => groups.has(key(call.id, group.agent)))) throw new InvalidResponsesHistory();
    for (const call of group.calls) groups.set(key(call.id, group.agent), group);
    bytes += size;
  }
  try {
    for (const record of restored) {
      if (record.version !== 1 || !Array.isArray(record.groups)) throw new InvalidResponsesHistory();
      for (const entry of record.groups) remember(groupSchema.parse(entry));
    }
  } catch {
    invalid = true;
  }
  let pending = Promise.resolve();
  let compacted = !invalid && restored.some(record => record.compacted === true);
  function enqueue(signal: AbortSignal, update: () => Promise<void>) {
    const save = pending.then(async () => {
      signal.throwIfAborted();
      try {
        await update();
      } catch {
        invalid = true;
        throw new InvalidResponsesHistory();
      }
    });
    pending = save.catch(() => {});
    return save;
  }
  return {
    reset() { groups.clear(); bytes = 0; invalid = compacted = false; },
    // The compact boundary itself has no list of retained tool calls. Wait for the first
    // successful post-boundary parent request, even if the app restarts in between.
    compact(signal: AbortSignal) {
      if (!groups.size) return;
      return enqueue(signal, async () => {
        await persist?.({ kind: 'compact' });
        compacted = true;
      });
    },
    prune(input: Item[], signal: AbortSignal) {
      if (!compacted || invalid) return;
      const live = new Set(input.filter(row => row.type === 'function_call').map(row => row.call_id));
      return enqueue(signal, async () => {
        const obsolete = [...new Set(groups.values())].filter(group =>
          !group.agent && !group.calls.some(call => live.has(call.id)));
        await persist?.({ kind: 'prune', discarded: new Set(obsolete.map(group => group.assistant)) });
        for (const group of obsolete) {
          for (const call of group.calls) groups.delete(key(call.id));
          bytes -= Buffer.byteLength(JSON.stringify(group));
        }
        compacted = false;
      });
    },
    capture(assistant: string, output: Item[], signal: AbortSignal, agent?: string, allowSummaryOnly?: boolean) {
      if (invalid) throw new InvalidResponsesHistory();
      const group = groupFor(assistant, output, agent, allowSummaryOnly);
      if (!group) return;
      return enqueue(signal, async () => {
        if (invalid) throw new InvalidResponsesHistory();
        remember(group);
        await persist?.({ kind: 'capture', group });
      });
    },
    apply(input: Item[], agent?: string) {
      const scope = agent && digest(agent);
      if (invalid && input.some(row => row.type === 'function_call')) throw new InvalidResponsesHistory();
      const anchors = new Map<ResponsesGroup, number>();
      const counts = new Map<ResponsesGroup, number>();
      for (const [index, item] of input.entries()) {
        if (item.type !== 'function_call' || typeof item.call_id !== 'string') continue;
        const group = groups.get(key(item.call_id, scope));
        if (!group) continue;
        const count = counts.get(group) ?? 0;
        const call = group.calls[count];
        if (call?.id !== item.call_id || call.digest !== fingerprint(item)) throw new InvalidResponsesHistory();
        if (!count) anchors.set(group, index);
        counts.set(group, count + 1);
      }
      const insert = new Map<number, Item[]>();
      for (const [group, index] of anchors) {
        if (counts.get(group) !== group.calls.length) throw new InvalidResponsesHistory();
        for (const { offset, phase, digest: hash } of group.phases) {
          const message = input[index + offset];
          if (message?.role === 'assistant' && typeof message.content === 'string' && digest(message.content) === hash) {
            message.phase = phase;
          }
        }
        for (const { offset, item } of group.parts) {
          const at = index + offset;
          if (at < 0 || at > input.length || input.slice(Math.min(index, at), Math.max(index, at))
            .some(row => row.role !== 'assistant' && row.type !== 'function_call')) throw new InvalidResponsesHistory();
          const items = insert.get(at) ?? [];
          items.push(item);
          insert.set(at, items);
        }
      }
      return insert.size ? input.flatMap((item, index) => [...(insert.get(index) ?? []), item]) : input;
    },
  };
}

export type ResponsesReplay = ReturnType<typeof createResponsesReplay>;
