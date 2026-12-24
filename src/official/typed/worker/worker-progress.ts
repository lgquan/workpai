/// <reference lib="es2023.array" />
import type { ClaudeProgressEvent } from './claude-progress.js';
import type { WorkerHistoryRecord, WorkerHistoryRow } from './worker-history.js';

type AgentEvent = Extract<ClaudeProgressEvent, { type: 'subagent' }>;
type ChecklistEvent = Extract<ClaudeProgressEvent, { type: 'checklist' }>;
type AgentRow = Extract<WorkerHistoryRow, { type: 'subagent' }>;
type ChecklistRow = Extract<WorkerHistoryRow, { type: 'checklist' }>;
type ChecklistItem = ChecklistRow['items'][number];
type ItemChange = Extract<ChecklistEvent, { operation: 'update' }>['item'];
type ParentTool = Pick<NonNullable<WorkerHistoryRecord['activity']>[number], 'id' | 'agentId' | 'state'>;
type ProgressScope = Pick<AgentRow, 'sessionId' | 'inputIds' | 'at'> & { promptId: string; groupDispatch?: boolean };

export interface WorkerProgressTask {
  id: string;
  subagents?: AgentRow[];
  checklists?: ChecklistRow[];
  groupChecklist?: Pick<ChecklistRow, 'sessionId' | 'items'>;
}

const identifier = /^[-\w.:]{1,128}$/u;
const agentStates = new Set<AgentRow['state']>(['running', 'completed', 'failed', 'interrupted']);
export const workerSubagentPhases = [
  'waiting-model', 'reasoning', 'receiving-text', 'preparing-tool', 'running-tool', 'retrying-model', 'waiting-next',
] as const satisfies readonly AgentEvent['phase'][];
const checklistStates = new Set<ChecklistItem['status']>(['pending', 'in_progress', 'completed']);

function id(value: unknown) {
  return typeof value === 'string' && identifier.test(value) ? value : undefined;
}

