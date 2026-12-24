import { isAbsolute, relative } from 'node:path';
import { z } from 'zod';
import { WorkerError } from './worker/errors.js';
import { escapeRegExp } from './worker/regexp.js';

export type HistoryEvent = { type: string; data?: unknown; seq: number; time: number };
export interface Observation extends Disposable {
  events: readonly HistoryEvent[];
  inheritedEventCount: number;
  header: { origin?: string; cwd: string };
}
export interface SessionSummary {
  sessionId: string; blank?: boolean; origin?: string; cwd?: string;
  projections?: { values?: { title?: unknown } };
}
export interface SessionQuery {
  observeSession(id: string, options: { projectionMode: 'none'; signal: AbortSignal }): Promise<Observation>;
}
type Entry = { message: number; seq: number; time: number; speaker: string; text: string };
type HistoryCallbacks = {
  listSessions(signal: AbortSignal): Promise<readonly SessionSummary[]>;
  readEvents(id: string, observation: Observation, signal: AbortSignal): Promise<readonly HistoryEvent[]>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export const projectRouterReply = 'plugin:workpai/project-router-reply';

export function messageText(content: unknown) {
  return Array.isArray(content) ? content.flatMap((block: unknown) => isRecord(block) && block.type === 'text'
    && typeof block.text === 'string' ? [block.text] : []).join('\n') : '';
}

export function publicEvent({ type, data }: Pick<HistoryEvent, 'type' | 'data'>) {
  if (!isRecord(data)) return [];
  const source = isRecord(data.source) ? data.source.kind : undefined;
  if (type === 'user/message' && source === 'user') return [{ speaker: '用户', text: messageText(data.content) }];
  if (type === 'user/message' && source === 'workpai-expert-delivery') {
    return [{ speaker: '任务交付', text: messageText(Array.isArray(data.content) ? data.content.slice(1) : undefined) }];
  }
  if (type === 'assistant/message') return [{ speaker: '助手', text: messageText(isRecord(data.message) ? data.message.content : undefined) }];
  if (type === projectRouterReply && data.status === 'completed') {
    return [{ speaker: '用户', text: typeof data.text === 'string' ? data.text : '' }, { speaker: '项目助手', text: typeof data.reply === 'string' ? data.reply : '' }];
  }
  if (type === projectRouterReply && data.status === 'failed') return [{ speaker: '用户', text: typeof data.text === 'string' ? data.text : '' }];
  return [];
}

const pageSize = 6;
const excerptSize = 700;
const originalSize = 4400;
const nonnegativeIndex = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const historyInput = z.strictObject({
  conversationId: z.string().min(1).max(256).optional().describe('会话 ID，省略时可跨当前项目搜索或列出会话。'),
  query: z.string().trim().min(1).max(200).optional().describe('搜索公开原文的关键词或短语。中文可用明确的短词。'),
  message: nonnegativeIndex.optional().describe('指定会话中的消息编号。有此参数时读取该消息的原文。'),
  offset: nonnegativeIndex.default(0).describe('从返回的 nextOffset 继续查阅，首页省略。'),
});

export const projectHistoryTool = {
  name: 'read_project_history',
  description: '只读查阅当前项目会话的用户消息和助手答复。传 query 搜索，包括早期消息；可加 conversationId 缩小范围。'
    + '只传 conversationId 按时间顺序列消息，再加 message 分页读指定消息原文。无参数列出正式项目会话及总数，排除空白草稿。'
    + '结果附会话 ID、消息编号、发言人和可用时间。nextOffset 非空时带上原参数继续查阅。',
  parameters: z.toJSONSchema(historyInput, { io: 'input' }),
};

function publicMessages(observation: Pick<Observation, 'events' | 'inheritedEventCount'>) {
  const messages: Entry[] = [];
  const { events, inheritedEventCount } = observation;
  for (let position = inheritedEventCount; position < events.length; position++) {
    const event = events[position];
    for (const { speaker, text } of publicEvent(event)) {
      if (typeof text === 'string' && text.trim()) {
        messages.push({ message: messages.length, seq: event.seq, time: event.time, speaker, text });
      }
    }
  }
  return messages;
}

function preview({ text, ...entry }: Entry, start = 0) {
  return { ...entry, text: text.slice(start, start + excerptSize), excerpt: start > 0 || text.length > excerptSize };
}

export async function readProjectHistory(
  sessionQuery: SessionQuery, currentScope: () => { ids: Set<string>; cwd: string }, conversationId: string | undefined,
  rawInput: unknown, signal: AbortSignal, { readEvents, listSessions }: HistoryCallbacks,
) {
  const parsed = historyInput.safeParse(rawInput);
  if (!parsed.success) throw new WorkerError('请使用返回的会话 ID、消息编号和分页位置。');
  const { conversationId: selected, query, message, offset } = parsed.data;
  if (message !== undefined && (!selected || query)) throw new WorkerError('读取原文需指定会话 ID 和消息编号。');
  if (!selected && !query) {
    const summaries = await listSessions(signal);
    signal.throwIfAborted();
    const { ids, cwd } = currentScope();
    const visible = summaries.filter(row => ids.has(row.sessionId) && !row.blank
      && row.origin !== 'subagent' && typeof row.cwd === 'string' && isAbsolute(row.cwd) && relative(cwd, row.cwd) === '');
    const currentIndex = visible.findIndex(row => row.sessionId === conversationId);
    if (currentIndex > 0) visible.unshift(...visible.splice(currentIndex, 1));
    const end = offset + pageSize;
    return { total: visible.length, nextOffset: end < visible.length ? end : null,
      conversations: visible.slice(offset, end).map(row => {
        const title = row.projections?.values?.title;
        return { conversationId: row.sessionId, title: typeof title === 'string' ? title.slice(0, 180) : undefined };
      }) };
  }
  const scope = currentScope();
  const ids = selected ? [selected] : [...scope.ids];
  if (!selected && conversationId && scope.ids.has(conversationId)) {
    ids.splice(ids.indexOf(conversationId), 1);
    ids.unshift(conversationId);
  }
  const pattern = query && new RegExp(escapeRegExp(query), 'iu');
  const entries = [];
  let skipped = 0;
  let incomplete = false;

  for (const id of ids) {
    signal.throwIfAborted();
    if (!scope.ids.has(id)) {
      if (selected) throw new WorkerError('该会话不在当前项目的可查阅范围内。', 403);
      continue;
    }
    try {
      using observation = await sessionQuery.observeSession(id, { projectionMode: 'none', signal });
      signal.throwIfAborted();
      const { header } = observation;
      if (header.origin === 'subagent' || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)
          || relative(scope.cwd, header.cwd) !== '' || (selected && !currentScope().ids.has(id))) {
        if (selected) throw new WorkerError('该会话不在当前项目的可查阅范围内。', 403);
        continue;
      }
      const messages = publicMessages({ events: await readEvents(id, observation, signal), inheritedEventCount: 0 });
      if (!currentScope().ids.has(id)) throw new WorkerError('该会话不在当前项目的可查阅范围内。', 403);
      if (message !== undefined) {
        const entry = messages[message];
        if (!entry) throw new WorkerError('这个会话里没有该编号的公开消息。', 404);
        const end = offset + originalSize;
        return { ...entry, conversationId: id, text: entry.text.slice(offset, end), nextOffset: end < entry.text.length ? end : null };
      }
      if (!pattern) {
        return { conversationId: id, messages: messages.slice(offset, offset + pageSize).map(entry => preview(entry)),
          nextOffset: offset + pageSize < messages.length ? offset + pageSize : null };
      }
      for (const entry of messages.reverse()) {
        const match = pattern.exec(entry.text);
        if (match && skipped++ >= offset) entries.push({ ...preview(entry, Math.max(0, match.index - 170)), conversationId: id });
        if (entries.length > pageSize) break;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (selected || id === conversationId) throw error;
      incomplete = true;
    }
    if (entries.length > pageSize) break;
  }
  const available = currentScope().ids;
  return { matches: entries.slice(0, pageSize).filter(entry => available.has(entry.conversationId)),
    nextOffset: entries.length > pageSize ? offset + pageSize : null, ...(incomplete && { incomplete }) };
}
