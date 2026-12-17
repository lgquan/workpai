import { randomUUID } from 'node:crypto';

// These are observation windows. Only the execution owner can end a run.
const minute = 60_000;
const repeatWindow = 5 * minute;
const repeatLabels = { write: '文件写入', test: '测试命令', build: '构建或检查命令' };
const prompts = {
  model: '模型长时间没有新输出。可以继续等待，或停止后检查连接与模型设置。',
  tool: '工具长时间没有报告新进展。请查看工具状态，确认后再决定是否停止。',
  child: '有子任务长时间没有报告新进展。请展开子任务查看。',
  compacting: '上下文压缩长时间没有进展。请查看当前会话。',
  worker: '当前执行长时间没有新进展。请查看会话，确认是否需要停止或继续等待。',
};

export const reviewInterval = 15_000;
export function waitingForAction(phase) {
  return ['approval', 'question', 'waiting-workspace-write', 'stopping', 'queued'].includes(phase);
}

export function createRunHealth(onChange) {
  let lastCheck = Date.now();
  let lastActivity = lastCheck;
  let observedSince = lastCheck;
  let suspect;
  let alert;
  const tools = new Map();
  const failures = new Map();
  const starts = new Map();

  function updateRepeatedFailure(outcome) {
    const incident = [...failures.values()].find(row => row.alert)?.alert;
    if (incident) {
      suspect = undefined;
      setAlert(incident);
    } else if (alert?.code === 'repeat') setAlert(undefined, outcome);
  }

  function resetFailures(reason = 'reset') {
    failures.clear();
    starts.clear();
    updateRepeatedFailure(reason);
  }

  function finishAttempt(id, { agentId, attempt } = {}) {
    const previous = failures.get(agentId);
    const priorAtStart = starts.get(id);
    starts.delete(id);
    if (!attempt || previous?.id === id) return;
    if (!attempt.failure) {
      failures.delete(agentId);
    } else {
      const now = Date.now();
      const same = previous?.failure === attempt.failure && now >= previous.at && now - previous.at < repeatWindow;
      // Simultaneous invocations never had a chance to learn from each other.
      if (same && priorAtStart !== previous.id) return;
      const row = { id, failure: attempt.failure, at: now, count: same ? previous.count + 1 : 1 };
      if (row.count >= 3) {
        row.alert = previous.alert ?? { code: 'repeat', alertId: randomUUID(), kind: attempt.kind,
          message: repeatLabels[attempt.kind] + '连续至少三次遇到相同错误。请查看会话，确认是否需要调整做法。' };
      }
      failures.set(agentId, row);
      if (failures.size > 64) failures.delete(failures.keys().next().value);
    }
    updateRepeatedFailure(attempt.failure ? 'changed' : 'tool-settled');
  }

  function setAlert(next, outcome) {
    if (alert === next) return;
    const incident = next ?? alert;
    alert = next;
    onChange?.(alert?.code, incident, outcome);
  }

  function activity(toolId) {
    lastActivity = Date.now();
    if (toolId) {
      tools.set(toolId, lastActivity);
      if (tools.size > 512) tools.delete(tools.keys().next().value);
    }
    if (suspect && (!suspect.toolId || suspect.toolId === toolId) && !suspect.childId) {
      suspect = undefined;
      setAlert(undefined);
    }
  }

  function overdue(task, phase, execution, now) {
    const background = task.backgroundTasks?.filter(row => row.status === 'running') ?? [];
    for (const row of background) {
      const key = row.toolUseId ?? row.taskId;
      if (now - Math.max(observedSince, tools.get(key) ?? Date.parse(row.updatedAt)) >= 10 * minute) {
        return { code: 'tool', toolId: key };
      }
    }
    const children = task.subagents?.filter(child => child.state === 'running') ?? [];
    for (const child of children) {
      const at = Date.parse(child.lastActivityAt ?? child.at);
      if (now - Math.max(observedSince, at) >= 10 * minute) return { code: 'child', childId: child.id };
    }
    for (const entry of task.activity ?? []) {
      if (entry.state !== 'running' || children.some(child => child.toolUseId === entry.id)) continue;
      const at = tools.get(entry.id) ?? Date.parse(entry.updatedAt);
      if (now - Math.max(observedSince, at) >= 10 * minute) return { code: 'tool', toolId: entry.id };
    }
    if (children.length || background.length || phase === 'tool') return;
    const code = execution?.stage === 'compacting' ? 'compacting' : phase === 'model' ? 'model' : 'worker';
    const retryAt = Date.parse(execution?.retryAt) || 0;
    const idle = now - Math.max(lastActivity, observedSince, retryAt);
    if (idle >= (code === 'worker' ? 5 : 10) * minute) return { code };
  }

  function review(task, phase, execution) {
    const now = Date.now();
    const elapsed = now - lastCheck;
    lastCheck = now;
    const waiting = waitingForAction(phase);
    // A suspended computer or clock change must not age every run into an alert.
    if (waiting || elapsed < 0 || elapsed > 3 * reviewInterval) {
      observedSince = now;
      resetFailures();
    }
    if (alert?.code === 'repeat') {
      for (const [agent, row] of failures) if (now - row.at >= repeatWindow) failures.delete(agent);
      updateRepeatedFailure('expired');
      if (alert) return alert;
    }
    const next = waiting ? undefined : overdue(task, phase, execution, now);
    if (!next || next.code !== suspect?.code || next.toolId !== suspect.toolId || next.childId !== suspect.childId) {
      suspect = next;
      setAlert(undefined);
    } else if (!alert) {
      setAlert({ code: next.code, alertId: randomUUID(), message: prompts[next.code] });
    }
    return alert;
  }

  return {
    review, activity, resetFailures,
    beginTool(id, agentId) {
      activity(id);
      starts.set(id, failures.get(agentId)?.id);
      if (starts.size > 512) starts.delete(starts.keys().next().value);
    },
    finishTool(id, event) {
      activity(id);
      tools.delete(id);
      finishAttempt(id, event);
    },
    get alert() { return alert; },
  };
}
