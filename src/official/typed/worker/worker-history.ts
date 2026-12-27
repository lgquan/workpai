/// <reference lib="es2023.array" />
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ToolPolicy } from './claude-permissions.js';
import type { ClaudeProgressEvent } from './claude-progress.js';
import type { ClaudeToolEvent } from './claude-tool-activity.js';
import { WorkerError } from './errors.js';
import { displaySkillReferences } from './external-skills.js';
import type { HistorySource } from './history-save.js';
import { interruptedProjectTurn, nativeSessionIds, pendingStatuses, projectWorkerId, trackedTask,
  type WorkerSessionInput, type WorkerSessionRecord, type WorkerTaskStatus } from './worker-session.js';

type Timestamped = { id: string; at: string };
type Attachments = { imageAttachments?: readonly ImageAttachmentRef[]; fileAttachments?: readonly FileAttachmentRef[] };
type InputState = 'queued' | 'accepted' | 'not-delivered' | 'cancelled';
interface HistoryInput extends WorkerSessionInput, Timestamped, Attachments {
  text: string;
  externalSkillNames?: Record<string, string>;
  state: InputState;
  admittedAt?: string;
  steered?: boolean;
  steeredAfter?: string;
  planModeId?: string;
}
type InputReceipt = Timestamped & Attachments & {
  taskId?: string;
  state?: InputState;
  submittedAt?: string;
  steeredAfter?: string;
  queuedBehindWork?: false;
  steered?: true;
  turnOutcome?: { status: WorkerTaskStatus; error?: string; errorCode?: string };
};
type UserRow = InputReceipt & { type: 'user'; text: string; displayText?: string };
type ResumeRow = InputReceipt & { type: 'resume' };
type CommandRow = Timestamped & { type: 'command'; name: 'compact'; status: WorkerTaskStatus; error?: string; finishedAt?: string };
export type AutoCompaction = Timestamped & { finishedAt: string };
type CompactionRow = Timestamped & { type: 'compaction'; finishedAt?: string };
interface AssistantRow extends Timestamped, Attachments {
  type: 'assistant';
  text?: string;
  partial?: boolean;
  reasoning?: string;
  reasoningPartial?: boolean;
  reasoningInterrupted?: boolean;
  streamInterrupted?: boolean;
}

type QuestionPolicy = NonNullable<ToolPolicy['questions']>;
type Questions = NonNullable<ReturnType<QuestionPolicy['normalizeWorkerQuestions']>>;
type Answers = NonNullable<ReturnType<QuestionPolicy['normalizeWorkerAnswers']>>;
type QuestionReceipt = { toolUseId: string; questions: Questions } & (
  | { status: 'pending' | 'cancelled' }
  | { status: 'answered'; answers: Answers }
);
type Activity = Extract<ClaudeToolEvent, { type: 'activity' }>;
type ToolFields = Pick<Activity, 'tool' | 'target' | 'agentId' | 'state' | 'displayArgs'> & {
  assistantId?: string;
  resultImages?: readonly ImageAttachmentRef[];
  resultImagesOnlySaved?: boolean;
  durationMs?: number;
};
type StoredActivity = ToolFields & {
  id: string;
  startedAt: string;
  updatedAt: string;
  resultPreview?: string;
  resultImage?: ImageAttachmentRef;
};
interface ToolRow extends Timestamped, ToolFields {
  type: 'tool';
  text?: string;
  toolUseId?: string;
  sessionId?: string;
  finishedAt?: string;
  questions?: Questions;
  questionStatus?: QuestionReceipt['status'];
  answers?: Answers;
  planReviewId?: string;
  planMarkdown?: string;
}

