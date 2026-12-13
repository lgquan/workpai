import { messageText } from '../../../src/official/project-history.mjs';

export function globalMessage(event) {
  const user = event.type === 'user/message' && event.data.source.kind === 'user';
  const assistant = event.type === 'assistant/message' && !event.data.interrupted;
  if (!user && !assistant) return;
  const text = messageText(user ? event.data.content : event.data.message.content).trim();
  if (text) return { seq: event.seq, time: event.time, role: user ? 'user' : 'assistant', text };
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
