import { conflictsWithRun, pendingRecovery, waitingFollowUp, cancellationFields } from '../../typed/worker/worker-scheduler.js';
import { createWorkerDelivery, finishInputs, queueReport } from '../../typed/worker/service-delivery.js';
import type { Task, Draft } from '../../typed/worker/service-task.js';

declare const task: Task;
declare const draft: Draft;
declare const delivery: ReturnType<typeof createWorkerDelivery>;
if (pendingRecovery(task)) Date.parse(task.recovery.retryAt);
conflictsWithRun(task, { workspace: 'C:/work', conversationId: 'chat', projectChat: true });
waitingFollowUp({ state: 'queued', followUpRequestId: 'next' });
finishInputs(task, true);
queueReport(draft, task);
delivery.updateTask(task.id, cancellationFields());
delivery.publishWorker(task, { type: 'completed', runId: task.id, messageId: 'm' });

// @ts-expect-error a retry must be associated with an existing task
pendingRecovery({ retryAt: 'now' });
// @ts-expect-error arbitration must distinguish project chats from ordinary workers
conflictsWithRun(task, { workspace: 'C:/work', conversationId: 'chat' });
// @ts-expect-error a task status is not a message state
waitingFollowUp({ state: 'running' });
// @ts-expect-error an invalid terminal state cannot be persisted
delivery.updateTask(task.id, { status: 'done' });
// @ts-expect-error completion receipts require a message identity
delivery.publishWorker(task, { type: 'completed', runId: task.id });
// @ts-expect-error the public snapshot is insufficient for reporting
queueReport(draft, { status: 'failed' });
