import type {
  PostToolUseHookInput, Query, SDKMessage, SDKMessageOrigin, SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { ClaudeWorkerError } from './errors.js';
import { mergeWorkerUsage, sdkTurnUsage, type UsageTotal, type WorkerUsage } from './usage.js';

const taskTypes = new Set(['local_agent', 'local_bash', 'local_workflow', 'mcp_task']);
const terminal = new Map([
  ['completed', 'completed'], ['failed', 'failed'], ['stopped', 'stopped'], ['killed', 'stopped'],
] as const);
const incomplete = () => new ClaudeWorkerError('后台任务的结束通知或最终回复未完整返回，请核对执行结果后再继续。');

type TaskType = 'local_agent' | 'local_bash' | 'local_workflow' | 'mcp_task';
type TaskStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export type BackgroundEvent = {
  type: 'background';
  taskId: string;
  runId: string;
  taskType: TaskType;
  status: TaskStatus;
  parentTaskId?: string;
  toolUseId?: string;
} | { type: 'watchdog-activity'; toolId?: string };
type Emit = (event: BackgroundEvent) => void | Promise<void>;

type TaskFrame = {
  task_id?: string;
  run_id?: string;
  task_type?: string;
  ambient?: boolean;
  skip_transcript?: boolean;
  parent_task_id?: string;
  tool_use_id?: string;
};
type Task = {
  taskId: string;
  runId: string;
  taskType: TaskType;
  parentTaskId?: string;
  toolUseId?: string;
  status?: TaskStatus;
  reportedTool?: string;
  reportedParent?: string;
  missing?: boolean;
  ended?: boolean;
  notified?: boolean;
  answered?: boolean;
};
type BackgroundMessage = Extract<SDKMessage, { type: 'system' }> & {
  subtype: string;
  task_id?: string;
  run_id?: string;
  task_type?: string;
  task?: unknown;
  tasks?: TaskFrame[];
  status?: string | null;
  is_backgrounded?: boolean;
  patch?: { is_backgrounded?: boolean; status?: string };
  reason?: string;
};
type WorkerResult = SDKResultMessage & {
  result?: string;
  user_message_uuid?: string;
  user_message_uuids?: string[];
  is_error?: boolean;
};
type ToolResult = Pick<PostToolUseHookInput, 'tool_name' | 'tool_use_id' | 'tool_response'>;
export type BackgroundRun = AsyncIterable<SDKMessage> & Pick<Query, 'stopTask'>;

function isSessionTask(origin: Extract<SDKMessageOrigin, { kind: 'task-notification' }> & { producer?: string }) {
  return !origin.subkind && (origin.producer === undefined || origin.producer === 'session-task');
}

export function createClaudeBackground(emit: Emit, notificationTimeoutMs = 30_000) {
  const tasks = new Map<string, Task>();
  const inputs = new Set<string>();
  const inline = new Set<string>();
  let usage: WorkerUsage | undefined;
  let modelRunning = false;
  let stopping: Promise<PromiseSettledResult<void>[]> | undefined;
  let failed = false;

  async function register(frame: TaskFrame) {
    const id = workerMessageId(frame.task_id);
    const runId = workerMessageId(frame.run_id);
    if (!id || !runId || frame.ambient || frame.skip_transcript) return;
    let task = tasks.get(id);
    if (task && runId < task.runId) return;
    if (!task || task.runId !== runId) {
      if (!taskTypes.has(frame.task_type ?? '')) return;
      if (task?.status === 'running') await publish(task, 'interrupted');
      task = { taskId: id, runId, taskType: frame.task_type as TaskType };
      tasks.set(id, task);
    }
    task.parentTaskId = workerMessageId(frame.parent_task_id) ?? task.parentTaskId;
    task.toolUseId = workerMessageId(frame.tool_use_id) ?? task.toolUseId;
    return task;
  }

  async function publish(task: Task, status: TaskStatus) {
    const { taskId, runId, taskType, parentTaskId, toolUseId } = task;
    if (task.status === status && task.reportedTool === toolUseId && task.reportedParent === parentTaskId) return;
    task.status = status;
    task.reportedTool = toolUseId;
    task.reportedParent = parentTaskId;
    await emit({ type: 'background', taskId, runId, taskType, status,
      ...(parentTaskId && { parentTaskId }), ...(toolUseId && { toolUseId }) });
  }

  async function observe(message: SDKMessage) {
    if (message.type === 'user' && 'isReplay' in message && message.isReplay && !message.parent_tool_use_id) {
      // The SDK fed this notification into the current turn, so its next result
      // also covers this run. Still require the terminal event and a final reply.
      const { origin } = message;
      if (origin?.kind === 'task-notification' && isSessionTask(origin) && origin.runId) {
        const task = [...tasks.values()].find(task => task.runId === origin.runId);
        if (task?.notified) task.answered = true;
      }
      return;
    }
    if (message.type !== 'system') return;
    const current = message as BackgroundMessage;
    if (current.subtype === 'status' && current.status === 'requesting' && !('parent_tool_use_id' in current)) {
      modelRunning = true;
    }
    if (current.subtype === 'background_tasks_changed') {
      const listed = new Set<Task>();
      for (const frame of current.tasks ?? []) {
        const task = await register(frame);
        if (!task || task.ended) continue;
        listed.add(task);
        await publish(task, 'running');
      }
      for (const task of tasks.values()) if (task.status === 'running') task.missing = !listed.has(task);
      return;
    }
    if (current.subtype === 'task_started') {
      const task = await register(current);
      if (!task || task.ended) return;
      if (current.is_backgrounded || current.task_type === 'local_workflow' || task.status === 'running') {
        await publish(task, 'running');
      }
      return;
    }
    const taskId = workerMessageId(current.task_id);
    const task = taskId ? tasks.get(taskId) : undefined;
    if (!task || task.runId !== current.run_id || task.notified) return;
    if (current.subtype === 'task_updated' && current.patch?.is_backgrounded && !task.ended) await publish(task, 'running');
    if (!task.status) return;
    if (current.subtype === 'task_progress' && !task.ended) await emit({ type: 'watchdog-activity', toolId: task.toolUseId });
    const notified = current.subtype === 'task_notification';
    const status = notified ? terminal.get(current.status as 'completed' | 'failed' | 'stopped' | 'killed')
      : current.subtype === 'task_updated' ? terminal.get(current.patch?.status as 'completed' | 'failed' | 'stopped' | 'killed') : undefined;
    if (!status) return;
    task.ended = true;
    task.notified = notified;
    if (current.reason === 'worker_restart') {
      await publish(task, 'interrupted');
      throw incomplete();
    }
    await publish(task, status);
    if (notified && status === 'stopped' && inputs.size && !modelRunning) throw incomplete();
  }

  function finishTool({ tool_name: name, tool_use_id: id, tool_response: response }: ToolResult) {
    const fields = response && typeof response === 'object' ? response : undefined;
    if ((['PowerShell', 'Bash'].includes(name) && response && !(fields && 'backgroundTaskId' in fields && fields.backgroundTaskId))
        || (['Agent', 'Task'].includes(name) && fields && 'status' in fields && fields.status === 'completed')) inline.add(id);
  }

  function result(message: WorkerResult): { message: WorkerResult; usage?: UsageTotal } | { ignored: true } | undefined {
    const complete = message.subtype === 'success' && !message.is_error;
    const background = [...tasks.values()].filter(task => task.status);
    const origin = message.origin;
    const notified = origin?.kind === 'task-notification';
    const source = notified ? background.find(task => task.runId === origin.runId) : undefined;
    if (notified && (!background.length || !isSessionTask(origin)
        || (origin.runId !== undefined && !source))) return { ignored: true };
    modelRunning = false;
    if (!background.length && !inputs.size) {
      tasks.clear();
      inline.clear();
      return { message };
    }
    for (const id of [...(message.user_message_uuids ?? []), message.user_message_uuid]) if (id) inputs.add(id);
    usage = mergeWorkerUsage(usage, sdkTurnUsage(message.usage, complete));
    if (source?.ended) source.answered = true;
    if (complete) {
      if (notified && !source?.ended) return undefined;
      if (background.some(task => !task.notified || (!tasks.get(task.parentTaskId ?? '')?.status && !task.answered
          && task.status !== 'stopped' && !inline.has(task.toolUseId ?? '')))) return undefined;
      if (!inputs.size || !message.result?.trim()) throw incomplete();
    }
    const combined = { message: { ...message, user_message_uuids: [...inputs] }, usage: usage as UsageTotal };
    inputs.clear();
    if (complete) tasks.clear();
    else failed = true;
    inline.clear();
    usage = undefined;
    return combined;
  }

  async function* messages(run: BackgroundRun) {
    const iterator = run[Symbol.asyncIterator]();
    while (true) {
      const awaitingReply = inputs.size && !modelRunning
        && ![...tasks.values()].some(task => task.status === 'running' && !task.missing);
      const item = awaitingReply ? await waitForNotification(iterator.next(), notificationTimeoutMs) : await iterator.next();
      if (item.done) break;
      yield item.value;
      if (failed) return;
    }
    if (inputs.size || [...tasks.values()].some(task => task.status === 'running')) throw incomplete();
  }

  function stop(run: BackgroundRun | undefined) {
    if (!run) return;
    const live = [...tasks.values()].filter(task => task.status === 'running');
    if (!live.length) return;
    stopping ??= Promise.allSettled(live.map(task => run.stopTask(task.taskId)));
    return stopping;
  }

  async function close(run: BackgroundRun | undefined) {
    const pending = stop(run);
    if (pending) await waitForNotification(pending, 1_500).catch(() => {});
    for (const task of tasks.values()) if (task.status === 'running') await publish(task, 'interrupted');
  }

  return { observe, finishTool, result, messages, stop, close };
}

async function waitForNotification<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(incomplete()), timeoutMs);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function workerMessageId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[-\w.:]{1,160}$/u.test(value) ? value : undefined;
}
