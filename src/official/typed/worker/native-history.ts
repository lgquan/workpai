import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import { CommandId } from '@deepseek-ai/dsh-commands';
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types';
import {
  AssistantStreamAccumulator, createToolResultMessage, LlmAttemptId, MessageId, ToolCallId,
  type ContentBlock, type FinishReason, type StreamChunk, type TokenUsage, type ToolCallBlock, type UserMessage,
} from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionEventMap, SessionSeq } from '@deepseek-ai/dsh-session';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import type {} from '@deepseek-ai/dsh-tool-present/types';
import type {} from '@deepseek-ai/dsh-tool-registry-ptc';
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo';
import type { WorkspaceChangesSummary, WorkspaceFileDiff } from '@deepseek-ai/dsh-workspace-changes';
import { anySearchTool } from './anysearch.js';
import { aihotTool } from './aihot.js';
import type { GatewayRequestSample } from './gateway-activity.js';
import type { WorkerModelSelection } from './models.js';
import { addUsage, billedFields, tokenSample, unrecordedUsage } from './native-history-usage.js';
import { workerSubagentEvent, workerSubagentTool, type NativeSubagentProgress } from './native-progress.js';
import { recordTrajectoryTiming } from './native-trajectory.js';
import type { WorkerUsage } from './usage.js';
import type { WorkerHistoryRow, WorkerTurnMetric } from './worker-history.js';
import type { WorkerTaskStatus } from './worker-session.js';

type Row<K extends WorkerHistoryRow['type']> = Extract<WorkerHistoryRow, { type: K }>;
type Input = Row<'user' | 'resume'>;
type Assistant = Row<'assistant'> & { model?: WorkerModelSelection };
type Tool = Row<'tool'> & { resultImage?: ImageAttachmentRef };
type Progress = Row<'subagent' | 'checklist'>;
type NativeRow = Input | Assistant | Tool | Progress | Row<'command' | 'compaction'>;
type Location = SessionEventMap['step/start'];
type PresentedFiles = SessionEventMap['deliverables/presented']['files'];
type FileChanges = {
  summary: Pick<WorkspaceChangesSummary, 'cwd' | 'files' | 'total' | 'added' | 'deleted'>;
  diffs?: (WorkspaceFileDiff | null)[];
};
type RequestSample = Partial<Pick<GatewayRequestSample, 'startedAt' | 'finishedAt' | 'firstOutputAt' | 'assistantId' | 'usage'>>;
interface TurnMetric extends WorkerTurnMetric {
  requests?: readonly RequestSample[];
  usage?: WorkerUsage;
  fileChanges?: FileChanges;
  presentedFiles?: PresentedFiles;
}
type Outcome = NonNullable<Input['turnOutcome']>;
type NativeStatus = WorkerTaskStatus | 'starting';
export interface NativeHistorySnapshot {
  entries: readonly NativeRow[];
  session?: { status: NativeStatus } | null;
  task?: Omit<Outcome, 'status'> & { status: NativeStatus; createdAt?: string; attemptCreatedAt?: string; model?: WorkerModelSelection };
  model?: WorkerModelSelection;
  usage?: WorkerUsage;
  turnMetrics?: readonly TurnMetric[];
  activeRequests?: readonly RequestSample[];
  checklist?: Row<'checklist'>['items'];
}
export interface NativeHistoryOptions {
  session: Session;
  publishAssistantStream?(frame: AssistantStreamFrame): void;
  model?: WorkerModelSelection | (() => WorkerModelSelection | undefined);
  initialTurn?: number;
  initialUsage?: WorkerUsage;
  initialUsageStep?: number;
  projectQueue?: boolean;
}
interface SpeechParser {
  push(text: string): { text: string };
  finish(): { text: string };
}
interface HistoryServices {
  SpeechTagParser: new () => SpeechParser;
  parseSpeechTags(text: string): { text: string };
  displayToolName(name: string): string;
  appendFileChanges(session: Session, turn: number, changes?: FileChanges): void;
}

type Reply = { step: number; seq: SessionSeq; messageId: string };
type Anchor = { turn: number; seq: SessionSeq; messageId: string; reply?: Reply };
interface Turn {
  at: string;
  turn: number;
  step: number;
  inputIds: Set<string>;
  taskAnchors: Anchor[];
  checklists: Map<string, Row<'checklist'>>;
  compaction?: SessionEvent<'compaction/start'>;
  location?: Location;
  stepHasTool?: boolean;
  finalizing?: boolean;
  usage?: TokenUsage;
  lastReply?: Reply;
  finalReply?: Reply;
  replyTime?: number;
  turnOutcome?: Outcome;
}
interface Attempt {
  id: string;
  attemptId: LlmAttemptId;
  live: boolean;
  location: Location;
  index: number;
  blocks: Map<'reasoning' | 'text', { index: number; text: string; parser?: SpeechParser }>;
  calls: Map<string, ToolCallBlock>;
  row: Assistant;
  model: WorkerModelSelection;
  stream: AssistantStreamAccumulator;
}
type WithoutRevision<T> = T extends AssistantStreamFrame ? Omit<T, 'revision'> : never;
type ToolLocation = { location: Location; child?: SessionEventMap['tool/ptc-dispatch-start'] };
type PendingTool = ToolLocation & { row: Tool; questions?: readonly unknown[] };
type PendingAgent = ToolLocation & { progress: NativeSubagentProgress; serialized: string };
type Parent = { id: string; location: Location };
type Timed = Pick<NativeRow, 'at'>;
type AgentMap = Map<string | undefined, Row<'subagent'>>;

