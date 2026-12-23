import { messageText } from '../../../src/official/project-history.mjs';

export function globalMessage(event) {
  const user = event.type === 'user/message' && event.data.source.kind === 'user';
  const assistant = event.type === 'assistant/message' && !event.data.interrupted;
  if (!user && !assistant) return;
  const text = messageText(user ? event.data.content : event.data.message.content).trim();
  if (text) return { seq: event.seq, time: event.time, role: user ? 'user' : 'assistant', text };
}

function referencedMessage(event, ref) {
  const message = event && globalMessage(event);
  if (!message || message.seq !== (ref.originalSeq ?? ref.seq) || message.role !== ref.role) return;
  if (ref.time !== undefined && message.time !== ref.time) return;
  return { ...message, seq: ref.seq };
}

export async function readGlobalMessage(readEvent, sessionId, ref, signal) {
  const event = await readEvent(ref.sessionId ?? sessionId, ref.originalSeq ?? ref.seq, signal);
  return referencedMessage(event, ref);
}

export async function readGlobalMessages(refs, { readEvent, observeSession }, signal) {
  const messages = [];
  // DSH materializes a complete log per observation. Keep only the cited text before releasing each lease.
  for (const [id, indexes] of Map.groupBy(refs.keys(), index => refs[index].sessionId)) {
    signal.throwIfAborted();
    using observation = await observeSession?.(id, signal);
    signal.throwIfAborted();
    const events = observation?.events;
    for (const index of indexes) {
      signal.throwIfAborted();
      const ref = refs[index];
      messages[index] = events ? referencedMessage(events[ref.originalSeq ?? ref.seq], ref)
        : await readGlobalMessage(readEvent, id, ref, signal);
    }
  }
  return messages;
}

export async function restoreGlobalTurns(carried, reader, signal) {
  const refs = carried.flatMap(turn => turn.messages.map(ref => ({ ...ref, sessionId: turn.sessionId })));
  const messages = await readGlobalMessages(refs, reader, signal);
  if (messages.some(message => !message)) throw new Error('Missing Marina memory source');
  let offset = 0;
  return carried.map(turn => {
    const start = offset;
    offset += turn.messages.length;
    return { ...turn, messages: messages.slice(start, offset) };
  });
}

export function globalSources(turns, sessionId) {
  const mixed = turns[0].sessionId !== undefined;
  const refs = [];
  for (const turn of turns) {
    for (const { seq, time, role } of turn.messages) {
      // The transcript addresses each message by a single integer, but event numbers restart per segment.
      refs.push(mixed ? { sessionId: turn.sessionId ?? sessionId, originalSeq: seq, seq: refs.length, time, role }
        : { seq, time, role });
    }
  }
  return refs;
}

export function currentGlobalUserMessage(session) {
  const end = session.seq;
  for (let last = end; last > 0; last -= 64) {
    const events = session.snapshotEvents(Math.max(0, last - 64), last);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.type === 'turn/start' || event.type === 'turn/end') return;
      if (event.type === 'user/message' && event.data.source.kind === 'user') return globalMessage(event);
    }
  }
}

export function readGlobalTurns(session, { cursor, batchEnd }, maximum, cutoff = session.seq) {
  let draft;
  let cut = cursor;
  const turns = [];
  const end = Math.min(session.seq, batchEnd ?? session.seq, cutoff);
  for (let offset = cursor; offset < end; offset += 256) {
    const events = session.snapshotEvents(offset, Math.min(offset + 256, end));
    for (const event of events) {
      if (event.type === 'turn/start') draft = { startedAt: event.time, number: event.data.turn, messages: [] };
      if (!draft) {
        if (!turns.length) cut = event.seq + 1;
        continue;
      }
      const message = globalMessage(event);
      if (message) draft.messages.push(message);
      if (event.type !== 'turn/end' || event.data.turn !== draft.number) continue;
      if (event.data.reason.kind === 'completed' && draft.messages.some(item => item.role === 'user')) {
        turns.push({ ...draft, endedAt: event.time, next: event.seq + 1 });
        if (turns.length === maximum) return { cut, turns };
      } else if (!turns.length) cut = event.seq + 1;
      draft = undefined;
    }
  }
  return { cut, turns };
}