type ProgressRow = Timestamped & { taskId: string; sessionId: string; inputIds: readonly string[]; finishedAt?: string };
type Agent = Extract<ClaudeProgressEvent, { type: 'subagent' }>;
type SubagentRow = ProgressRow & Pick<Agent, 'type' | 'state'> & Partial<Omit<Agent, 'type' | 'state' | 'id' | 'inputIds' | 'inferredInputIds'>> & {
  agentId: string; groupDispatch?: true;
};
type ChecklistItem = Extract<ClaudeProgressEvent, { type: 'checklist'; operation: 'create' }>['item'];
type ChecklistRow = ProgressRow & { type: 'checklist'; updatedAt: string; items: readonly ChecklistItem[] };
export type TranscriptRow = (Timestamped & { type: 'user'; text: string })
  | (Timestamped & { type: 'assistant'; text?: string; reasoning?: string })
  | Pick<ToolRow, 'type' | 'id' | 'at' | 'tool' | 'state' | 'target' | 'displayArgs' | 'assistantId' | 'finishedAt' | 'questions' | 'text'>;
export type WorkerHistoryRow = UserRow | AssistantRow | ToolRow | ResumeRow | CommandRow | CompactionRow | SubagentRow | ChecklistRow;
export type WorkerMessageRow = UserRow | (AssistantRow & { text: string });
type SnapshotRow = Timestamped & Attachments & { type: 'user' | 'assistant'; text: string };
type HistoryRows = Map<string, WorkerHistoryRow>;
type LiveRow = AssistantRow | ToolRow;

export interface WorkerTurnMetric {
  inputIds: readonly string[];
  assistantId?: string;
  settledAt?: string;
  outcome?: 'completed' | 'failed';
  replyImages?: readonly ImageAttachmentRef[];
  skillNotice?: string;
}
type StoredReasoning = Timestamped & { reasoning: string; reasoningInterrupted?: true };
export interface WorkerHistoryRecord extends WorkerSessionRecord, Attachments {
  prompt: string;
  chatInputs?: readonly HistoryInput[];
  attemptInputId?: string;
  recovery?: { attemptId?: string };
  sourceRequests?: readonly { text: string }[];
  projectPlanning?: boolean;
  projectExecutionId?: string;
  queuedBehindWork?: boolean;
  gatewayReasoning?: readonly { sessionId: string; rows: readonly StoredReasoning[] }[];
  activity?: readonly StoredActivity[];
  subagents?: readonly SubagentRow[];
  checklists?: readonly ChecklistRow[];
  turnMetrics?: readonly (WorkerTurnMetric & { requests?: readonly { assistantId?: string; finishedAt: string }[] })[];
  userQuestions?: readonly QuestionReceipt[];
  planProposal?: string;
  result?: string;
  error?: string;
  errorCode?: string;
}

type MessageView = 'memory' | 'source' | 'branch';
type CompactSample = { at: string; usedTokens: number };
export interface WorkerHistoryOptions<Cache = unknown> {
  configDir: string;
  externalSkillName?(id: string): string | undefined;
  workspace: string;
  signal?: AbortSignal;
  live?: WorkerHistoryRecord;
  runtime?: {
    sessionId?: string;
    entries: ReadonlyMap<string, LiveRow>;
    compactingSince?: string;
    autoCompactions?: readonly AutoCompaction[];
  };
  view?: 'chat' | MessageView;
  compactRecovery?: { sessionId: string; attemptCreatedAt: string; updatedAt: string; usedTokens?: number };
  transcriptCache?: Cache;
  readTranscript(options: {
    configDir: string; workspace: string; sessionId: string; signal?: AbortSignal;
    onManualCompact: false | ((sample: CompactSample) => void);
    onAutoCompact?: (sample: AutoCompaction) => void;
    messagesOnly: boolean; forMemory: boolean; forSource: boolean; cache?: Cache;
  }): Promise<readonly TranscriptRow[]>;
}

const submitPlanTool = 'mcp__workpai_planning__submit_plan';
const maxContinuationBytes = 4 * 1024 * 1024;
export const inheritedRowId = (row: Pick<Timestamped, 'id'>, index: number) => `inherited:${index}:${row.id}`;

export function planMarkdown(markdown: string) {
  return /^#\s+\S/u.test(markdown.trim()) ? markdown : `# 实施方案\n\n${markdown}`;
}

