import { ClaudeWorkerError } from './errors.mjs';
import { mergeWorkerUsage, sdkTurnUsage, workerMessageId } from './usage.mjs';

const taskTypes = new Set(['local_agent', 'local_bash', 'local_workflow', 'mcp_task']);
const terminal = new Map([['completed', 'completed'], ['failed', 'failed'], ['stopped', 'stopped'], ['killed', 'stopped']]);
const incomplete = () => new ClaudeWorkerError('后台任务的结束通知或最终回复未完整返回，请核对执行结果后再继续。');

// SDK task events describe the work. A separate model result, sometimes much
// later, answers the original input. Only that reply can settle the host turn.
export function createClaudeBackground(emit, notificationTimeoutMs = 30_000) {
  const tasks = new Map();
  const inputs = new Set();
  const inline = new Set();
  let usage;
  let modelRunning = false;
  let stopping;
  let failed = false;

  async function register(frame) {
    const id = workerMessageId(frame.task_id);
    const runId = workerMessageId(frame.run_id);
    if (!id || !runId || frame.ambient || frame.skip_transcript) return;
    let task = tasks.get(id);
    if (task && runId < task.runId) return;
    if (!task || task.runId !== runId) {
      if (!taskTypes.has(frame.task_type)) return;
      if (task?.status === 'running') await publish(task, 'interrupted');
      task = { taskId: id, runId, taskType: frame.task_type };
      tasks.set(id, task);
    }
    task.parentTaskId = workerMessageId(frame.parent_task_id) ?? task.parentTaskId;
    task.toolUseId = workerMessageId(frame.tool_use_id) ?? task.toolUseId;
    return task;
  }

  async function publish(task, status) {
    const { taskId, runId, taskType, parentTaskId, toolUseId } = task;
    if (task.status === status && task.reportedTool === toolUseId && task.reportedParent === parentTaskId) return;
    task.status = status;
    task.reportedTool = toolUseId;
    task.reportedParent = parentTaskId;
    await emit({ type: 'background', taskId, runId, taskType, status,
      ...(parentTaskId && { parentTaskId }), ...(toolUseId && { toolUseId }) });
  }

  async function observe(message) {
    if (message.type !== 'system') return;
    if (message.subtype === 'status' && message.status === 'requesting' && !message.parent_tool_use_id) {
      modelRunning = true;
    }
    if (message.subtype === 'background_tasks_changed') {
      // A level change can precede either bookend. Absence starts a bounded
      // wait for missing evidence, never a synthetic success.
      const listed = new Set();
      for (const frame of message.tasks) {
        const task = await register(frame);
        if (!task || task.ended) continue;
        listed.add(task);
        await publish(task, 'running');
      }
      for (const task of tasks.values()) {
        if (task.status === 'running') task.missing = !listed.has(task);
      }
      return;
    }
    if (message.subtype === 'task_started') {
      const task = await register(message);
      if (!task || task.ended) return;
      if (message.is_backgrounded || message.task_type === 'local_workflow' || task.status === 'running') {
        await publish(task, 'running');
      }
      return;
    }
    const task = tasks.get(message.task_id);
    if (!task || task.runId !== message.run_id || task.notified) return;
    if (message.subtype === 'task_updated' && message.patch?.is_backgrounded && !task.ended) {
      await publish(task, 'running');
    }
    if (!task.status) return;
    if (message.subtype === 'task_progress' && !task.ended) {
      await emit({ type: 'watchdog-activity', toolId: task.toolUseId });
    }
    const notified = message.subtype === 'task_notification';
    const status = notified ? terminal.get(message.status)
      : message.subtype === 'task_updated' && terminal.get(message.patch?.status);
    if (!status) return;
    task.ended = true;
    task.notified = notified;
    if (message.reason === 'worker_restart') {
      await publish(task, 'interrupted');
      throw incomplete();
    }
    await publish(task, status);
    // An external stop has no guaranteed summary turn. Never fall back to
    // "started" if the SDK already returned the parent's preliminary answer.
    if (notified && status === 'stopped' && inputs.size && !modelRunning) throw incomplete();
  }

  function finishTool({ tool_name: name, tool_use_id: id, tool_response: response }) {
    // A foreground shell/agent can finish during a move to the background.
    // Its regular tool_result already contains the answer in that case.
    if ((['PowerShell', 'Bash'].includes(name) && response && !response.backgroundTaskId)
        || (['Agent', 'Task'].includes(name) && response?.status === 'completed')) inline.add(id);
  }

  function result(message) {
    const complete = message.subtype === 'success' && !message.is_error;
    const background = [...tasks.values()].filter(task => task.status);
    const origin = message.origin;
    const notified = origin?.kind === 'task-notification';
    const source = notified && background.find(task => task.runId === origin.runId);
    // The CLI may supply a producer beyond the published SDK type. Reject
    // unrelated deliveries before associating inputs, failures or usage.
    if (notified && (!background.length || origin.subkind || (origin.producer && origin.producer !== 'session-task')
        || (origin.runId !== undefined && !source))) return { ignored: true };
    modelRunning = false;
    if (!background.length && !inputs.size) {
      tasks.clear();
      inline.clear();
      return { message };
    }
    for (const id of [...(message.user_message_uuids ?? []), message.user_message_uuid]) {
      if (id) inputs.add(id);
    }
    usage = mergeWorkerUsage(usage, sdkTurnUsage(message.usage, complete));
    if (source?.ended) source.answered = true;
    if (complete) {
      // Monitor lines also produce results but have no runId. Multiple tasks
      // finishing together can produce empty acknowledgments before one reply.
      if (notified && !source?.ended) return;
      if (background.some(task => !task.notified || (!tasks.get(task.parentTaskId)?.status && !task.answered
          && task.status !== 'stopped' && !inline.has(task.toolUseId)))) return;
      if (!inputs.size || !message.result?.trim()) throw incomplete();
    }
    const combined = { message: { ...message, user_message_uuids: [...inputs] }, usage };
    inputs.clear();
    if (complete) tasks.clear();
    else failed = true;
    inline.clear();
    usage = undefined;
    return combined;
  }

  async function* messages(run) {
    const iterator = run[Symbol.asyncIterator]();
    while (true) {
      const awaitingReply = inputs.size && !modelRunning
        && ![...tasks.values()].some(task => task.status === 'running' && !task.missing);
      const item = awaitingReply
        ? await waitForNotification(iterator.next(), notificationTimeoutMs) : await iterator.next();
      if (item.done) break;
      yield item.value;
      if (failed) return;
    }
    if (inputs.size || [...tasks.values()].some(task => task.status === 'running')) throw incomplete();
  }

  function stop(run) {
    if (!run) return;
    const live = [...tasks.values()].filter(task => task.status === 'running');
    if (!live.length) return;
    stopping ??= Promise.allSettled(live.map(task => run.stopTask(task.taskId)));
    return stopping;
  }

  async function close(run) {
    const pending = stop(run);
    if (pending) await waitForNotification(pending, 1500).catch(() => {});
    for (const task of tasks.values()) {
      if (task.status === 'running') await publish(task, 'interrupted');
    }
  }

  return { observe, finishTool, result, messages, stop, close };
}

async function waitForNotification(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(incomplete()), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
