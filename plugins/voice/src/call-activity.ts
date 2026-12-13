import { TripleBacktickFilter } from './call-text.js';
import type { AgentsPort, LlmChunk, SessionEvent } from './host-types.js';
import type { CallActivity, CallActivityPhase } from './voice-types.js';

export const CALL_REASONING_LIMIT = 24_000;
export const CALL_TOOL_LIMIT = 64;
const REASONING_TRUNCATED = '\n\n（思考内容过长，后续内容已省略）';

type RunningPhase = 'thinking' | 'responding' | 'tool' | 'approval';
export type CallActivitySnapshot =
  | { state: 'unknown' }
  | { state: 'idle' }
  | { state: 'running'; turn?: number; phase?: RunningPhase; runningTools?: readonly string[]; completedTools?: readonly string[] };

interface Pending { sessionId: string; voiceId: string; requestId: string; startedAt: number }
interface ActivityState {
  sessionId: string;
  voiceId: string;
  activity: CallActivity;
  approvals: Set<string>;
  stream: number;
  timer?: ReturnType<typeof setTimeout>;
  reasoningTruncated: boolean;
  toolsTruncated: boolean;
  hiddenToolsRunning: number;
}

/** One bounded, display-only snapshot per connected call; never writes to TTS. */
export class CallActivityTracker {
  private bindings = new Map<string, string>();
  private states = new Map<string, ActivityState>();
  private pending = new Map<string, Pending>();

  constructor(private publish: (voiceId: string, activity: CallActivity, sessionId: string) => void, private intervalMs = 80) {}

  bind(sessionId: string, voiceId: string) {
    if (this.bindings.get(sessionId) === voiceId) return;
    this.remove(sessionId);
    this.bindings.set(sessionId, voiceId);
  }

  unbind(sessionId: string, voiceId: string) {
    if (this.bindings.get(sessionId) !== voiceId) return;
    this.remove(sessionId);
    this.bindings.delete(sessionId);
  }

  /** Read live host activity, with phase details when the call tracks that turn. */
  snapshot(sessionId: string, voiceId: string, agents?: AgentsPort | null): CallActivitySnapshot {
    if (this.bindings.get(sessionId) !== voiceId || !agents?.get) return { state: 'unknown' };
    const agent = agents.get(sessionId);
    if (!agent) return { state: 'idle' };
    if (agent.id !== sessionId || (agent.session && agent.session.id !== sessionId)) return { state: 'unknown' };
    if (agent.status === 'idle') return { state: 'idle' };
    if (agent.status !== 'running') return { state: 'unknown' };

    const boundary = agent.session && agents.turnBoundaryOf?.(agent.session);
    if (boundary?.openTurnStartSeq === null) return { state: 'running' };
    const activity = this.states.get(sessionId)?.activity;
    const turn = boundary?.lastTurn ?? activity?.turn;
    if (turn === undefined) return { state: 'running' };
    const snapshot: CallActivitySnapshot = { state: 'running', turn };
    if (activity?.turn !== turn) return snapshot;

    const { phase } = activity;
    if (phase === 'thinking' || phase === 'responding' || phase === 'tool' || phase === 'approval') {
      const completedTools = activity.tools.filter(tool => tool.status === 'completed').map(tool => tool.name);
      return {
        ...snapshot, phase,
        runningTools: activity.tools.filter(tool => tool.status === 'running').map(tool => tool.name),
        ...(completedTools.length ? { completedTools } : {}),
      };
    }
    return boundary ? snapshot : { state: 'running' };
  }

  queue(sessionId: string, voiceId: string, requestId: string) {
    if (this.bindings.get(sessionId) !== voiceId) return;
    if (this.pending.size >= 256) return;
    const pending = { sessionId, voiceId, requestId, startedAt: Date.now() };
    this.pending.set(requestId, pending);
    const current = this.states.get(sessionId);
    if (!current || !this.busy(current.activity.phase)) this.showQueued(pending);
  }

  reject(requestId: string, detail = '消息提交失败', phase: 'failed' | 'interrupted' = 'failed') {
    const pending = this.pending.get(requestId);
    if (!pending) return; // A claimed turn ends only through its own turn/end.
    this.pending.delete(requestId);
    const state = this.states.get(pending.sessionId);
    if (state?.activity.id !== requestId || state.activity.turn !== undefined) return;
    state.activity.phase = phase;
    state.activity.detail = detail;
    this.emit(state);
    this.promote(pending.sessionId);
  }

