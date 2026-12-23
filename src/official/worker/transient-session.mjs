import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';

// The Worker history and tool sessions are views. The host owns the durable conversation.
export function transientSessionData(ctx, id, { seed, meta } = {}) {
  const header = buildSessionHeader(id, meta);
  const log = checkSessionLog(id, header, seed, undefined, 'snapshot');
  return new ArraySessionData(log, ctx.sessionData);
}

export function prepareTransientSession(ctx, id, options) {
  return ctx.sessions.prepare(transientSessionData(ctx, id, options), { mode: 'create' });
}