const activeStatuses = new Set<NativeStatus>(['queued', 'starting', 'running']);
const appendSurface = { surfaceOp: 'append' } as const;
const assistantFields = [['reasoning', 'reasoningPartial'], ['text', 'partial']] as const;
const toolNames: Record<string, string> = {
  Read: 'read', Write: 'write', Edit: 'edit', MultiEdit: 'edit', Glob: 'glob', Grep: 'grep', [anySearchTool]: 'AnySearch', [aihotTool]: 'AIHOT',
};
const fileTools = new Set(['read', 'write', 'edit']);
const checklistTools = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate']);

function scopedId(sessionId?: string, id?: string) {
  return id && JSON.stringify([sessionId, id]);
}

function nativeTodos(items: Row<'checklist'>['items']): TodoItem[] {
  const counts = new Map<string, number>();
  for (const { content } of items) counts.set(content, (counts.get(content) ?? 0) + 1);
  // DSH's todo panel and history use the title to identify an item.
  return items.map(({ id, content, status }) => ({
    content: (counts.get(content) ?? 0) > 1 ? `${content}（${id}）` : content,
    status,
  }));
}

function turnEnd(task?: NativeHistorySnapshot['task']): SessionEventMap['turn/end']['reason'] {
  switch (task?.status) {
    case 'cancelled': return { kind: 'aborted', reason: { kind: 'user' } };
    case 'interrupted': return { kind: 'interrupted' };
    case 'failed': return {
      kind: 'error', error: { code: task.errorCode ?? 'UNKNOWN', message: task.error || '任务执行失败。' },
    };
    default: return { kind: 'completed' };
  }
}

function sameAssistant(id: string, candidate?: string) {
  return candidate && (id === candidate || id.startsWith(`assistant:${candidate}:`));
}

function assistantKeys(id: string) {
  const end = id.lastIndexOf(':');
  return id.startsWith('assistant:') && end >= 'assistant:'.length ? [id, id.slice('assistant:'.length, end)] : [id];
}

function textBlock(text: string): Extract<ContentBlock, { type: 'text' }> {
  return { type: 'text', text };
}

function isPartial(row?: Assistant) {
  return !row?.streamInterrupted && (row?.partial === true || row?.reasoningPartial === true);
}

function userMessage(row: Row<'user'>): UserMessage {
  const rpcId = row.id.startsWith('user:') ? row.id.slice(5) : undefined;
  const submittedAt = Date.parse(row.submittedAt ?? row.at);
  const content: ContentBlock[] = [textBlock(row.text)];
  for (const attachment of row.imageAttachments ?? []) content.push({ type: 'image', attachment });
  for (const attachment of row.fileAttachments ?? []) content.push({ type: 'file', attachment });
  return {
    id: MessageId(row.id), role: 'user', content,
    source: { kind: 'user', ...(rpcId && { rpcId }), ...(Number.isFinite(submittedAt) && { workPaiTime: submittedAt }) },
  };
}

function rowTime(row: Timed) {
  const time = Date.parse(row.at);
  return Number.isSafeInteger(time) ? time : Date.now();
}