  claim(sessionId: string, voiceId: string, requestId: string, turn: number) {
    const pending = this.pending.get(requestId);
    if (!pending || pending.sessionId !== sessionId || pending.voiceId !== voiceId || this.bindings.get(sessionId) !== voiceId) return;
    this.pending.delete(requestId);
    this.cancelTimer(this.states.get(sessionId));
    const state = this.create(sessionId, voiceId, { id: requestId, turn, phase: 'thinking', startedAt: pending.startedAt, reasoning: '', tools: [] });
    this.states.set(sessionId, state);
    this.emit(state);
  }

  /** Capture an identity so delayed chunks cannot contaminate a replacement turn or connection. */
  stream(sessionId: string, voiceId: string) {
    const state = this.states.get(sessionId);
    if (!state || state.voiceId !== voiceId || state.activity.turn === undefined || !this.current(state)) return undefined;
    const generation = ++state.stream;
    const filter = new TripleBacktickFilter();
    const deltaBlocks = new Set<number>();
    let firstReasoning = true;
    const valid = () => this.current(state) && state.stream === generation;
    const append = (text: string) => {
      if (!text || state.reasoningTruncated) return;
      if (firstReasoning && state.activity.reasoning) text = '\n\n' + text;
      firstReasoning = false;
      const remaining = CALL_REASONING_LIMIT - REASONING_TRUNCATED.length - state.activity.reasoning.length;
      if (text.length > remaining) {
        state.activity.reasoning += text.slice(0, Math.max(0, remaining)) + REASONING_TRUNCATED;
        state.reasoningTruncated = true;
      } else state.activity.reasoning += text;
      this.emit(state, true);
    };
    return {
      push: (chunk: LlmChunk) => {
        if (!valid()) return;
        if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          if (chunk.index !== undefined && deltaBlocks.size < 256) deltaBlocks.add(chunk.index);
          this.phase(state, 'thinking');
          append(filter.push(chunk.text));
        } else if (chunk.type === 'text-delta' && chunk.text?.trim()) this.phase(state, 'responding');
        else if (chunk.type === 'tool-call-delta' && chunk.name) this.phase(state, 'tool', `准备调用 ${this.toolName(chunk.name)}`);
        else if (chunk.type === 'block-start' && chunk.blockType === 'reasoning') this.phase(state, 'thinking');
        else if (chunk.type === 'block-end' && chunk.block?.type === 'reasoning' && chunk.block.text && (chunk.index === undefined || !deltaBlocks.has(chunk.index))) {
          this.phase(state, 'thinking');
          append(filter.push(chunk.block.text));
        }
      },
      finish: () => { if (valid()) { append(filter.finish()); this.emit(state); } },
    };
  }

  event(sessionId: string, event: SessionEvent) {
    if (event.type === 'user/message') return;
    const state = this.states.get(sessionId);
    if (!state || state.activity.turn === undefined || !this.current(state)) return;
    if (event.type === 'approval/asked') {
      if (event.data.id) state.approvals.add(event.data.id);
      this.phase(state, 'approval', '等待你在 DSH 中审批');
      return;
    }
    if (event.type === 'approval/decided') {
      if (!event.data.id || !state.approvals.delete(event.data.id)) return;
      if (!state.approvals.size) this.phase(state, this.running(state) ? 'tool' : 'thinking');
      return;
    }
    if ((event.data?.turn ?? ('turn' in event ? event.turn : undefined)) !== state.activity.turn) return;
    if (event.type === 'turn/end') {
      const reason = event.data?.reason?.kind;
      state.activity.phase = reason === 'error' || reason === 'blocked' ? 'failed'
        : reason === 'aborted' || reason === 'interrupted' || reason === 'forked' ? 'interrupted' : 'completed';
      state.activity.detail = reason === 'error' ? '本轮处理失败，请在 DSH 查看详情'
        : reason === 'blocked' ? '本轮处理已阻塞'
        : reason === 'max-tokens' ? '本轮已达到输出长度上限' : undefined;
      for (const tool of state.activity.tools) if (tool.status === 'running') tool.status = 'interrupted';
      state.approvals.clear();
      state.stream++;
      this.emit(state);
      this.promote(sessionId);
    } else if (event.type === 'tool/call') {
      if (!state.activity.tools.some(tool => tool.id === event.data.callId)) {
        if (state.activity.tools.length < CALL_TOOL_LIMIT) state.activity.tools.push({ id: event.data.callId, name: this.toolName(event.data.name), status: 'running' });
        else { state.toolsTruncated = true; state.hiddenToolsRunning++; }
      }
      this.phase(state, 'tool');
      this.emit(state);
    } else if (event.type === 'tool/result') {
      const tool = state.activity.tools.find(tool => tool.id === event.data.message.toolCallId);
      if (!tool && !state.hiddenToolsRunning) return;
      if (tool) tool.status = event.data.error?.code === 'ABORTED' || event.data.error?.code === 'ABORTED_BEFORE_DISPATCH' ? 'interrupted'
        : event.data.message.isError || event.data.error ? 'failed' : 'completed';
      else if (state.hiddenToolsRunning > 0) state.hiddenToolsRunning--;
      this.phase(state, this.running(state) ? 'tool' : 'thinking');
      this.emit(state);
    } else if (event.type === 'step/start' || event.type === 'llm/retry-started') this.phase(state, 'thinking');
    else if (event.type === 'llm/retry') this.phase(state, 'thinking', '连接暂时波动，正在等待重试');
  }

  disposed(sessionId: string) {
    const state = this.states.get(sessionId);
    if (state && this.busy(state.activity.phase)) {
      state.activity.phase = 'interrupted';
      state.activity.detail = '会话已停止';
      for (const tool of state.activity.tools) if (tool.status === 'running') tool.status = 'interrupted';
      state.stream++;
      this.emit(state);
    }
    this.remove(sessionId);
  }

  clear() {
    for (const state of this.states.values()) this.cancelTimer(state);
    this.states.clear(); this.pending.clear(); this.bindings.clear();
  }

  private phase(state: ActivityState, phase: CallActivityPhase, detail?: string) {
    if (state.approvals.size && phase !== 'approval') return;
    if (state.activity.phase === phase && state.activity.detail === detail) return;
    state.activity.phase = phase;
    state.activity.detail = detail;
    this.emit(state);
  }

  private emit(state: ActivityState, deferred = false) {
    if (this.states.get(state.sessionId) !== state || this.bindings.get(state.sessionId) !== state.voiceId) return;
    if (deferred) {
      if (!state.timer) {
        state.timer = setTimeout(() => { state.timer = undefined; this.emit(state); }, this.intervalMs);
        state.timer.unref();
      }
      return;
    }
    this.cancelTimer(state);
    const activity = { ...state.activity, tools: state.activity.tools.map(tool => ({ ...tool })) };
    if (state.toolsTruncated) activity.detail = [activity.detail, '工具记录较多，仅展示前 64 项'].filter(Boolean).join('；');
    try { this.publish(state.voiceId, activity, state.sessionId); } catch { /* A closed call must not affect the host turn. */ }
  }

  private current(state: ActivityState) {
    return this.states.get(state.sessionId) === state && this.bindings.get(state.sessionId) === state.voiceId && this.busy(state.activity.phase);
  }
  private busy(phase: CallActivityPhase) { return phase !== 'completed' && phase !== 'failed' && phase !== 'interrupted'; }
  private running(state: ActivityState) { return state.hiddenToolsRunning > 0 || state.activity.tools.some(tool => tool.status === 'running'); }
  private toolName(name: string) { return String(name).slice(0, 120); }
  private cancelTimer(state?: ActivityState) { if (state?.timer) { clearTimeout(state.timer); state.timer = undefined; } }
  private create(sessionId: string, voiceId: string, activity: CallActivity): ActivityState {
    return { sessionId, voiceId, activity, approvals: new Set(), stream: 0, reasoningTruncated: false, toolsTruncated: false, hiddenToolsRunning: 0 };
  }
  private showQueued(pending: Pending) {
    this.cancelTimer(this.states.get(pending.sessionId));
    const state = this.create(pending.sessionId, pending.voiceId, { id: pending.requestId, phase: 'queued', startedAt: pending.startedAt, reasoning: '', tools: [] });
    this.states.set(pending.sessionId, state);
    this.emit(state);
  }
  private promote(sessionId: string) {
    const next = [...this.pending.values()].find(pending => pending.sessionId === sessionId && this.bindings.get(sessionId) === pending.voiceId);
    if (next) this.showQueued(next);
  }
  private remove(sessionId: string) {
    this.cancelTimer(this.states.get(sessionId));
    this.states.delete(sessionId);
    for (const [id, pending] of this.pending) if (pending.sessionId === sessionId) this.pending.delete(id);
  }
}
