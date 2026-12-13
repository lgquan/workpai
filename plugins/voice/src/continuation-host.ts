import type { AgentsPort } from './host-types.js';

interface ContinuationRequest {
  readonly sessionId: string;
  readonly voiceId: string;
  readonly requestId: string;
  readonly expectedTurn?: number;
}

interface ActiveVoiceTurn {
  readonly turn: number;
  readonly requestId: string;
  readonly voiceId?: string;
}

/** Retire the exact host request before submitting merged input. */
export function cancelContinuationRequest(
  agents: AgentsPort | null | undefined,
  target: ContinuationRequest,
  readActiveVoiceTurn: (sessionId: string) => ActiveVoiceTurn | undefined,
): 'removed' | 'cancelled' | 'unavailable' {
  if (!agents?.get) return 'unavailable';
  const { sessionId, voiceId, requestId, expectedTurn } = target;
  const agent = agents.get(sessionId);
  if (!agent || agent.id !== sessionId || (agent.session && agent.session.id !== sessionId)) return 'unavailable';

  // Host queue entries use a separate message ID from the prompt receipt.
  const inbox = agent.inbox;
  const queued = inbox?.nextTurn.find(message => message.source?.rpcId === requestId);
  if (queued) {
    return queued.id && inbox?.remove?.(queued.id) ? 'removed' : 'unavailable';
  }

  if (expectedTurn === undefined || agent.status !== 'running' || !agent.session || !agent.cancel) return 'unavailable';
  const boundary = agents.turnBoundaryOf?.(agent.session);
  if (!boundary || boundary.openTurnStartSeq === null || boundary.lastTurn !== expectedTurn) return 'unavailable';
  const active = readActiveVoiceTurn(sessionId);
  if (active?.turn !== expectedTurn || active.voiceId !== voiceId || active.requestId !== requestId) return 'unavailable';

  // These checks and cancellation are synchronous and target the same live Agent.
  if (agents.get(sessionId) !== agent) return 'unavailable';
  agent.cancel({ kind: 'user' }, { keepInbox: true });
  return 'cancelled';
}