// A user input belongs to WorkPai. Tool and assistant IDs are local to one native session.
const entryId = (row: Pick<TranscriptRow, 'type' | 'id'>, sessionId: string | undefined) =>
  row.type === 'user' ? row.id : `${row.id}:${sessionId}`;

// readTranscript owns the engine's storage format. Merge its rows with a snapshot of
// live output and WorkPai's receipts without mutating cached transcript objects.
export function readWorkerEntries<Cache>(records: readonly WorkerHistoryRecord[],
  options: WorkerHistoryOptions<Cache> & { view: MessageView }): Promise<WorkerMessageRow[]>;
export function readWorkerEntries<Cache>(records: readonly WorkerHistoryRecord[],
  options: WorkerHistoryOptions<Cache>): Promise<WorkerHistoryRow[]>;
export async function readWorkerEntries<Cache>(records: readonly WorkerHistoryRecord[], {
  readTranscript, configDir, workspace, signal, live, runtime, view = 'chat', compactRecovery, transcriptCache, externalSkillName,
}: WorkerHistoryOptions<Cache>) {
  const forMemory = view === 'memory';
  const forSource = view === 'source';
  const messagesOnly = forMemory || forSource || view === 'branch';
  const liveEntries = forMemory || forSource ? [] : [...(runtime?.entries.values() ?? [])];
  const liveSession = runtime?.sessionId ?? live?.sessionId ?? live?.id;
  const compactingSince = !messagesOnly && runtime?.compactingSince;
  // The SDK live event and its persisted boundary share a UUID. Prefer the
  // transcript's measured interval if it arrived before this read completed.
  const compactions = new Map<string, Map<string, AutoCompaction>>();
  if (!messagesOnly && liveSession && runtime?.autoCompactions?.length) {
    compactions.set(liveSession, new Map(runtime.autoCompactions.map(row => [row.id, row])));
  }
  const rows: HistoryRows = new Map();
  const histories = new Map<string, readonly TranscriptRow[]>();
  for (const sessionId of nativeSessionIds(records)) {
    const onManualCompact = compactRecovery?.sessionId === sessionId && ((sample: CompactSample) => {
      if (sample.at >= compactRecovery.attemptCreatedAt && sample.at <= compactRecovery.updatedAt) {
        compactRecovery.usedTokens = sample.usedTokens;
      }
    });
    const onAutoCompact = messagesOnly ? undefined : (sample: AutoCompaction) => {
      const segment = compactions.get(sessionId) ?? new Map<string, AutoCompaction>();
      segment.set(sample.id, sample);
      compactions.set(sessionId, segment);
    };
    const history = await readTranscript({ configDir, workspace, sessionId, signal, onManualCompact, onAutoCompact, messagesOnly, forMemory, forSource,
      cache: transcriptCache });
    histories.set(sessionId, history);
    for (const row of history) {
      const id = entryId(row, sessionId);
      rows.set(id, { ...row, id, ...(row.type === 'tool' && { toolUseId: row.id.slice('tool:'.length), sessionId }) });
    }
  }
  for (const task of records) mergeTask(rows, task, histories.get(task.sessionId ?? '') ?? [], compactions, live, externalSkillName);
  for (const [sessionId, segment] of compactions) {
    for (const sample of segment.values()) {
      const id = `compact:${sample.id}:${sessionId}`;
      rows.set(id, { type: 'compaction', id, at: sample.at, finishedAt: sample.finishedAt });
    }
  }
  if (compactingSince && liveSession && ![...compactions.get(liveSession)?.values() ?? []].some(row => row.finishedAt >= compactingSince)) {
    const id = `compacting:${compactingSince}:${liveSession}`;
    rows.set(id, { type: 'compaction', id, at: compactingSince });
  }
  for (const row of liveEntries) mergeLiveEntry(rows, row, liveSession);
  for (const task of records) {
    for (const metric of task.turnMetrics ?? []) {
      if ((!metric.replyImages?.length && !metric.skillNotice) || metric.outcome !== 'completed') continue;
      const reply = (metric.assistantId ? rows.get(metric.assistantId) : undefined) ?? rows.get('result:' + metric.inputIds.at(-1));
      if (reply?.type !== 'assistant' || reply.partial) continue;
      if (metric.skillNotice && !reply.id.startsWith('result:')) reply.text = metric.skillNotice;
      if (!forMemory && !forSource && metric.replyImages?.length) reply.imageAttachments = metric.replyImages;
    }
  }
  if (!messagesOnly) attachReviews(rows, records, live, liveSession);
  const ordinary: WorkerHistoryRow[] = [];
  const progress: WorkerHistoryRow[] = [];
  for (const row of rows.values()) {
    (row.type === 'subagent' || row.type === 'checklist' ? progress : ordinary).push(row);
  }
  // A measured start can precede the input receipt by a few milliseconds.
  const orderAt = (row: WorkerHistoryRow) => row.type === 'compaction' ? row.finishedAt ?? row.at : row.at;
  const byTime = (left: WorkerHistoryRow, right: WorkerHistoryRow) => orderAt(left).localeCompare(orderAt(right));
  if (messagesOnly) {
    return ordinary.filter((row): row is WorkerMessageRow =>
      (row.type === 'user' && row.state === 'accepted') || (row.type === 'assistant' && Boolean(row.text))).sort(byTime);
  }
  // Keep the complete projected log. DSH loads its event window from the tail and pages older events as needed.
  return [...ordinary, ...progress].sort(byTime);
}

