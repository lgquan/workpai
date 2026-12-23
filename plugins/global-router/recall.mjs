import { z } from 'zod';
import { globalMessage } from '../memory/global/sources.mjs';

const position = z.int().nonnegative();
const sourceInput = z.strictObject({
  id: z.int().positive(),
  cursor: z.strictObject({ index: position, offset: position }).optional(),
});
const timestamp = position.max(8_640_000_000_000_000);
const chatInput = z.strictObject({
  query: z.string().trim().min(1).max(400).refine(text => !text.includes('\0')),
  from: timestamp.optional(), to: timestamp.optional(), offset: position.optional(),
}).refine(({ from, to }) => from === undefined || to === undefined || from <= to);
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_input, result) => [{ type: 'text', text: JSON.stringify(result) }],
};
const pageSize = 6;

// Read only the events cited by this memory, even when multiple turns share a block.
async function readSource({ id, cursor }, { session, rows, memory, archive, signal, checkAccess }) {
  const unavailable = { status: 'unavailable', messages: [] };
  const entry = memory.sourceFor(id);
  if (!entry) return unavailable;
  const history = new Map(rows.map(row => [row.sessionId, row]));
  const accessible = source => source === session.id || history.has(source);
  if (!accessible(entry.sessionId) || entry.sources.some(ref => !accessible(ref.sessionId ?? entry.sessionId))) return unavailable;
  const messages = [];
  let block;
  let blockSession;
  let remaining = 6000;
  let { index = 0, offset = 0 } = cursor ?? {};
  while (index < entry.sources.length && remaining > 0 && messages.length < 20) {
    const ref = entry.sources[index];
    const sessionId = ref.sessionId ?? entry.sessionId;
    const seq = ref.originalSeq ?? ref.seq;
    if (sessionId === session.id) block = session.snapshotEvents(seq, seq + 1);
    else if (blockSession !== sessionId || seq > block.at(-1).seq || seq < block[0].seq) {
      block = await archive.block(history.get(sessionId), seq + 1, signal);
      checkAccess();
    }
    blockSession = sessionId;
    const event = block.find(item => item.seq === seq);
    const message = event && globalMessage(event);
    if (!message || message.role !== ref.role || message.time !== ref.time || offset >= message.text.length) return unavailable;
    let end = offset + remaining;
    if (message.text.codePointAt(end - 1) > 0xffff) end--;
    if (end === offset) break;
    const text = message.text.slice(offset, end);
    offset += text.length;
    remaining -= text.length;
    const partial = offset < message.text.length;
    messages.push({ ...message, seq: ref.seq, text, partial });
    if (partial) break;
    index++;
    offset = 0;
  }
  // The user can delete an individual memory while an older block is loading.
  if (!memory.sourceFor(id)) return unavailable;
  return { status: 'ok', messages, nextCursor: index < entry.sources.length ? { index, offset } : null };
}

function excerpt({ text, ...source }, needle) {
  if (text.length <= 800) return { ...source, text };
  const start = Math.max(0, text.toLowerCase().indexOf(needle) - 200);
  const fragment = text.slice(start, start + 800).toWellFormed();
  return { ...source, text: (start ? '…' : '') + fragment + (start + 800 < text.length ? '…' : '') };
}

async function searchChat(input, { session, rows, archive, signal, checkAccess }) {
  const { query, from = 0, to = Number.MAX_SAFE_INTEGER, offset = 0 } = input;
  const needle = query.toLowerCase();
  const results = [];
  let skip = offset;
  // Walk the mutable tail in reverse and skip the question that triggered this lookup.
  let pastCurrentTurn = false;
  for (let end = session.seq; end > 0 && results.length <= pageSize; end -= 256) {
    const events = session.snapshotEvents(Math.max(0, end - 256), end);
    for (let i = events.length - 1; i >= 0 && results.length <= pageSize; i--) {
      const event = events[i];
      if (event.type === 'turn/end') pastCurrentTurn = true;
      if (!pastCurrentTurn || event.time < from || event.time > to) continue;
      const message = globalMessage(event);
      if (!message?.text.toLowerCase().includes(needle)) continue;
      if (skip) skip--;
      else results.push({ sessionId: session.id, ...message });
    }
  }
  if (rows.length && results.length <= pageSize) {
    results.push(...await archive.search(rows, { query, from, to }, skip, pageSize + 1 - results.length, signal, checkAccess));
  }
  return { messages: results.slice(0, pageSize).map(message => excerpt(message, needle)),
    nextOffset: results.length > pageSize ? offset + pageSize : null };
}

export function registerRecallTools(agent, memory, archive, historyFor) {
  function register(name, description, schema, read) {
    agent.ctx.tools.register({
      name, description, parameters: z.toJSONSchema(schema, { io: 'input' }), output,
      async execute(input, { signal }) {
        function checkAccess() {
          signal.throwIfAborted();
          return historyFor(agent.id);
        }
        const rows = checkAccess();
        const result = await read(schema.parse(input), { session: agent.session, rows, memory, archive, signal, checkAccess });
        checkAccess();
        return result;
      },
    });
  }
  register('read_global_memory_source',
    '用 search_global_memory 返回的摘要 id 按顺序核对用户和 Marina 的原话。把 nextCursor 作为 cursor 续读。unavailable 表示原话已不可用。',
    sourceInput, readSource);
  register('search_global_chat',
    '在此前的 Marina 聊天中查找连续关键词，包括没有整理为记忆的对话。from 和 to 为 Unix 毫秒，含边界。按新到旧返回原话片段，用 nextOffset 作为 offset 翻页。',
    chatInput, searchChat);
}
