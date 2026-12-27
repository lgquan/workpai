import type { PluginRecord, Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';
import type { BackgroundTask } from './background-state.js';
import type { ViewTask } from './service-views-types.js';
import { workerSubagentPhases } from './worker-progress.js';

const eventName = 'plugin:workpai-worker/panel-activities';
const itemSchema = z.object({
  id: z.string(),
  kind: z.enum(['subagent', 'local_agent', 'local_bash', 'local_workflow', 'mcp_task', 'local_service']),
  state: z.enum(['running', 'ready', 'completed', 'failed', 'stopped', 'interrupted']),
  time: z.number().nullable(),
  label: z.string().optional(),
  parentLabel: z.string().optional(),
  phase: z.enum(workerSubagentPhases).optional(),
  tool: z.string().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  address: z.string().optional(),
});
const itemsSchema = z.array(itemSchema);
const recordSchema = z.object({ items: itemsSchema });
type Item = z.infer<typeof itemSchema>;
type RecordSource = Pick<ViewTask, 'id' | 'createdAt' | 'attemptCreatedAt' | 'chatInputs' | 'queueRemoved'
  | 'subagents' | 'backgroundTasks' | 'activity' | 'status'>;
type Agent = NonNullable<RecordSource['subagents']>[number];

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap { [eventName]: { items: Item[] } }
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap { workPaiPanelActivities: SessionProjectionSummaryExcluded<Item[]> }
}

export const workerPanelActivitiesProjection = {
  key: 'workPaiPanelActivities', stateVersion: 1, stateSchema: itemsSchema, init: () => [],
  apply: (state, event: SessionEvent | PluginRecord) =>
    event.type === eventName ? recordSchema.parse(event.data).items : state,
  wire: { viewSchema: itemsSchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiPanelActivities', Item[]>;

export function syncPanelActivities(view: { session: Session; panelKey?: string }, items: Item[] = []) {
  const key = items.length ? JSON.stringify(items) : undefined;
  if (view.panelKey === key) return;
  appendPluginRecord(view.session, eventName, { items });
  view.panelKey = key;
}

function timestamp(value?: string) {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) ? at : null;
}

function singleLine(text: string | undefined, limit: number) {
  if (typeof text !== 'string') return;
  const compact = text.replace(/\s+/gu, ' ').trim();
  return compact.length > limit ? compact.slice(0, limit - 1) + '…' : compact || undefined;
}

// Only derive a short command name from known display fields. Never project shell
// arguments, scripts, environment assignments, or tool output into the panel.
function commandTitle(record: RecordSource, job: BackgroundTask) {
  if (job.taskType !== 'local_bash' || !job.toolUseId) return;
  const linked = record.activity?.filter(row => row.id === job.toolUseId);
  if (linked?.length !== 1 || !['Bash', 'PowerShell'].includes(linked[0].tool)) return;
  const args = linked[0].displayArgs;
  const command = args && 'command' in args ? args.command : undefined;
  if (typeof command !== 'string') return;
  const [binary, subcommand, script] = command.trim().split(/\s+/u, 3);
  const word = /^[\w][\w.:-]{0,40}$/u;
  if (!word.test(binary)) return;
  if (/^(?:npm|pnpm|yarn|bun)$/iu.test(binary) && word.test(subcommand ?? '')) {
    return [binary, subcommand, subcommand === 'run' && word.test(script ?? '') ? script : ''].join(' ').trim();
  }
  return binary;
}

function represented(job: BackgroundTask, agents: readonly Agent[], jobs: readonly BackgroundTask[]) {
  if (job.taskType !== 'local_agent') return false;
  if (agents.some(row => row.runId === job.runId)) return true;
  if (!job.toolUseId) return false;
  const linked = agents.filter(row => row.toolUseId === job.toolUseId);
  return linked.length === 1 && !linked[0].runId
    && jobs.filter(row => row.taskType === 'local_agent' && row.toolUseId === job.toolUseId).length === 1;
}

// Use the last started turn, not the most recently touched record. An old service
// can finish after its owning chat turn, and queued messages have not started yet.
function turnStart(records: readonly RecordSource[]) {
  let latest = -Infinity;
  for (const record of records) {
    if (record.status === 'queued' || record.queueRemoved) continue;
    const admitted = record.chatInputs?.findLast(row => row.state === 'accepted' && !row.steered);
    const at = timestamp(admitted?.admittedAt ?? admitted?.at ?? record.attemptCreatedAt ?? record.createdAt);
    if (at !== null) latest = Math.max(latest, at);
  }
  return latest;
}

export function panelActivities(records: readonly RecordSource[]): Item[] {
  const since = turnStart(records);
  const active: Item[] = [];
  const settled: Item[] = [];
  const background: Item[] = [];
  for (const record of records) {
    if (record.queueRemoved || record.status === 'queued') continue;
    const agents = record.subagents ?? [];
    for (const row of agents) {
      const state = row.state === 'running' && record.status !== 'running' ? 'interrupted' : row.state;
      const live = state === 'running';
      const time = timestamp(live ? row.at : row.finishedAt);
      if (!live && (time ?? timestamp(row.at) ?? -Infinity) < since) continue;
      const parent = row.parentId && agents.find(candidate => candidate.agentId === row.parentId);
      const label = singleLine(row.label ?? row.agentType, 120);
      const parentLabel = parent && singleLine(parent.label ?? parent.agentType, 120);
      const tool = singleLine((live && row.activeTool) || row.lastTool, 80);
      const summary = singleLine(row.summary, 300);
      (live ? active : settled).push({
        kind: 'subagent', id: row.id, state, time, ...(label && { label }), ...(parentLabel && { parentLabel }),
        ...(tool && { tool }), ...(row.toolCount !== undefined && { toolCount: row.toolCount }),
        ...(live && row.phase && { phase: row.phase }), ...(summary && { summary }),
      });
    }
    const jobs = record.backgroundTasks ?? [];
    for (const job of jobs) {
      if (!job.taskId || !job.runId || !job.taskType) continue;
      const state = job.status === 'running' && record.status !== 'running' ? 'interrupted' : job.status;
      const live = state === 'running' || state === 'ready';
      const time = state === 'ready' ? null : timestamp(live ? job.startedAt : job.updatedAt);
      if (!live && (time ?? timestamp(job.startedAt) ?? -Infinity) < since) continue;
      if (represented(job, agents, jobs)) continue;
      const label = commandTitle(record, job);
      const address = job.taskType === 'local_service' && job.address && /^127\.0\.0\.1:\d{1,5}$/u.test(job.address) ? job.address : undefined;
      (live ? active : background).push({
        kind: job.taskType, id: JSON.stringify([record.id, job.taskId, job.runId]), state, time,
        ...(label && { label }), ...(address && { address }),
      });
    }
  }
  const recent = (rows: Item[]) => rows.sort((a, b) => (b.time ?? 0) - (a.time ?? 0)).slice(0, 5);
  return [...active, ...recent(settled), ...recent(background)];
}