function mergeTask(rows: HistoryRows, task: WorkerHistoryRecord, history: readonly TranscriptRow[],
  compactions: ReadonlyMap<string, ReadonlyMap<string, AutoCompaction>>, live?: WorkerHistoryRecord,
  externalSkillName?: WorkerHistoryOptions['externalSkillName']) {
  if (task.recovery?.attemptId) rows.delete('user:' + task.recovery.attemptId);
  const sessionKey = task.sessionId ?? task.id;
  const inputs = task.chatInputs ?? [];
  const compact = inputs.find(input => input.manualCompact === true);
  const assignmentText = task.sourceRequests?.length && !task.projectPlanning && !task.projectExecutionId
    ? task.sourceRequests.map(request => request.text).join('\n\n') : task.prompt;
  const assignment = trackedTask(task) && {
    taskId: task.id,
    ...(task.imageAttachments?.length && { imageAttachments: task.imageAttachments }),
    ...(task.fileAttachments?.length && { fileAttachments: task.fileAttachments }),
  };
  for (const { sessionId, rows: storedRows } of task.gatewayReasoning ?? []) {
    const windows = [...compactions.get(sessionId)?.values() ?? []];
    for (const row of storedRows) {
      const id = entryId({ ...row, type: 'assistant' }, sessionId);
      const previous = rows.get(id);
      // Older versions saved summary-only gateway reasoning as a normal reply.
      // Keep any row backed by a transcript, tool or measured model request.
      if (!previous && windows.some(window => row.at >= window.at && row.at < window.finishedAt)) {
        const matches = (key?: string) => key !== undefined && (key === id || key === row.id || row.id === `assistant:${key}`);
        if (!task.turnMetrics?.some(metric => matches(metric.assistantId) || metric.requests?.some(request => matches(request.assistantId)))
          && !task.activity?.some(tool => matches(tool.assistantId))) continue;
      }
      rows.set(id, { type: 'assistant', text: '', ...(previous?.type === 'assistant' && previous), ...row, id });
    }
  }
  for (const input of inputs) {
    const id = `user:${input.id}`;
    if (input === compact) {
      rows.set(id, { id, type: 'command', name: 'compact', at: input.at, status: task.status,
        ...(task.error && { error: task.error }),
        ...(!pendingStatuses.has(task.status) && { finishedAt: task.updatedAt }),
      });
      continue;
    }
    // The SDK transcript can contain only the last message of a batch. Use the
    // live receipt and reinsert the batch in submission order for timestamp ties.
    if (input.steered && (task === live || input.admittedAt)) rows.delete(id);
    const state = rows.has(id) ? 'accepted' : input.state;
    const isAssignment = input === inputs[0] && input.text === task.prompt;
    // Replace the SDK's internal resume prompt, including receipts saved by earlier versions.
    const entry = input.resumeFrom ? { type: 'resume' as const }
      : { type: 'user' as const, text: isAssignment ? assignmentText : input.text };
    const displayText = entry.type === 'user' && input.fromProjectComposer && task.workerId === projectWorkerId
      ? displaySkillReferences(entry.text, id => input.externalSkillNames?.[id] ?? externalSkillName?.(id)) : undefined;
    // A queued prompt may have been written long before the step that first used it.
    rows.set(id, { id, ...entry, state, at: input.admittedAt ?? input.at, ...(isAssignment && assignment),
      ...(displayText !== undefined && displayText !== entry.text && { displayText }),
      ...(input.admittedAt && { submittedAt: input.at }),
      ...(input.id === task.attemptInputId && interruptedProjectTurn(task) && {
        turnOutcome: { status: task.status, error: task.error, errorCode: task.errorCode },
      }),
      ...(input.steeredAfter && { steeredAfter: input.steeredAfter }),
      ...(state === 'queued' && task.queuedBehindWork === false && { queuedBehindWork: false }),
      ...(state === 'queued' && input.steered && { steered: true }),
      ...(input.imageAttachments && { imageAttachments: input.imageAttachments }),
      ...(input.fileAttachments && { fileAttachments: input.fileAttachments }),
    });
  }
  if (!inputs.some(input => input.text === task.prompt)) {
    const original = history.find(row => row.type === 'user' && row.text === task.prompt);
    const id = original?.id ?? `prompt:${task.id}`;
    rows.set(id, { id, type: 'user', text: assignmentText, at: original?.at ?? task.createdAt, ...assignment });
  }
  for (const activity of task.activity ?? []) {
    const id = `tool:${activity.id}:${sessionKey}`;
    const existing = rows.get(id);
    const previous = existing?.type === 'tool' ? existing : undefined;
    const resultImages = activity.resultImages ?? (activity.resultImage ? [activity.resultImage] : undefined);
    rows.set(id, { id, type: 'tool', tool: activity.tool, target: activity.target, at: activity.startedAt,
      ...(activity.assistantId && { assistantId: activity.assistantId }),
      ...(activity.displayArgs && { displayArgs: activity.displayArgs }),
      ...(activity.resultPreview && !resultImages && { text: activity.resultPreview }),
      ...(activity.durationMs !== undefined && { durationMs: activity.durationMs }),
      ...(activity.state !== 'running' && { finishedAt: activity.updatedAt }),
      ...previous, ...(resultImages && { resultImages, resultImagesOnlySaved: activity.resultImagesOnlySaved, text: activity.resultPreview }),
      state: previous?.finishedAt ? previous.state : activity.state,
      toolUseId: activity.id, sessionId: sessionKey, ...(activity.agentId && { agentId: activity.agentId }) });
  }
  for (const entry of [...(task.subagents ?? []), ...(task.checklists ?? [])]) rows.set(entry.id, entry);
  if (!compact && task.status === 'completed' && task.result && !history.some(row => row.type === 'assistant'
    && row.text
    && row.at >= (task.attemptCreatedAt ?? task.createdAt) && row.at <= task.updatedAt)) {
    const id = `result:${task.attemptInputId ?? task.id}`;
    rows.set(id, { id, type: 'assistant', text: task.result, at: task.updatedAt });
  }
}

