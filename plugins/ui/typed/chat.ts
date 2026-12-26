import type { UiText } from './contracts.js';

interface Turn {
  status: string;
  start?: { time: number };
  end?: { time: number; data: {
    reason: { kind: string };
    workPaiReplyTime?: number;
    workPaiTiming?: { startedAt: number; finishedAt: number } | null;
  } };
  data: Map<string, { closing?: { finalNode: { messageId: string; seq: number } } }>;
}
interface ChatNode {
  kind: string;
  location: { turn?: Turn };
  data: { source?: { workPaiTime?: number }; closing?: object; finalNode?: { messageId: string } };
}
interface Row { key: string; props: { nodeStore?: Map<string, ChatNode>; nodeKey: string; groupPart?: string } }
interface ToolResult {
  kind: string; name: string; isError?: boolean; seq: number;
  meta?: { workPaiReplyImages?: { attachmentId: string }[] };
}
interface Timeline {
  timeline: { turns: Map<number, Turn> };
  locations: { getTurn(turn: number): Iterable<string> };
  nodes: Map<string, { kind: string; data: { root?: ToolResult } }>;
}
interface Step { status: string; finalNode?: { seq: number }; blocks: { kind: string }[]; turn: number }

// DSH stamps events when the transient Worker view is rebuilt. Keep the
// original clocks local to the rendered nodes so live timers still use DSH time.
export function withWorkerMessageTime(node: ChatNode) {
  const { data } = node;
  if (node.kind === 'turn-process') {
    const turn = node.location.turn;
    const timing = turn?.end?.data.workPaiTiming;
    if (timing === undefined || turn?.status !== 'closed' || turn.end?.data.reason.kind !== 'completed') return node;
    // A null timing marks a Worker turn without a reliable interval. DSH omits
    // the duration when the start is absent, while keeping the completion label.
    const start = timing ? { ...turn.start, time: timing.startedAt } : undefined;
    const end = timing ? { ...turn.end, time: timing.finishedAt } : turn.end;
    return { ...node, location: { ...node.location, turn: { ...turn, start, end } } };
  }
  if (node.kind === 'turn-tail') {
    const time = node.location.turn?.end?.data.workPaiReplyTime;
    if (!data.closing || !Number.isFinite(time)) return node;
    return { ...node, data: { ...data, closing: { ...data.closing, time } } };
  }
  const time = data.source?.workPaiTime;
  return Number.isFinite(time) ? { ...node, data: { ...data, time } } : node;
}

export function marinaReplyImages(snapshot: Timeline, data: Step) {
  if (data.status !== 'settled' || !data.finalNode || data.blocks.some(block => block.kind === 'tool-call')) return;
  const turn = snapshot.timeline.turns.get(data.turn);
  if (turn?.status !== 'closed' || turn.end?.data.reason.kind !== 'completed'
      || turn.data.get('turn-tail')?.closing?.finalNode.seq !== data.finalNode.seq) return;

  // Rows are ordered by call time. Use result order for replacement, including
  // retired Marina segments whose display sequences are all negative.
  let selected: ToolResult | undefined;
  for (const key of snapshot.locations.getTurn(data.turn)) {
    const node = snapshot.nodes.get(key);
    if (node?.kind !== 'tool-call') continue;
    const result = node.data.root;
    if (result?.kind === 'tool-result' && result.name === 'browser_present_screenshots' && !result.isError
        && result.seq < data.finalNode.seq && (!selected || selected.seq < result.seq)
        && Array.isArray(result.meta?.workPaiReplyImages)) selected = result;
  }
  return selected?.meta?.workPaiReplyImages;
}

export function hasCurrentTurn(rows: Row[], startTime?: number) {
  if (startTime === undefined) return false;
  // Resuming opens a process row without a new user message.
  return rows.some(({ props: { nodeStore, nodeKey } }) => {
    const node = nodeStore?.get(nodeKey);
    const turn = node?.location.turn;
    return (node?.kind === 'turn-process' || node?.kind === 'user' || node?.kind === 'steering')
      && turn?.status === 'open' && turn.start?.time === startTime;
  });
}