function text(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function updateWorkerSubagent(task: WorkerProgressTask, event: AgentEvent,
  { sessionId, promptId, inputIds, at, groupDispatch }: ProgressScope) {
  const agentId = id(event.id);
  if (!agentId || !agentStates.has(event.state)) return false;
  const runId = id(event.runId);
  const namespace = `subagent:${task.id}:${promptId}:`;
  const entries = task.subagents ??= [];
  const key = namespace + (runId ?? agentId);
  // A row created before its run ID was known keeps the original display ID.
  const previous = entries.find(entry => entry.id === key)
    ?? entries.findLast(entry => entry.id.startsWith(namespace) && entry.agentId === agentId
      && (!runId || !entry.runId || entry.runId === runId));
  const { state } = event;
  if (previous && previous.state !== 'running' && previous.state !== state) return false;
  const toolUseId = id(event.toolUseId);
  const parentId = id(event.parentId);
  const label = text(event.label, 180);
  const agentType = text(event.agentType, 64);
  const lastTool = text(event.lastTool, 64);
  const summary = text(event.summary, 1200);
  const durationMs = count(event.durationMs);
  const toolCount = count(event.toolCount);
  const liveProgress: Partial<AgentRow> = {};
  if (workerSubagentPhases.includes(event.phase)) liveProgress.phase = event.phase;
  for (const key of ['phaseSince', 'lastActivityAt'] as const) {
    if (typeof event[key] === 'string' && Number.isFinite(Date.parse(event[key]))) liveProgress[key] = event[key];
  }
  for (const [key, limit] of [['activeTool', 64], ['toolTarget', 240]] as const) {
    if (Object.hasOwn(event, key)) liveProgress[key] = text(event[key], limit) || undefined;
  }
  if (Object.hasOwn(event, 'toolState')) {
    liveProgress.toolState = event.toolState && agentStates.has(event.toolState) ? event.toolState : undefined;
  }
  for (const key of ['retryAttempt', 'retryLimit'] as const) {
    if (Object.hasOwn(event, key)) liveProgress[key] = count(event[key]);
  }
  const next: AgentRow = {
    ...(previous ?? { id: key, type: 'subagent', agentId, at, taskId: task.id, sessionId, inputIds,
      ...(groupDispatch && { groupDispatch: true }) }),
    ...(runId && { runId }), ...(toolUseId && { toolUseId }), ...(parentId && parentId !== agentId && { parentId }),
    ...(label && { label }), ...(agentType && { agentType }), ...(lastTool && { lastTool }), ...(summary && { summary }),
    ...(durationMs !== undefined && { durationMs: Math.max(previous?.durationMs ?? 0, durationMs) }),
    ...(toolCount !== undefined && { toolCount: Math.max(previous?.toolCount ?? 0, toolCount) }),
    ...liveProgress,
    state, ...(state !== 'running' && { finishedAt: previous?.finishedAt ?? at }),
  };
  if (previous) Object.assign(previous, next);
  else entries.push(next);
  return true;
}

export function interruptWorkerSubagents(task: Pick<WorkerHistoryRecord, 'subagents'>, at: string) {
  for (const entry of task.subagents ?? []) {
    if (entry.state === 'running') Object.assign(entry, { state: 'interrupted', finishedAt: at });
  }
}

export function groupSubagentProgress(task: Pick<WorkerHistoryRecord, 'subagents'> & { activity?: readonly ParentTool[] },
  sessionId: string | undefined, inputId: string): { running: number; phase: 'waiting' | 'summarizing' } | undefined {
  const agents = task.subagents?.filter(agent => agent.groupDispatch && agent.sessionId === sessionId
    && agent.inputIds.includes(inputId));
  if (!agents?.length) return undefined;
  const running = agents.filter(agent => agent.state === 'running').length;
  if (running) return { running, phase: 'waiting' };

  const parentTools = task.activity?.filter(item => !item.agentId) ?? [];
  const last = parentTools.at(-1);
  if (last && !parentTools.some(item => item.state === 'running') && ['completed', 'failed'].includes(last.state)
      && agents.some(agent => agent.toolUseId === last.id)) {
    return { running: 0, phase: 'summarizing' };
  }
  return undefined;
}

function checklistItem(item: ItemChange, previous?: ChecklistItem): ChecklistItem | undefined {
  const itemId = id(item?.id);
  const content = text(item?.content, 320) || previous?.content;
  const status = item?.status ?? previous?.status;
  return itemId && content && status && status !== 'deleted' && checklistStates.has(status)
    ? { id: itemId, content, status } : undefined;
}

export function latestWorkerChecklist(records: readonly Pick<WorkerHistoryRecord, 'checklists'>[], sessionId?: string) {
  if (!sessionId) return undefined;
  let latest: ChecklistRow | undefined;
  for (const task of records) {
    for (const entry of task.checklists ?? []) {
      if (entry.sessionId === sessionId && (!latest || entry.updatedAt >= latest.updatedAt)) latest = entry;
    }
  }
  return latest;
}

function applyChecklistChange(previous: readonly ChecklistItem[], event: ChecklistEvent) {
  const items = new Map(previous.map(item => [item.id, item]));
  if (event.operation === 'snapshot' && Array.isArray(event.items)) {
    const incoming = event.items.map(item => checklistItem(item));
    if (!incoming.every(item => item !== undefined)) return undefined;
    items.clear();
    for (const item of incoming) items.set(item.id, item);
  } else if (event.operation === 'create' || event.operation === 'update') {
    if (event.item?.status === 'deleted' && event.operation === 'update') {
      const itemId = id(event.item.id);
      if (!itemId || !items.delete(itemId)) return undefined;
    } else {
      const item = checklistItem(event.item, items.get(event.item?.id));
      if (!item) return undefined;
      items.set(item.id, item);
    }
  } else return undefined;
  return [...items.values()];
}

export function updateGroupChecklist(task: Pick<WorkerProgressTask, 'groupChecklist'>, event: ChecklistEvent, sessionId: string) {
  const previous = task.groupChecklist?.sessionId === sessionId ? task.groupChecklist.items : [];
  // A Claude session can also contain private tasks. Publish only changes to this dispatch's own list.
  if ('readOnly' in event && event.readOnly) return false;
  if (event.operation === 'update' && !previous.some(item => item.id === event.item?.id)) return false;
  const next = applyChecklistChange(previous, event);
  if (!next || (task.groupChecklist?.sessionId === sessionId && JSON.stringify(previous) === JSON.stringify(next))) return false;
  task.groupChecklist = { sessionId, items: next };
  return true;
}

export function updateWorkerChecklist(task: WorkerProgressTask, records: readonly Pick<WorkerHistoryRecord, 'checklists'>[],
  event: ChecklistEvent, { sessionId, inputIds, at }: Pick<ChecklistRow, 'sessionId' | 'inputIds' | 'at'>) {
  const latest = latestWorkerChecklist(records, sessionId);
  const next = applyChecklistChange(latest?.items ?? [], event);
  if (!next) return false;
  const entries = task.checklists ??= [];
  const previous = entries.findLast(entry => entry.sessionId === sessionId
    && entry.inputIds.some(inputId => inputIds.includes(inputId)));
  if (previous && JSON.stringify(previous.items) === JSON.stringify(next)) return false;
  if (previous) Object.assign(previous, { items: next, updatedAt: at, inputIds: [...new Set([...previous.inputIds, ...inputIds])] });
  else entries.push({ id: `checklist:${task.id}:${sessionId}:${inputIds[0]}`, type: 'checklist', items: next,
    taskId: task.id, sessionId, inputIds, at, updatedAt: at });
  return true;
}