function mergeLiveEntry(rows: HistoryRows, row: LiveRow, liveSession?: string) {
  const id = entryId(row, liveSession);
  const previous = rows.get(id);
  const at = previous?.at ?? row.at;
  if (row.type === 'tool') {
    rows.set(id, { ...(previous?.type === 'tool' && previous), ...row, id, at, sessionId: liveSession });
    return;
  }
  const saved = previous?.type === 'assistant' ? previous : undefined;
  const merged = { ...saved, ...row, id, at };
  if (!row.text || (row.partial && saved?.text !== undefined && saved.text.length >= row.text.length)) {
    merged.text = saved?.text ?? '';
    merged.partial = false;
  }
  if (row.reasoningPartial && saved?.reasoning !== undefined && row.reasoning !== undefined
      && saved.reasoning.length > row.reasoning.length) {
    merged.reasoning = saved.reasoning;
    merged.reasoningPartial = false;
  }
  rows.set(id, merged);
}

function attachReviews(rows: HistoryRows, records: readonly WorkerHistoryRecord[], live?: WorkerHistoryRecord, liveSession?: string) {
  for (const task of records) {
    const sessionId = task.sessionId ?? task.id;
    if (task.workerId === projectWorkerId) {
      for (const entry of task.userQuestions ?? []) {
        const callId = `tool:${entry.toolUseId}:${sessionId}`;
        const call = rows.get(callId);
        if (call?.type !== 'tool' || call.tool !== 'AskUserQuestion') continue;
        rows.set(callId, { ...call, questions: entry.questions, questionStatus: entry.status,
          ...(entry.status === 'answered' && { answers: entry.answers }) });
      }
    }
    if (!task.planProposal) continue;
    const call = task.activity?.findLast(row => row.tool === submitPlanTool && row.state === 'completed');
    if (call) {
      const id = `tool:${call.id}:${sessionId}`;
      const row = rows.get(id);
      if (row?.type === 'tool') rows.set(id, { ...row, planReviewId: task.id, planMarkdown: planMarkdown(task.planProposal) });
    }
  }
  // Publish the final plan invocation with its saved Markdown once the planning turn settles.
  if (live?.chatInputs?.[0]?.planModeId) {
    for (const [id, row] of rows) {
      if (row.type === 'tool' && row.tool === submitPlanTool && row.sessionId === liveSession
        && row.at >= (live.attemptCreatedAt ?? live.createdAt)) {
        rows.delete(id);
      }
    }
  }
}

