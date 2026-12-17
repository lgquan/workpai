const types = new Set(['local_agent', 'local_bash', 'local_workflow', 'mcp_task', 'local_service']);
const states = new Set(['running', 'ready', 'completed', 'failed', 'stopped', 'interrupted']);
const id = value => typeof value === 'string' && /^[-\w.:]{1,256}$/u.test(value);

// One SDK task may have multiple runs. Keep both keys, including when a
// notification arrives after a replacement has started.
export function recordBackground(draft, owner, event) {
  const { taskId, runId, taskType, parentTaskId, toolUseId, status } = event;
  const task = draft.tasks.get(owner);
  if (!task || !id(taskId) || !id(runId) || !types.has(taskType) || !states.has(status)) return;
  const service = taskType === 'local_service';
  if ((service && owner !== runId) || (!service && status === 'ready')) return;
  const entries = task.backgroundTasks ??= [];
  let entry = entries.find(row => row.taskId === taskId && row.runId === runId);
  if (entry && (entry.taskType !== taskType || !['running', 'ready'].includes(entry.status))) return;
  if (task.status !== 'running' && !(service && entry?.status === 'ready' && ['stopped', 'failed'].includes(status))) return;
  if (entry?.status === 'ready' && status === 'running') return;
  const at = new Date().toISOString();
  if (!entry) {
    entry = { taskId, runId, taskType, startedAt: at };
    entries.push(entry);
  }
  if (id(parentTaskId)) entry.parentTaskId = parentTaskId;
  if (id(toolUseId)) entry.toolUseId = toolUseId;
  Object.assign(entry, { status, updatedAt: at });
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

export function interruptBackground(task, at, includeReady = false) {
  for (const row of task.backgroundTasks ?? []) {
    if (row.status === 'running' || (includeReady && row.status === 'ready')) {
      Object.assign(row, { status: 'interrupted', updatedAt: at });
    }
  }
}
