import type { ClaudeProgressEvent } from '../../typed/worker/claude-progress.js';
import type { WorkerHistoryRecord, WorkerHistoryRow } from '../../typed/worker/worker-history.js';
import { groupSubagentProgress, interruptWorkerSubagents, latestWorkerChecklist, updateGroupChecklist,
  updateWorkerChecklist, updateWorkerSubagent, type WorkerProgressTask } from '../../typed/worker/worker-progress.js';

declare const event: ClaudeProgressEvent;
declare const history: readonly WorkerHistoryRecord[];
const task: WorkerProgressTask = { id: 'task' };
const scope = { sessionId: 'native', promptId: 'prompt', inputIds: ['prompt'], at: 'now', groupDispatch: true };
if (event.type === 'subagent') {
  const changed: boolean = updateWorkerSubagent(task, event, scope);
  const row: WorkerHistoryRow | undefined = task.subagents?.[0];
  void [changed, row];
  // @ts-expect-error Subagent updates cannot enter the checklist.
  updateWorkerChecklist(task, history, event, scope);
  // @ts-expect-error The originating prompt scopes the child across multiple runs.
  updateWorkerSubagent(task, event, { sessionId: 'native', inputIds: ['prompt'], at: 'now' });
  // @ts-expect-error Retry counts are numeric.
  updateWorkerSubagent(task, { ...event, retryAttempt: 'one' }, scope);
} else {
  updateWorkerChecklist(task, history, event, scope);
  updateGroupChecklist(task, event, scope.sessionId);
  // @ts-expect-error A checklist update has no child ID or running state.
  updateWorkerSubagent(task, event, scope);
  // @ts-expect-error The target native session is required for group checklist changes.
  updateGroupChecklist(task, event);
}
updateWorkerChecklist(task, [task], { type: 'checklist', operation: 'update', item: { id: 'item', status: 'deleted' } }, scope);
const latest = latestWorkerChecklist([...history, task], scope.sessionId);
const status: 'pending' | 'in_progress' | 'completed' | undefined = latest?.items[0].status;
const group = groupSubagentProgress({ ...task, activity: [{ id: 'tool', state: 'completed' }] }, scope.sessionId, scope.promptId);
const phase: 'waiting' | 'summarizing' | undefined = group?.phase;
interruptWorkerSubagents(task, scope.at);
void [status, phase];

// @ts-expect-error A stored snapshot cannot contain a deletion marker.
updateGroupChecklist(task, { type: 'checklist', operation: 'snapshot', items: [{ id: 'a', content: 'text', status: 'deleted' }] }, 'native');
// @ts-expect-error The task cancellation status is invalid for parent tools.
groupSubagentProgress({ ...task, activity: [{ id: 'tool', state: 'cancelled' }] }, 'native', 'prompt');
// @ts-expect-error History records are scoped by a string session ID.
latestWorkerChecklist(history, 1);
// @ts-expect-error Interrupted agents must store a string timestamp.
interruptWorkerSubagents(task, 1);