function fileKey(path: unknown, cwd?: string) {
  if (typeof path !== 'string' || !path) return undefined;
  const candidate = cwd ? relative(cwd, resolve(cwd, path)) : path;
  const normalized = candidate === '..' || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)
    ? path.replaceAll('\\', '/').replace(/^\.\//u, '')
    : candidate.split(sep).join('/').replace(/^\.\//u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function omitPresentedFileChanges(
  changes?: FileChanges, presentedFiles?: readonly PresentedFiles[number][], cwd?: string,
): FileChanges | undefined {
  const changedFiles = changes?.summary?.files;
  if (!changes || !Array.isArray(changedFiles) || !Array.isArray(presentedFiles) || !presentedFiles.length) return changes;
  const delivered = new Set(presentedFiles.map(file => fileKey(file.path, cwd)).filter(Boolean));
  if (!delivered.size) return changes;
  const kept = changedFiles.map((file, index) => ({ file, index }))
    .filter(({ file }) => !delivered.has(fileKey(file.path, cwd)));
  if (kept.length === changedFiles.length) return changes;
  if (kept.length === 0) return undefined;
  const files = kept.map(({ file }) => file);
  const { diffs } = changes;
  return {
    ...changes,
    summary: {
      ...changes.summary,
      files,
      total: files.length,
      added: files.reduce((sum, file) => sum + (Number.isSafeInteger(file.added) ? file.added : 0), 0),
      deleted: files.reduce((sum, file) => sum + (Number.isSafeInteger(file.deleted) ? file.deleted : 0), 0),
    },
    ...(Array.isArray(diffs) && { diffs: kept.map(({ index }) => diffs[index]) }),
  };
}

/** Materialize the Worker-owned transcript in an attached DSH Session for the official Chat view. */
export function createNativeWorkerHistory({ session, publishAssistantStream, model, initialTurn = 0, initialUsage, initialUsageStep = 0,
  projectQueue = false }: NativeHistoryOptions, { displayToolName, appendFileChanges, parseSpeechTags, SpeechTagParser }: HistoryServices) {
  const seen = new Set<string>();
  const runningCommands = new Set<CommandId>();
  const pendingTools = new Map<string, PendingTool>();
  const pendingSubagents = new Map<string, PendingAgent>();
  const taskTurns = new Map<string, Anchor>();
  const inputTurns = new Map<string, Anchor>();
  const replyTurns = new Map<string, Reply & { turn: number }>();
  let turn = initialTurn;
  let current: Turn | undefined;
  let previousTurnEnd: number | undefined;
  let attempt: Attempt | undefined;
  let revision = 0;
  let recordedUsage = tokenSample(initialUsage);
  let supplementalUsageStep = initialUsageStep;
  let metricsByInput = new Map<string, TurnMetric>();
  let metricsByAssistant = new Map<string, TurnMetric>();
  let activeRequestsByAssistant = new Map<string | undefined, RequestSample>();
  let progressRows = new Map<string, { row: Progress; live: boolean }>();
  let progressAgents = new Map<string | undefined, Row<'subagent'>>();
  let delegationCalls = new Map<string | undefined, Tool>();
  let currentTodos = '[]';
  const turnQueue: UserMessage[] = [];
  const stepQueue: UserMessage[] = [];
  let closed = false;

  function emit(frame: WithoutRevision<AssistantStreamFrame>) {
    publishAssistantStream?.({ ...frame, revision: ++revision });
  }

  function openTurn(row: Timed) {
    if (!current) {
      session.append('turn/start', { turn: ++turn });
      currentTodos = '[]';
      current = { at: row.at, turn, step: 0, inputIds: new Set(), taskAnchors: [], checklists: new Map() };
    }
    return current;
  }

  function openStep(row: Timed) {
    const current = openTurn(row);
    if (current.location) return current.location;
    const location = { turn, step: ++current.step };
    session.append('step/start', location);
    current.location = location;
    current.stepHasTool = false;
    return location;
  }

  function push(attempt: Attempt, chunk: StreamChunk, time = Date.now()) {
    const frame = attempt.stream.push({ time, chunk });
    if (attempt.live) emit({
      type: 'chunk', attemptId: attempt.attemptId, index: attempt.index++, ...frame,
    });
  }

  function updateAssistant(row: Assistant, live: boolean, route?: WorkerModelSelection) {
    if (attempt?.id !== row.id) {
      if (attempt) closeStep();
      const location = openStep(row);
      const attemptId = LlmAttemptId(`${session.id}:worker:${location.turn}:${location.step}`);
      const sourceModel = route ?? (typeof model === 'function' ? model() : model);
      attempt = {
        id: row.id, attemptId, live, location, index: 0, blocks: new Map(), calls: new Map(), row,
        model: { provider: sourceModel?.provider ?? 'claude', model: sourceModel?.model ?? 'claude' },
        stream: new AssistantStreamAccumulator(),
      };
      if (live) emit({ type: 'start', attemptId, ...location });
    }
    const previous = attempt.row;
    const next = { ...row };
    for (const [type, partialField] of assistantFields) {
      const text = row[type];
      if (!text || (previous[type] && !previous[partialField] && row[partialField])) {
        next[type] = previous[type];
        next[partialField] = previous[partialField];
        continue;
      }
      let block = attempt.blocks.get(type);
      if (!block) {
        block = { index: attempt.blocks.size, text: '' };
        attempt.blocks.set(type, block);
        push(attempt, { type: 'block-start', index: block.index, blockType: type }, rowTime(row));
      }
      if (!text.startsWith(block.text) || text === block.text) continue;
      let delta = text.slice(block.text.length);
      if (type === 'text') {
        block.parser ??= new SpeechTagParser();
        delta = block.parser.push(delta).text;
        if (!row.partial) delta += block.parser.finish().text;
      }
      if (delta) push(attempt, { type: `${type}-delta`, index: block.index, text: delta }, attempt.live ? Date.now() : rowTime(row));
      block.text = text;
    }
    attempt.row = next;
  }

  function currentMetric() {
    for (const id of current?.inputIds ?? []) {
      const metric = metricsByInput.get(id);
      if (metric) return metric;
    }
    return undefined;
  }

  function requestForAssistant(row: Assistant, metric?: TurnMetric, keys = assistantKeys(row.id)) {
    return metric?.requests?.find(item => sameAssistant(row.id, item.assistantId))
      ?? keys.map(key => activeRequestsByAssistant.get(key)).find(Boolean);
  }

  function usageForAssistant(current: Turn, row: Assistant) {
    if (isPartial(row)) return undefined;
    const keys = assistantKeys(row.id);
    const metric = keys.map(key => metricsByAssistant.get(key)).find(Boolean) ?? currentMetric();
    const sample = metric?.usage?.complete === true ? tokenSample(metric.usage) : undefined;
    if (sample && metric && (sameAssistant(row.id, metric.assistantId)
      || (!metric.assistantId && current.step === 1 && current.finalizing))) {
      return unrecordedUsage(sample, current.usage);
    }
    if (!sample && current.finalizing) return undefined;
    const request = requestForAssistant(row, metric, keys);
    if (request?.usage?.complete !== true) return undefined;
    const requestSample = tokenSample(request.usage);
    if (!sample) return requestSample;
    const rest = unrecordedUsage(sample, current.usage);
    return requestSample && rest && billedFields.every(key => (requestSample[key] ?? 0) <= (rest[key] ?? 0))
      ? requestSample : undefined;
  }

  function settleAssistant(current: Turn) {
    if (!attempt) return;
    const { id, attemptId, live, location, row, stream } = attempt;
    // A corrected or final snapshot can replace a rendered prefix at settlement.
    const content: ContentBlock[] = [];
    for (const [type, { index }] of attempt.blocks) {
      const block = { type, text: type === 'text' ? parseSpeechTags(row.text ?? '').text : row[type] ?? '' };
      push(attempt, { type: 'block-end', index, block });
      content.push(block);
    }
    const images = !isPartial(row) && !attempt.calls.size ? row.imageAttachments ?? [] : [];
    for (const block of [...attempt.calls.values(), ...images.map(attachment => ({ type: 'image' as const, attachment }))]) {
      const index = content.length;
      push(attempt, { type: 'block-start', index, blockType: block.type });
      push(attempt, { type: 'block-end', index, block });
      content.push(block);
    }
    const usage = usageForAssistant(current, row);
    // Both official token meters can read the durable stream's usage sample.
    // Leaving the envelope's optional usage unset keeps projection delays
    // from appearing as model decode time in the stock performance stats.
    if (usage) push(attempt, { type: 'usage', usage });
    const interrupted = isPartial(row) || row.streamInterrupted === true || row.reasoningInterrupted === true;
    const reason: FinishReason = interrupted
      ? { kind: 'aborted', failure: { code: 'ABORTED', message: '回复已中断。' } }
      : { kind: attempt.calls.size ? 'tool-calls' : 'stop' };
    push(attempt, { type: 'finish', reason });
    const event = session.append('assistant/message', {
      ...location, stream: [...stream.snapshot()],
      message: { id: MessageId(id), role: 'assistant', source: { kind: 'model', ...attempt.model }, content },
      ...(interrupted && { interrupted: true }),
    }, appendSurface);
    const metric = assistantKeys(row.id).map(key => metricsByAssistant.get(key)).find(Boolean) ?? currentMetric();
    const request = requestForAssistant(row, metric);
    if (request) recordTrajectoryTiming(session, event, request.startedAt, request.finishedAt, request.firstOutputAt);
    // DSH renders one footer for the last text reply, even after several steering steps.
    if (content.some(block => block.type === 'text' && block.text.trim())) {
      const settledAt = sameAssistant(id, metric?.assistantId) ? metric?.settledAt : undefined;
      current.replyTime = Date.parse(request?.finishedAt ?? settledAt ?? row.at);
    }
    if (!interrupted && row.text) {
      current.lastReply = { step: location.step, seq: event.seq, messageId: id };
      replyTurns.set(row.id, { ...current.lastReply, turn: location.turn });
      if (sameAssistant(id, currentMetric()?.assistantId)) current.finalReply = current.lastReply;
    }
    if (live) emit({
      type: 'end', attemptId, index: attempt.index,
      outcome: { kind: 'committed', eventType: event.type, seq: event.seq },
    });
    if (usage) {
      current.usage = addUsage(current.usage, usage);
      recordedUsage = addUsage(recordedUsage, usage);
    }
    seen.add(id);
    attempt = undefined;
  }

  function closeStep() {
    if (!current?.location) return;
    // Wait for late transcript output while the step is open. DSH treats calls without
    // a result at step/end as interrupted, even when the tool finished with no preview.
    for (const tool of pendingTools.values()) {
      if (tool.location === current.location && !tool.child && tool.row.state !== 'running') settleTool(tool, tool.row);
    }
    settleAssistant(current);
    session.append('step/end', current.location);
    current.location = undefined;
  }

  function closeTurn(task?: NativeHistorySnapshot['task']) {
    if (!current) return;
    interruptCompaction();
    current.finalizing = true;
    showOwnedProgress();
    for (const [id, tool] of pendingSubagents) {
      if (tool.location.turn === current.turn) settleSubagent(id, tool);
    }
    for (const row of current.checklists.values()) recordChecklist(row);
    closeStep();
    const reply = current.finalReply ?? current.lastReply;
    if (reply) {
      for (const anchor of current.taskAnchors) anchor.reply = reply;
    }
    const metric = currentMetric();
    const files = metric?.presentedFiles;
    appendFileChanges(session, current.turn,
      omitPresentedFileChanges(metric?.fileChanges, files, session.header.cwd));
    if (files?.length) session.append('deliverables/presented', {
      turn: current.turn, callId: ToolCallId(`workpai:${current.turn}`), files,
    });
    // Replay appends both events now. Keep the Worker interval separate from
    // the reply footer clock, which can precede settlement.
    const reason = turnEnd(current.turnOutcome ?? task);
    // An independently queued prompt can predate the preceding reply.
    const startedAt = Math.max(Date.parse(current.at), previousTurnEnd ?? -Infinity);
    const settledAt = Date.parse(metric?.settledAt ?? '');
    const finishedAt = settledAt >= startedAt ? settledAt : current.replyTime;
    const workPaiTiming = finishedAt !== undefined && finishedAt >= startedAt ? { startedAt, finishedAt } : null;
    previousTurnEnd = workPaiTiming?.finishedAt;
    session.append('turn/end', {
      turn: current.turn, reason,
      ...(reason.kind === 'completed' && { workPaiTiming }),
      ...(Number.isFinite(current.replyTime) && { workPaiReplyTime: current.replyTime }),
    });
    current = undefined;
  }

  function interruptCompaction() {
    if (!current?.compaction) return;
    session.append('compaction/end', { ...current.compaction.data, error: '上下文压缩已中断。' });
    current.compaction = undefined;
  }

  function updateCompaction(row: Row<'compaction'>) {
    // Automatic compaction belongs to the active turn. It never submits a
    // command, changes the message surface or creates another model attempt.
    if (!current) return;
    if (!current.compaction) {
      // Flush the preceding tool step before inserting a mid-turn marker.
      if (attempt && !isPartial(attempt.row)
        && ![...pendingTools.values()].some(tool => tool.location === current?.location && tool.row.state === 'running')) closeStep();
      // DSH accepts opaque, implementation-minted IDs. This is a projection
      // only, so no dependency on the compaction engine is needed at runtime.
      const compactionId = `workpai-auto-compact:${row.id}` as CompactionId;
      current.compaction = session.append('compaction/start', { compactionId, turn: current.turn });
      if (!row.finishedAt) recordTrajectoryTiming(session, current.compaction, row.at);
    }
    if (!row.finishedAt) return;
    session.append('compaction/end', current.compaction.data);
    recordTrajectoryTiming(session, current.compaction, row.at, row.finishedAt);
    current.compaction = undefined;
    seen.add(row.id);
  }

  function updateCommand(row: Row<'command'>) {
    const commandId = CommandId(row.id);
    if (!runningCommands.has(commandId)) {
      closeTurn();
      session.append('command/run', { commandId, name: row.name, source: { kind: 'user' } });
      runningCommands.add(commandId);
    }
    if (activeStatuses.has(row.status)) return;
    const seconds = Math.max(0, Math.round((Date.parse(row.finishedAt ?? '') - rowTime(row)) / 1000));
    const elapsed = Number.isFinite(seconds) ? ` 用时 ${seconds} 秒。` : '';
    const complete = row.status === 'completed';
    const outcome = complete ? '会话已压缩。' : row.error || (row.status === 'cancelled' ? '已取消压缩。' : '会话压缩已中断。');
    session.append('command/done', { commandId, kind: complete ? 'success' : 'error', text: `${outcome}${elapsed}` });
    runningCommands.delete(commandId);
    seen.add(commandId);
  }

  function admitInput(row: Input, sameTurn = false) {
    if (!sameTurn) closeTurn();
    const current = openTurn(row);
    openStep(row);
    current.inputIds.add(row.id);
    if (row.turnOutcome) current.turnOutcome = row.turnOutcome;
    seen.add(row.id);
    // Resume owns a step and its usage, but has no user message or bubble.
    if (row.type === 'resume') return;
    // Queue edits use the original references. Only the sent message and its copy action use display names.
    const event = session.append('user/message', userMessage(row.displayText ? { ...row, text: row.displayText } : row), appendSurface);
    const anchor = { turn: current.turn, seq: event.seq, messageId: event.data.id };
    inputTurns.set(row.id, anchor);
    if (row.taskId) taskTurns.set(row.taskId, anchor);
    current.taskAnchors.push(anchor);
  }

  function discardUnadmitted(row: Row<'user'>) {
    const target = 'next-turn';
    // A cancelled inbox receipt retires the composer echo without inventing
    // an input accepted by Claude. The batch leaves no editable queue row.
    session.append([
      ['agent/inbox/spliced', { target, start: 0, inserted: [userMessage(row)] }],
      ['agent/inbox/spliced', { target, start: 0, inserted: [], removedCount: 1, outcome: 'canceled' }],
    ]);
    seen.add(row.id);
  }

  function syncQueue(entries: readonly NativeRow[]) {
    const nextTurn: UserMessage[] = [];
    const nextStep: UserMessage[] = [];
    const state = new Map<string, Input['state']>();
    for (const row of entries) {
      if (row.type !== 'user') continue;
      state.set(row.id, row.state);
      if (row.state !== 'queued') continue;
      if (row.steered) nextStep.push(userMessage(row));
      else if (row.queuedBehindWork !== false) nextTurn.push(userMessage(row));
    }
    syncInbox('next-turn', turnQueue, nextTurn, state);
    syncInbox('next-step', stepQueue, nextStep, state);
  }

  function syncInbox(target: 'next-turn' | 'next-step', queue: UserMessage[], pending: UserMessage[], state: Map<string, Input['state']>) {
    const pendingIds = new Set(pending.map(row => row.id));
    for (let index = queue.length - 1; index >= 0; index--) {
      const row = queue[index];
      if (pendingIds.has(row.id)) continue;
      const cancelled = state.get(row.id) === 'not-delivered';
      session.append('agent/inbox/spliced', { target, start: index, removedCount: 1, inserted: [],
        ...(cancelled && { outcome: 'canceled' }) });
      if (cancelled) seen.add(row.id);
      queue.splice(index, 1);
    }
    for (const [index, row] of pending.entries()) {
      if (JSON.stringify(row) === JSON.stringify(queue[index])) continue;
      const replacing = row.id === queue[index]?.id;
      session.append('agent/inbox/spliced', { target, start: index, ...(replacing && { removedCount: 1 }), inserted: [row] });
      queue.splice(index, replacing ? 1 : 0, row);
    }
  }

  function registerTool(row: Timed & { id: string }, name: string, args: Record<string, unknown>, live: boolean,
    assistantId?: string, parent?: Parent): ToolLocation {
    if (!parent && assistantId && !seen.has(assistantId) && attempt?.id !== assistantId) {
      updateAssistant({ type: 'assistant', id: assistantId, at: row.at }, live);
    }
    const location = parent?.location ?? openStep(row);
    const argumentsJson = JSON.stringify(args);
    const child = parent && { rootCallId: ToolCallId(parent.id), parentCallId: ToolCallId(parent.id), subCallId: ToolCallId(row.id), name, arguments: args };
    if (child) session.append('tool/ptc-dispatch-start', child);
    else {
      openTurn(row).stepHasTool = true;
      session.append('tool/call', { ...location, callId: ToolCallId(row.id), name, arguments: argumentsJson });
      if (attempt?.id === assistantId && attempt?.location === location) attempt.calls.set(row.id,
        { type: 'tool-call', name, id: ToolCallId(row.id), arguments: argumentsJson });
    }
    return { location, ...(child && { child }) };
  }

  function recordedToolTiming(row: Timed & { finishedAt?: string; durationMs?: number }) {
    const finishedAt = Date.parse(row.finishedAt ?? '');
    const startedAt = row.durationMs !== undefined && Number.isFinite(row.durationMs) && row.durationMs >= 0 ? finishedAt - row.durationMs : Date.parse(row.at);
    return Number.isFinite(startedAt) && finishedAt >= startedAt ? { workPaiTiming: { startedAt, finishedAt } } : undefined;
  }

  function settleTool(tool: PendingTool, row: Tool) {
    const failed = row.state === 'failed';
    const interrupted = row.state === 'interrupted';
    const answers = tool.questions && row.answers?.map((answer, index) => ({ ...answer, id: String(index) }));
    const result = answers && !failed && !interrupted ? JSON.stringify({ answers }) : row.text;
    const content: ContentBlock[] = result ? [textBlock(result)] : [];
    const images = row.resultImages ?? (row.resultImage ? [row.resultImage] : []);
    for (const attachment of images) content.push({ type: 'image', attachment });
    const isError = failed || interrupted;
    const error = tool.questions && failed && row.questionStatus === 'cancelled'
      ? { name: 'UserQuestionError', code: 'ASK_CANCELLED' }
      : interrupted ? { name: 'Interrupted', code: tool.questions ? 'ASK_ABORTED' : 'ABORTED', reason: '工具调用已中断。' } : undefined;
    const meta = { ...recordedToolTiming(row), ...(row.resultImagesOnlySaved && { workPaiImagesOnlySaved: true }),
      ...(answers && { workPaiQuestionInProcess: true }) };
    const outcome = { ...(error && { error }), ...(Object.keys(meta).length && { meta }) };
    if (tool.child) session.append('tool/ptc-dispatch', { ...tool.child, ...outcome, isError, content });
    else session.append('tool/result', {
      ...tool.location, ...outcome, message: createToolResultMessage({ callId: ToolCallId(row.id), isError, content }),
    }, appendSurface);
    pendingTools.delete(row.id);
    seen.add(row.id);
  }

  function updateTool(row: Tool, live: boolean, parent?: Parent) {
    // The SDK can log a call before its activity hook runs. An unmatched call
    // is only a provisional interruption until the tool or turn actually ends.
    if (live && row.state === 'interrupted' && !row.finishedAt) {
      row = { ...row, state: 'running' };
    }
    let tool = pendingTools.get(row.id);
    if (!tool) {
      const questions = projectQueue && row.tool === 'AskUserQuestion' && row.questions?.length
        ? row.questions.map(({ multiSelect, ...question }, index) => ({ ...question, id: String(index), multi_select: multiSelect === true }))
        : undefined;
      const name = row.planMarkdown ? 'exit_plan_mode'
        : questions ? 'ask_user_question'
          : Object.hasOwn(toolNames, row.tool) ? toolNames[row.tool] : displayToolName(row.tool || 'tool');
      const targetKey = row.tool === anySearchTool ? 'query' : fileTools.has(name) ? 'file_path' : 'path';
      const args = row.planMarkdown ? { plan: row.planMarkdown }
        : questions ? { questions } : { ...row.displayArgs, ...(row.target && { [targetKey]: row.target }) };
      tool = { ...registerTool(row, name, args, live, row.assistantId, parent), row, questions };
      pendingTools.set(row.id, tool);
    }
    tool.row = row;
    // The SDK can report completion before its transcript includes the displayable result.
    if (row.state !== 'running' && (!live || row.text || row.resultImages?.length || row.resultImage || row.state === 'interrupted')) settleTool(tool, row);
  }

  function updateSubagent(row: Row<'subagent'>, agents: AgentMap) {
    const pending = pendingSubagents.get(row.id);
    const delegation = delegationCalls.get(scopedId(row.sessionId, row.toolUseId));
    const assistantId = row.parentId ? undefined : delegation?.assistantId;
    const location = pending?.location ?? registerTool(row, workerSubagentTool,
      row.label ? { description: row.label } : {}, false, assistantId).location;
    const parent = agents.get(scopedId(row.sessionId, row.parentId));
    const progress: NativeSubagentProgress = { state: row.state, at: row.at };
    for (const key of ['label', 'agentType', 'toolCount', 'durationMs', 'summary', 'finishedAt',
      'phase', 'phaseSince', 'lastActivityAt', 'toolTarget', 'toolState', 'retryAttempt', 'retryLimit'] as const) {
      if (row[key] !== undefined) Object.assign(progress, { [key]: row[key] });
    }
    for (const key of ['activeTool', 'lastTool'] as const) {
      if (typeof row[key] === 'string') progress[key] = displayToolName(row[key]);
    }
    if (parent) progress.parentLabel = parent.label ?? parent.agentType ?? '子 Agent';
    const serialized = JSON.stringify(progress);
    if (pending?.serialized === serialized) return;
    pendingSubagents.set(row.id, { location, progress, serialized });
    appendPluginRecord(session, workerSubagentEvent, { callId: ToolCallId(row.id), progress });
  }

  function settleSubagent(callId: string, { location, progress }: PendingAgent) {
    const result = progress.state === 'running'
      ? { ...progress, state: 'interrupted' } : progress;
    session.append('tool/result', {
      ...location,
      message: createToolResultMessage({ callId: ToolCallId(callId), isError: result.state !== 'completed',
        content: result.summary ? [textBlock(result.summary)] : [] }),
      meta: { ...result, ...recordedToolTiming(result) },
    }, appendSurface);
    appendPluginRecord(session, workerSubagentEvent, { callId, progress: null });
    pendingSubagents.delete(callId);
    seen.add(callId);
  }

  function writeTodos(todos: TodoItem[]) {
    const serialized = JSON.stringify(todos);
    if (serialized === currentTodos) return;
    session.append('todo/write', { todos });
    currentTodos = serialized;
  }

  function recordChecklist(row: Row<'checklist'>) {
    const location = openStep(row);
    const todos = nativeTodos(row.items);
    session.append('tool/call', { ...location, callId: ToolCallId(row.id), name: 'todo_write', arguments: JSON.stringify({ todos }) });
    writeTodos(todos);
    session.append('tool/result', {
      ...location, message: createToolResultMessage({ callId: ToolCallId(row.id), isError: false, content: [] }),
    }, appendSurface);
    current?.checklists.delete(row.id);
    seen.add(row.id);
  }

  function updateChecklist(row: Row<'checklist'>, live: boolean) {
    const current = openTurn(row);
    if (!live) recordChecklist(row);
    else {
      current.checklists.set(row.id, row);
      writeTodos(nativeTodos(row.items));
    }
  }

  function ownsProgress(row: Progress) {
    return row.inputIds?.some(id => current?.inputIds.has(`user:${id}`) || current?.inputIds.has(id));
  }

  function showProgress(row: Progress, live: boolean) {
    progressRows.delete(row.id);
    if (row.type === 'subagent') updateSubagent(row, progressAgents);
    if (row.type === 'checklist') updateChecklist(row, live);
  }

  function showOwnedProgress() {
    if (!current) return;
    for (const { row, live } of progressRows.values()) {
      if (ownsProgress(row)) showProgress(row, live && !current.finalizing);
    }
  }

  function recordUsage(usage?: WorkerUsage) {
    const sample = unrecordedUsage(tokenSample(usage), recordedUsage);
    if (!sample || !billedFields.some(key => (sample[key] ?? 0) > 0)) return;
    // Old transcripts have only thread totals. Record only the unattributed
    // remainder, in separate slots the turn-level panel cannot mistake for replies.
    session.append('assistant/attempt', {
      turn: 0, step: supplementalUsageStep++,
      stream: [{ type: 'chunk', time: Date.now(), chunk: { type: 'usage', usage: sample } }],
    });
    recordedUsage = addUsage(recordedUsage, sample);
  }

  function finishPendingTools() {
    for (const tool of pendingTools.values()) {
      const row = tool.row;
      settleTool(tool, row.state === 'running' ? { ...row, state: 'interrupted' } : row);
    }
  }

  return {
    sync(snapshot: NativeHistorySnapshot) {
      if (closed) return;
      const { entries, task, usage, turnMetrics, activeRequests = [], checklist } = snapshot;
      if (projectQueue) syncQueue(entries);
      const status = snapshot.session?.status ?? task?.status;
      const running = status !== undefined && activeStatuses.has(status);
      const activeSince = task?.attemptCreatedAt ?? task?.createdAt;
      progressAgents = new Map();
      progressRows = new Map();
      const representedInputs = new Set<string>();
      const agentCalls = new Set<string | undefined>();
      const checklistSessions = new Set<string | undefined>();
      delegationCalls = new Map();
      for (const row of entries) {
        if (row.type === 'user' || row.type === 'resume') {
          representedInputs.add(row.id);
          if (row.turnOutcome && current?.inputIds.has(row.id)) current.turnOutcome = row.turnOutcome;
          const anchor = inputTurns.get(row.id);
          if (row.taskId && anchor) taskTurns.set(row.taskId, anchor);
        }
        if (row.type === 'subagent') {
          progressAgents.set(scopedId(row.sessionId, row.agentId), row);
          if (row.toolUseId) agentCalls.add(scopedId(row.sessionId, row.toolUseId));
        }
        if (row.type === 'checklist') checklistSessions.add(row.sessionId);
        if (row.type === 'tool' && (row.tool === 'Agent' || row.tool === 'Task') && row.toolUseId) {
          delegationCalls.set(scopedId(row.sessionId, row.toolUseId), row);
        }
        if ((row.type === 'subagent' || row.type === 'checklist') && !seen.has(row.id)) {
          const live = running && (!activeSince || row.at >= activeSince) && !row.finishedAt;
          progressRows.set(row.id, { row, live });
        }
      }
      for (const row of entries) {
        // A steered input may sort before a pending call's latest result and close its step.
        if (row.type === 'tool' && pendingTools.has(row.id)) updateTool(row, running && (!activeSince || row.at >= activeSince));
        if (row.type === 'subagent' && pendingSubagents.has(row.id)) updateSubagent(row, progressAgents);
        if (row.type === 'checklist' && current?.checklists.has(row.id)) current.checklists.set(row.id, row);
      }
      metricsByInput = new Map();
      metricsByAssistant = new Map();
      activeRequestsByAssistant = new Map(activeRequests.filter(request => request.assistantId)
        .map(request => [request.assistantId, request]));
      for (const metric of turnMetrics ?? []) {
        for (const id of metric.inputIds) metricsByInput.set(`user:${id}`, metric);
        if (metric.assistantId) metricsByAssistant.set(metric.assistantId, metric);
        for (const request of metric.requests ?? []) if (request.assistantId) metricsByAssistant.set(request.assistantId, metric);
      }
      // A follow-up keeps its enqueue timestamp when Claude accepts it. Refresh
      // the open response first even if the new input sorts ahead of that row.
      if (attempt) {
        const activeId = attempt.id;
        const latest = entries.find(row => row.id === activeId);
        if (latest?.type === 'assistant' && (latest.text || latest.reasoning)) updateAssistant(latest, attempt.live);
      }
      const assistantRows = new Map(entries.filter(row => row.type === 'assistant')
        .flatMap(row => assistantKeys(row.id).map(key => [key, row])));
      const awaitsFinal = (metric?: TurnMetric) => {
        const final = metric?.assistantId && assistantRows.get(metric.assistantId);
        return final && !seen.has(final.id) && (attempt?.id !== final.id || isPartial(attempt.row));
      };
      const deferredUsers: Input[] = [];
      const deferredTools: { row: Tool; live: boolean; owner: Row<'subagent'> }[] = [];
      let discarded: Row<'user'> | undefined;
      for (const row of entries) {
        if (seen.has(row.id)) continue;
        if (row.type === 'compaction') {
          updateCompaction(row);
          continue;
        }
        if (row.type === 'command') {
          updateCommand(row);
          continue;
        }
        const currentRow = !activeSince || row.at >= activeSince;
        if (row.type === 'user' || row.type === 'resume') {
          if (row.state === 'not-delivered' && row.type === 'user') {
            discardUnadmitted(row);
            if (currentRow) discarded = row;
          } else if (row.state !== 'queued') {
            const metric = metricsByInput.get(row.id);
            const ongoing = currentMetric();
            const joinedStep = row.steeredAfter && current?.inputIds.has(`user:${row.steeredAfter}`);
            if (joinedStep || (metric && metric === ongoing)) {
              if (joinedStep && (attempt || current?.stepHasTool)) closeStep();
              admitInput(row, true);
            } else if (awaitsFinal(ongoing)) {
              deferredUsers.push(row);
            } else {
              if (running && (isPartial(attempt?.row) || (!ongoing && turnMetrics && attempt))) break;
              admitInput(row);
            }
          }
        }
        if (row.type === 'assistant' && (row.text || row.reasoning)) {
          // A fallback may resume generation without a successful boundary.
          if (current?.compaction && row.id !== attempt?.id) interruptCompaction();
          if (row.text && row.id.startsWith('result:') && attempt?.row.text === row.text) {
            updateAssistant({ ...row, id: attempt.id, reasoning: row.reasoning ?? attempt.row.reasoning }, attempt.live);
            seen.add(row.id);
          } else {
            if (running && isPartial(attempt?.row) && attempt?.id !== row.id) break;
            updateAssistant(row, isPartial(row) || (running && currentRow), row.model ?? snapshot.model ?? task?.model);
          }
          const metric = currentMetric();
          if (!isPartial(row) && deferredUsers.length && sameAssistant(row.id, metric?.assistantId)) {
            while (deferredUsers.length) {
              const user = deferredUsers[0];
              const next = metricsByInput.get(user.id);
              const ongoing = currentMetric();
              const sameTurn = next !== undefined && next === ongoing;
              if (!sameTurn && awaitsFinal(ongoing)) break;
              deferredUsers.shift();
              admitInput(user, sameTurn);
            }
          }
        }
        const progress = progressRows.get(row.id);
        if (progress && (row.type === 'subagent' || row.type === 'checklist') && (ownsProgress(row) || !row.inputIds?.some(id => representedInputs.has(`user:${id}`)
          || representedInputs.has(id)))) showProgress(row, progress.live);
        if (row.type === 'tool') {
          const live = running && currentRow;
          const delegation = row.tool === 'Agent' || row.tool === 'Task';
          if (delegation && (live || agentCalls.has(scopedId(row.sessionId, row.toolUseId)))) continue;
          const owner = progressAgents.get(scopedId(row.sessionId, row.agentId));
          if (owner) {
            const parent = pendingSubagents.get(owner.id);
            if (parent) updateTool(row, live, { ...parent, id: owner.id });
            else deferredTools.push({ row, live, owner });
            continue;
          }
          if (checklistTools.has(row.tool) && (live || checklistSessions.has(row.sessionId))) continue;
          updateTool(row, live);
        }
      }
      showOwnedProgress();
      for (const { row, live, owner } of deferredTools) {
        const parent = pendingSubagents.get(owner.id);
        if (parent) updateTool(row, live, { ...parent, id: owner.id });
      }
      if (!running || (current && activeSince && current.at < activeSince)) {
        finishPendingTools();
        if (!running && discarded && (!current || (activeSince && current.at < activeSince))) {
          closeTurn();
          openTurn(discarded);
        }
        closeTurn(running ? undefined : task);
      }
      if (checklist) writeTodos(nativeTodos(checklist));
      if (!running) recordUsage(usage);
    },
    turnForTask: (id: string) => taskTurns.get(id),
    turnForMessage: (id: string) => inputTurns.get(id) ?? replyTurns.get(id),
    close() {
      if (closed) return;
      finishPendingTools();
      closeTurn({ status: 'interrupted' });
      for (const commandId of runningCommands) {
        session.append('command/done', { commandId, kind: 'error', text: '会话压缩已中断。' });
      }
      runningCommands.clear();
      closed = true;
    },
  };
}
