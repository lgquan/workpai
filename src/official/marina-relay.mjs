import { addAbortListener } from 'node:events';

// Bound the wait for Marina's summary, independently of the Worker execution.
const recheckMs = 30_000;
const idleChecks = 5 * 60_000 / recheckMs;
const maxChecks = 15 * 60_000 / recheckMs;

function findRelay(agent, id) {
  const events = agent.session.snapshotEvents();
  const index = events.findIndex(event => event.type === 'user/message' && event.data.id === id);
  if (index < 0) return { found: false };
  const start = events.findLastIndex((event, i) => i < index && event.type === 'turn/start');
  if (start < 0) return { found: true };
  const turn = events[start].data.turn;
  const end = events.findIndex((event, i) => i > index && event.type === 'turn/end' && event.data.turn === turn);
  if (end < 0) return { found: true, turn, ended: false };
  // A steer or another report can share this turn. Only a reply belonging
  // exclusively to this relay may leave the desktop, including on recovery.
  const batch = events.slice(start + 1, end);
  if (batch.some(event => event.type === 'user/message' && event.data.id !== id
      && ['user', 'agent-message'].includes(event.data.source?.kind))) {
    return { found: true, turn, ended: true, reply: '' };
  }
  const final = batch.findLast(event => event.type === 'assistant/message' && event.data.turn === turn);
  const reason = events[end].data.reason?.kind;
  const complete = !reason || reason === 'completed' || reason === 'max-tokens';
  const reply = complete && final && !final.data.interrupted
    ? final.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim() : '';
  return { found: true, turn, ended: true, reply };
}

function pendingRelay(agent, id) {
  return [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => message.id === id);
}

function waitForRelayTurn(ctx, agent, id, initialTurn, signal, waitForReply) {
  const unavailable = waitForReply ? '' : undefined;
  let turn = initialTurn;
  let checks = 0;
  let inactive = 0;
  let disposed = false;
  let dispose = () => {};
  const promise = new Promise(resolve => {
    const stopClaim = ctx.on('agent/inbox/claimed', payload => {
      if (payload.agent?.session !== agent.session || payload.message.id !== id) return;
      turn = payload.turn;
      inactive = 0;
      // Desktop can notify as soon as Marina starts processing the report.
      if (!waitForReply) finish('');
    });
    const stopEvent = ctx.on('session/event', (session, event) => {
      if (session !== agent.session || turn === undefined || event.data?.turn !== turn) return;
      if (event.type === 'turn/end') {
        try {
          const entry = findRelay(agent, id);
          // Pre-step rejection can end the claimed turn before user/message.
          if (!entry.found || entry.ended) finish(entry.reply ?? '');
        } catch {
          finish('');
        }
      } else if (['step/start', 'assistant/message', 'tool/result'].includes(event.type)) inactive = 0;
    });
    const stopDiscard = ctx.on('agent/inbox/discarded', ({ message }) => {
      if (message.id === id) finish(unavailable);
    });
    const stopDispose = ctx.on('session/disposed', session => {
      if (session === agent.session) finish(unavailable);
    });
    const timer = setInterval(() => {
      checks++;
      inactive++;
      try {
        const entry = findRelay(agent, id);
        if (entry.ended) return finish(entry.reply);
        if (entry.found && !waitForReply) return finish('');
        if (entry.turn !== undefined && turn !== entry.turn) {
          turn = entry.turn;
          inactive = 0;
        }
        if (!entry.found && turn === undefined && !pendingRelay(agent, id)) return finish(unavailable);
      } catch {
        // The session can be disposed before its listener fires.
        return finish(unavailable);
      }
      if (inactive >= idleChecks || checks >= maxChecks) discardPending();
    }, recheckMs);
    timer.unref();
    function abort() {
      // Keep the pending message on shutdown so a restored subscription can
      // recover it by id. Superseded questions and revoked subscriptions expire.
      if (signal.reason === 'invalidated') discardPending();
      else finish(unavailable);
    }
    function discardPending() {
      finish(unavailable);
      try {
        if (pendingRelay(agent, id)) agent.inbox.remove(id);
      } catch (error) {
        ctx.logger?.warn('Marina follow-up inbox already closed: %s', error.name);
      }
    }
    signal?.addEventListener('abort', abort, { once: true });
    function finish(reply) {
      if (disposed) return;
      dispose();
      resolve(reply);
    }
    dispose = () => {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      signal?.removeEventListener('abort', abort);
      stopClaim();
      stopEvent();
      stopDiscard();
      stopDispose();
    };
  });
  return { promise, dispose: () => dispose() };
}

export async function sendMarinaRelay(ctx, agent, { id, senderSessionId, text, waitForReply = false, signal }) {
  if (signal?.aborted) return '';
  const previous = findRelay(agent, id);
  if (previous.ended) return previous.reply ?? '';
  if (previous.found && !waitForReply) return '';

  // Until claim, even desktop alerts must remain cancellable in the inbox.
  const waiting = waitForRelayTurn(ctx, agent, id, previous.turn, signal, waitForReply);
  if (!previous.found && !pendingRelay(agent, id)) {
    try {
      agent.followup({ id, role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId },
        content: [{ type: 'text', text }],
      });
    } catch (error) {
      waiting.dispose();
      throw error;
    }
  }
  return await waiting.promise;
}

export async function relayWorkerReport(ctx, origin, valid, input) {
  const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(recheckMs)]);
  const expired = Promise.withResolvers();
  using listener = addAbortListener(deadline, () => expired.resolve(undefined));
  try {
    const resolved = await Promise.race([ctx.sessionController.resolveAgent(origin), expired.promise]);
    if (!resolved?.agent || deadline.aborted || !valid()) return;
    return await sendMarinaRelay(ctx, resolved.agent, input);
  } catch (error) {
    if (!input.signal.aborted) ctx.logger.warn('Marina follow-up unavailable: %s', error.name);
  }
}
