import { messageText } from '../../src/official/project-history.mjs';
import { wechatRequestPrefix } from '../../src/official/wechat-request.mjs';

export function globalReplyText(session, messageId, signal) {
  for (let end = session.seq; end > 0; end -= 256) {
    signal.throwIfAborted();
    const event = session.snapshotEvents(Math.max(0, end - 256), end).findLast(event =>
      event.type === 'assistant/message' && !event.data.interrupted && event.data.message.id === messageId);
    if (event) return messageText(event.data.message.content);
  }
  return '';
}

export function observeGlobalReadAloud(ctx, readAloud, isCurrent) {
  let turn;
  const send = (type, payload) => readAloud.update(turn.session.id, { requestId: turn.requestId, type, ...payload });
  const unsubscribe = [
    ctx.on('agent/inbox/claimed', ({ agent, message, turn: number }) => {
      if (!isCurrent(agent.id) || message.source?.kind !== 'user' || typeof message.source.rpcId !== 'string') return;
      const { rpcId } = message.source;
      if (rpcId.startsWith('screen-voice-') || rpcId.startsWith(wechatRequestPrefix)) {
        if (turn?.session === agent.session && turn.number === number && !turn.silent) send('cancel');
        turn = { session: agent.session, number, silent: true };
        return;
      }
      if (turn?.session === agent.session && turn.number === number) return;
      turn = { session: agent.session, number, requestId: rpcId };
    }),
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!turn || turn.silent || turn.session !== agent.session || !isCurrent(agent.id)) return;
      if (frame.type === 'start') {
        if (turn.number !== frame.turn) return;
        turn.attempt = { id: frame.attemptId, step: frame.step, text: '' };
        send('start');
        return;
      }
      const attempt = turn.attempt;
      if (!attempt || attempt.id !== frame.attemptId) return;
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
        attempt.text += frame.chunk.text;
        send('text', { id: attempt.id, text: attempt.text, partial: true, location: { turn: turn.number, step: attempt.step } });
      } else if (frame.type === 'end') {
        if (frame.outcome.eventType !== 'assistant/message') send('cancel');
        turn.attempt = undefined;
      }
    }),
    ctx.on('session/event', (session, event) => {
      if (!turn || turn.session !== session || event.data?.turn !== turn.number) return;
      if (turn.silent) {
        if (event.type === 'turn/end') turn = undefined;
        return;
      }
      if (event.type === 'assistant/message' && turn.attempt?.step === event.data.step) {
        const { message, interrupted } = event.data;
        if (interrupted || !isCurrent(session.id)) { send('cancel'); return; }
        const { id, step } = turn.attempt;
        send('text', { id, text: message.content.filter(block => block.type === 'text').map(block => block.text).join(''),
          partial: false, location: { turn: turn.number, step } });
        send('bind', { id, messageId: message.id });
      } else if (event.type === 'turn/end') {
        send(['completed', 'max-tokens'].includes(event.data.reason.kind) && isCurrent(session.id) ? 'finish' : 'cancel');
        turn = undefined;
      }
    }),
    ctx.on('session/disposed', session => {
      if (turn?.session === session) turn = undefined;
      if (isCurrent(session.id)) readAloud.closeSession(session.id);
    }),
  ];
  return () => unsubscribe.forEach(dispose => dispose());
}
