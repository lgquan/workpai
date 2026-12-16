function messageText(event) {
  return event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
}

function findRelay(agent, id) {
  const events = agent.session.snapshotEvents();
  const index = events.findIndex(event => event.type === 'user/message' && event.data.id === id);
  if (index < 0) return { found: false };
  const start = events.slice(0, index).findLast(event => event.type === 'turn/start');
  if (!start) return { found: true };
  const turn = start.data.turn;
  const ended = events.some(event => event.type === 'turn/end' && event.data.turn === turn);
  const reply = events.filter(event => event.type === 'assistant/message' && event.data.turn === turn && !event.data.interrupted)
    .map(messageText).filter(Boolean).at(-1);
  return { found: true, turn, ended, reply };
}

function pendingRelay(agent, id) {
  return [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => message.id === id);
}

function waitForRelayTurn(ctx, agent, id, initialTurn) {
  let turn = initialTurn;
  let disposed = false;
  let dispose = () => {};
  const promise = new Promise(resolve => {
    const stopClaim = ctx.on('agent/inbox/claimed', payload => {
      if (payload.agent?.session === agent.session && payload.message.id === id) turn = payload.turn;
    });
    const stopEvent = ctx.on('session/event', (session, event) => {
      if (session !== agent.session || turn === undefined || event.data?.turn !== turn) return;
      if (event.type === 'turn/end') finish(findRelay(agent, id).reply ?? '');
    });
    const stopDiscard = ctx.on('agent/inbox/discarded', ({ message }) => {
      if (message.id === id) finish('');
    });
    const stopDispose = ctx.on('session/disposed', session => {
      if (session === agent.session) finish('');
    });
    function finish(reply) {
      if (disposed) return;
      dispose();
      resolve(reply);
    }
    dispose = () => {
      if (disposed) return;
      disposed = true;
      stopClaim();
      stopEvent();
      stopDiscard();
      stopDispose();
    };
  });
  return { promise, dispose: () => dispose() };
}

export async function sendMarinaRelay(ctx, agent, { id, senderSessionId, text, waitForReply = false }) {
  const previous = findRelay(agent, id);
  if (previous.ended) return previous.reply ?? '';
  if (previous.found && !waitForReply) return '';
  if (pendingRelay(agent, id) && !waitForReply) return '';

  const waiting = waitForReply ? waitForRelayTurn(ctx, agent, id, previous.turn) : undefined;
  if (!previous.found && !pendingRelay(agent, id)) {
    try {
      agent.followup({ id, role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId },
        content: [{ type: 'text', text }],
      });
    } catch (error) {
      waiting?.dispose();
      throw error;
    }
  }
  if (!waiting) return '';
  return await waiting.promise;
}
