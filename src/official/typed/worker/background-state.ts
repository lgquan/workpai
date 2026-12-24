import type { BackgroundEvent } from './claude-background.js';
import type { LocalServiceEvent } from './claude-services.js';
import type { WorkerTaskStatus } from './worker-session.js';

type SdkBackgroundEvent = Extract<BackgroundEvent, { type: 'background' }>;
export type WorkerBackgroundEvent = SdkBackgroundEvent
  | (LocalServiceEvent & Pick<SdkBackgroundEvent, 'parentTaskId' | 'toolUseId'>);
export interface BackgroundTask {
  taskId: string;
  runId: string;
  taskType: WorkerBackgroundEvent['taskType'];
  status: WorkerBackgroundEvent['status'];
  startedAt: string;
  updatedAt: string;
  parentTaskId?: string;
  toolUseId?: string;
  address?: string;
}
export interface BackgroundOwner {
  status: WorkerTaskStatus;
  backgroundTasks?: BackgroundTask[];
}
export interface BackgroundDraft<T extends BackgroundOwner = BackgroundOwner> {
  tasks: { get(id: string): T | undefined };
  activeServiceRuns?: string[];
}

const types = new Set<BackgroundTask['taskType']>(['local_agent', 'local_bash', 'local_workflow', 'mcp_task', 'local_service']);
const states = new Set<BackgroundTask['status']>(['running', 'ready', 'completed', 'failed', 'stopped', 'interrupted']);
const id = (value: unknown): value is string => typeof value === 'string' && /^[-\w.:]{1,256}$/u.test(value);

// One SDK task may have multiple runs. Keep both keys, including when a
// notification arrives after a replacement has started.
export function recordBackground<T extends BackgroundOwner>(
  draft: BackgroundDraft<T>, owner: string, event: WorkerBackgroundEvent,
): T | undefined {
  const { taskId, runId, taskType, parentTaskId, toolUseId } = event;
  const status = event.status;
  const task = draft.tasks.get(owner);
  if (!task || !id(taskId) || !id(runId) || !types.has(taskType) || !states.has(status)) return;
  const service = taskType === 'local_service';
  if ((service && owner !== runId) || (!service && status === 'ready')) return;
  const entries: BackgroundTask[] = task.backgroundTasks ??= [];
  let entry = entries.find(row => row.taskId === taskId && row.runId === runId);
  if (entry && (entry.taskType !== taskType || !['running', 'ready'].includes(entry.status))) return;
  if (task.status !== 'running' && !(service && entry?.status === 'ready' && ['stopped', 'failed'].includes(status))) return;
  if (entry?.status === 'ready' && status === 'running') return;
  const at = new Date().toISOString();
  const update = {
    ...(id(parentTaskId) && { parentTaskId }),
    ...(id(toolUseId) && { toolUseId }),
    status, updatedAt: at,
  };
  if (entry) Object.assign(entry, update);
  else {
    entry = { taskId, runId, taskType, startedAt: at, ...update };
    entries.push(entry);
  }
  if (service) {
    if (/^127\.0\.0\.1:\d{1,5}$/u.test(event.description)) entry.address = event.description;
    // Index only ready services. Their parent can already be closed at boot.
    const live = new Set(draft.activeServiceRuns);
    if (entries.some(row => row.status === 'ready')) live.add(owner);
    else live.delete(owner);
    if (live.size) draft.activeServiceRuns = [...live];
    else delete draft.activeServiceRuns;
  }
  return task;
}

export function interruptBackground(task: Pick<BackgroundOwner, 'backgroundTasks'>, at: string, includeReady = false) {
  for (const row of task.backgroundTasks ?? []) {
    if (row.status === 'running' || (includeReady && row.status === 'ready')) {
      Object.assign(row, { status: 'interrupted', updatedAt: at });
    }
  }
}