export function completedProjectReply(rows: Row[]) {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row.key === 'running') return;
    const { nodeStore, nodeKey, groupPart } = row.props;
    const node = nodeStore?.get(nodeKey);
    const turn = node?.location.turn;
    if (!turn) continue;
    if (turn.status !== 'closed' || turn.end?.data.reason.kind !== 'completed' || node.kind === 'turn-process') return;
    if (node.kind !== 'assistant-step' || groupPart === 'reasoning') continue;
    // The closing message stays unambiguous after steering or resuming without a user bubble.
    const messageId = turn.data.get('turn-tail')?.closing?.finalNode.messageId;
    if (messageId && node.data.finalNode?.messageId === messageId) return { nodeKey, messageId };
  }
}

export function observeProjectReply(conversationId: string, { nodeKey, messageId }: { nodeKey: string; messageId: string },
  acknowledged: Map<string, string>, opening?: boolean) {
  if (acknowledged.get(conversationId) === messageId) return;
  const answer = document.querySelector(`[data-project-session="${CSS.escape(conversationId)}"] `
    + `[data-workpai-worker-turn][data-chat-turn] [data-chat-node-key="${CSS.escape(nodeKey)}"]:not([data-chat-group-part="reasoning"])`);
  const scroll = answer?.closest('[data-conversation-scroll]');
  if (!answer || !scroll) return;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  const focused = () => !document.hidden && document.hasFocus();
  const check = async () => {
    timer = undefined;
    if (!focused() || !answer.isConnected) return;
    const box = answer.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    const top = Math.max(0, box.top, viewport.top);
    const bottom = Math.min(innerHeight, box.bottom, viewport.bottom);
    // A few lines suffice for a long answer. Exclude clipped edges and content behind a dialog.
    if (!box.height || bottom - top < Math.min(48, box.height / 2)
        || !answer.contains(document.elementFromPoint((box.left + box.right) / 2, (top + bottom) / 2))) return;
    pending = true;
    try {
      const response = await fetch('/api/workpai-wechat/unattended-read', {
        method: 'POST', headers: { 'x-workpai-wechat': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId, messageId }),
      });
      if (!response.ok) return;
      controller.abort();
      acknowledged.set(conversationId, messageId);
      if (acknowledged.size > 128) acknowledged.delete(acknowledged.keys().next().value!);
    } catch { /* Retry on the next user gesture after the host reconnects. */ }
    finally { pending = false; }
  };
  function schedule(event?: Event & { movementX?: number; movementY?: number }) {
    if (event && (!event.isTrusted || (event.type === 'pointermove' && !event.movementX && !event.movementY))) return;
    if (!pending && timer === undefined && focused()) timer = setTimeout(check, 100);
  }
  for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown']) {
    document.addEventListener(type, schedule, { capture: true, passive: true, signal: controller.signal });
  }
  // Opening from the sidebar can finish mounting after the click that opened the chat.
  if (opening && navigator.userActivation?.isActive) schedule();
  return () => { clearTimeout(timer); controller.abort(); };
}

type Target = string | { parentSessionId: string; childSessionId: string; mode: 'continuable' };
interface SessionRegistry<T> {
  list: { getSnapshot(): { byId: Record<string, unknown> }; subscribe(listener: () => void): () => void };
  refresh(): Promise<void>;
  retain(target: Target, options: { source: 'sidebarChat'; facets: { conversation: true }; signal: AbortSignal }): T;
}

export function withSessionRegistry(uiText: UiText) {
  return async function retainRegisteredSession<T>(sessions: SessionRegistry<T>, target: Target, signal: AbortSignal) {
    // DSH assembles visible chat rows only while a reference retains this facet.
    const retain = () => sessions.retain(target, { source: 'sidebarChat', facets: { conversation: true }, signal });
    try {
      return retain();
    } catch (error) {
      if (typeof target !== 'string' || !(error instanceof Error) || error.message !== `sessions.retain: unknown session ${target}`) throw error;
    }
    // The HTTP response can arrive before the session announcement on the event stream.
    const registered = () => sessions.list.getSnapshot().byId[target];
    if (!registered()) await new Promise<void>((resolve, reject) => {
      let finished = false;
      const changed = () => { if (registered()) finish(); };
      const abort = () => finish(signal.reason);
      const unsubscribe = sessions.list.subscribe(changed);
      const timeout = setTimeout(() => finish(new Error(uiText('会话未登记。', 'Chat not registered.'))), 5000);
      function finish(error?: unknown) {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        unsubscribe();
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve();
      }
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else void sessions.refresh().then(changed, finish);
    });
    signal.throwIfAborted();
    return retain();
  };
}