type MemoryRecord = Pick<WorkerHistoryRecord, 'id' | 'createdAt' | 'updatedAt' | 'status' | 'attemptCreatedAt' | 'attemptInputId'
  | 'turnMetrics' | 'origin' | 'tracked' | 'workerId' | 'chatInputs'>;
interface MemoryTurn {
  id: string;
  entries: WorkerMessageRow[];
  settledAt: string;
  outcome: NonNullable<WorkerTurnMetric['outcome']>;
  taskId?: string;
}

export function projectMemoryHistory(records: readonly MemoryRecord[], rows: readonly WorkerMessageRow[]) {
  const pending = records.filter(record => pendingStatuses.has(record.status));
  const cutoff = pending.map(record => record.attemptCreatedAt ?? record.createdAt).sort()[0];
  // A resumed answer belongs to the original user input, even after multiple interruptions.
  const resumedInputs = new Map<string, string>();
  for (const record of records) {
    const source = record.chatInputs?.[0]?.resumeFrom;
    if (source) resumedInputs.set(record.id, resumedInputs.get(source) ?? source);
  }
  const metrics = records.flatMap(record => {
    const turns: readonly WorkerTurnMetric[] = record.turnMetrics?.length ? record.turnMetrics : record.status === 'completed'
      ? [{ inputIds: [record.attemptInputId ?? record.id], settledAt: record.updatedAt, outcome: record.status }] : [];
    return turns.map(metric => ({ ...metric, inputIds: metric.inputIds.map(id => resumedInputs.get(id) ?? id),
      ...(trackedTask(record) && { taskId: record.id }) }));
  });
  const explicitReplies = new Set(metrics.map(metric => metric.assistantId).filter(Boolean));
  const inputsById = new Map(metrics.map(metric => [`user:${metric.inputIds.at(-1)}`, metric]));
  const rowById = new Map(rows.map(row => [row.id, row]));
  const included = new Set<string>();
  const replyAfter = new Map<string, WorkerMessageRow>();
  let preceding: string | undefined;
  for (const row of rows) {
    if (cutoff && row.at >= cutoff) break;
    if (row.type === 'user') {
      included.add(row.id);
      preceding = row.id;
    } else if (preceding && !explicitReplies.has(row.id)
      && (row.id.startsWith('result:') || !inputsById.get(preceding)?.assistantId)) {
      replyAfter.set(preceding, row);
    }
  }
  for (const reply of replyAfter.values()) included.add(reply.id);
  const turns = new Map<string, MemoryTurn>();
  for (const [id, metric] of inputsById) {
    const inputs = metric.inputIds.map(id => rowById.get(`user:${id}`)).filter(row => row !== undefined);
    if (inputs.length !== metric.inputIds.length) continue;
    const answer = (metric.assistantId ? rowById.get(metric.assistantId) : undefined) ?? replyAfter.get(id);
    const settledAt = metric.settledAt ?? answer?.at;
    if (settledAt === undefined || (!settledAt && !answer)) continue;
    const entries = [...inputs, ...(answer ? [answer] : [])];
    for (const entry of entries) included.add(entry.id);
    turns.set(id, { id, entries, settledAt, outcome: metric.outcome ?? 'completed', taskId: metric.taskId });
  }
  return { entries: rows.filter(row => included.has(row.id)),
    turns: [...turns.values()].sort((a, b) => a.settledAt.localeCompare(b.settledAt)), complete: pending.length === 0 };
}

