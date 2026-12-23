import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { healthEvent } from './worker/native-conversation.mjs';
import { createRunHealth, reviewInterval } from './worker/run-health.mjs';

const questionTools = new Set(['ask_user_question', 'request_user_input']);

function hasOutput(chunk) {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return Boolean(chunk.text);
  return chunk.type === 'tool-call-delta' && Boolean(chunk.argumentsDelta || chunk.name);
}

// Observe Marina's own DSH turn. A local status projection must never send a
// message back to Marina, including when the turn is a delegated task report.
export function observeMarinaHealth(ctx, isCurrent, diagnostics) {
  let turn;

  function stop() {
    if (!turn) return;
    clearInterval(turn.timer);
    turn = undefined;
  }

  function publish(reason) {
    const current = turn;
    const code = reason ?? null;
    // DSH forbids reentrant appends during session/event publication.
    queueMicrotask(() => {
      if (turn !== current || current.health.alert?.code !== reason || !isCurrent(current.session.id)) return;
      const fields = { category: 'feature', sessionId: current.session.id, turnCount: current.number };
      try {
        appendPluginRecord(current.session, healthEvent, { code });
        void diagnostics.write(code ? 'warn' : 'info', 'app.marina.health', { ...fields, outcome: code ?? 'resumed' });
      } catch {
        void diagnostics.write('warn', 'app.marina.health', { ...fields, outcome: 'projection-unavailable' });
      }
    });
  }

  function review() {
    if (!isCurrent(turn.session.id)) return stop();
    const phase = turn.approvals.size ? 'approval' : turn.questions.size ? 'question' : turn.tools.size ? 'tool' : 'model';
    turn.health.review({ activity: turn.tools.values() }, phase, {
      stage: turn.compaction ? 'compacting' : 'model', retryAt: turn.retry?.at,
    });
  }

  function onEvent(session, { type, data }) {
    if (!data) return;
    if (type === 'turn/start' && isCurrent(session.id)) {
      if (turn?.session === session && turn.number >= data.turn) return;
      stop();
      turn = { session, number: data.turn, health: createRunHealth(publish),
        tools: new Map(), approvals: new Set(), questions: new Set(), timer: setInterval(review, reviewInterval).unref() };
      return;
    }
    if (!turn || turn.session !== session || (data.turn !== undefined && data.turn !== turn.number)) return;
    if (type === 'turn/end') return stop();
    if (type === 'step/start') {
      if (turn.step >= data.step) return;
      turn.step = data.step;
      turn.attempt = turn.retry = undefined;
    } else if (data.step !== undefined && turn.step !== data.step) return;

    switch (type) {
      case 'approval/asked': turn.approvals.add(data.id); break;
      case 'approval/decided': if (!turn.approvals.delete(data.id)) return; break;
      case 'tool/call':
        turn.tools.set(data.callId, { id: data.callId, state: 'running', updatedAt: new Date().toISOString() });
        if (questionTools.has(data.name)) turn.questions.add(data.callId);
        break;
      case 'tool/result': {
        const id = data.message.toolCallId;
        if (!turn.tools.delete(id)) return;
        turn.questions.delete(id);
        turn.health.finishTool(id);
        break;
      }
      case 'tool/ptc-dispatch-start':
      case 'tool/ptc-dispatch':
        if (!turn.tools.has(data.rootCallId)) return;
        if (questionTools.has(data.name)) {
          if (type === 'tool/ptc-dispatch-start') turn.questions.add(data.subCallId);
          else turn.questions.delete(data.subCallId);
        }
        turn.health.activity(data.rootCallId);
        break;
      case 'llm/retry':
        turn.retry = { id: data.retryId, at: new Date(Date.now() + data.delayMs).toISOString() };
        turn.attempt = undefined;
        break;
      case 'llm/retry-started':
        if (turn.retry?.id !== data.retryId) return;
        turn.retry = undefined;
        break;
      case 'compaction/start': turn.compaction = data.compactionId; break;
      case 'compaction/end':
        if (turn.compaction !== data.compactionId) return;
        turn.compaction = undefined;
        break;
      case 'assistant/attempt':
      case 'assistant/message':
      case 'step/end': turn.attempt = undefined; break;
      case 'step/start': break;
      default: return;
    }
    turn.health.activity();
    if (turn.approvals.size || turn.questions.size) review();
  }

  const unsubscribe = [
    ctx.on('session/event', onEvent),
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (!turn || turn.session !== agent.session) return;
      if (frame.type === 'start') {
        if (frame.turn !== turn.number || frame.step !== turn.step) return;
        turn.attempt = frame.attemptId;
      } else if (turn.attempt !== frame.attemptId) return;
      else if (frame.type === 'end') turn.attempt = undefined;
      else if (frame.type !== 'chunk' || !hasOutput(frame.chunk)) return;
      turn.health.activity();
    }),
    ctx.on('agent/status', ({ agent, status }) => {
      if (turn?.session === agent.session && status === 'idle') stop();
    }),
    ctx.on('session/disposed', session => { if (turn?.session === session) stop(); }),
  ];
  return () => {
    stop();
    unsubscribe.forEach(dispose => dispose());
  };
}