type Reply = Awaited<ReturnType<HistorySource['read']>>[number];

// A missing final reply occupies its turn, so a request for the last answer cannot silently save an older one.
export function completedReplies(records: readonly MemoryRecord[], rows: readonly WorkerMessageRow[], inherited: readonly SnapshotRow[] = []) {
  const replies: Reply[] = [];
  function fromSnapshot({ id, at, text }: Reply) {
    // Display snapshots and stored task results may have been cut off at 30,000 characters.
    return { id, at, text: text !== undefined && text.length < 30_000 ? text : undefined };
  }
  let last: Reply | undefined;
  for (const row of inherited) {
    if (row.type === 'user') {
      if (last) replies.push(last);
      last = undefined;
    } else if (row.type === 'assistant') last = fromSnapshot(row);
  }
  if (last) replies.push(last);
  const { turns } = projectMemoryHistory(records, rows);
  for (const turn of turns) {
    if (turn.outcome !== 'completed') continue;
    const answer = turn.entries.find(row => row.type === 'assistant');
    if (!answer) replies.push({ id: turn.id, at: turn.settledAt });
    else if (answer.id.startsWith('result:')) replies.push(fromSnapshot(answer));
    else replies.push({ id: answer.id, at: answer.at, text: answer.text });
  }
  return replies.reverse();
}

export function snapshotHistory(inherited: readonly SnapshotRow[], entries: readonly WorkerMessageRow[], messageId?: string): SnapshotRow[] {
  const history = [...inherited, ...entries];
  const end = messageId === undefined ? history.length : history.findIndex((row, index) => row.type === 'assistant'
    && (index < inherited.length ? inheritedRowId(row, index) : row.id) === messageId) + 1;
  if (messageId !== undefined && end === 0) throw new WorkerError('找不到要分支的回复，请重新打开会话后再试。', 404);
  const rows = history.slice(0, end).map(({ id, at, type, text, imageAttachments, fileAttachments }) => ({
    id, at, type, text, imageAttachments, fileAttachments,
  }));
  if (!rows.length) throw new WorkerError('当前会话还没有可续接的历史。', 409);
  if (Buffer.byteLength(JSON.stringify(rows)) > maxContinuationBytes) {
    throw new WorkerError('这条会话的历史过大，请将需要续接的内容整理为附件后新建工作树会话。', 409);
  }
  return rows;
}
