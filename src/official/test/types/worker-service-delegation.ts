import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment';
import { attemptReasoning, completedSourceEvidence, createWorkerDelegation, recoveryPrompt, sessionWorker,
  uniqueAttachments, workerRecords, type DelegationRequest, type WorkerDelegationDependencies } from '../../typed/worker/service-delegation.js';
import type { Draft, Task, Worker } from '../../typed/worker/service-task.js';
import type { createWorkerViews } from '../../typed/worker/service-views.js';

declare const deps: WorkerDelegationDependencies;
declare const views: ReturnType<typeof createWorkerViews>;
declare const draft: Draft;
declare const worker: Worker;
declare const task: Task;
declare const file: FileAttachmentRef;
const { createDelegatedTask, workerAccess } = createWorkerDelegation({
  ...deps, buildWorkerConfiguration: views.buildWorkerConfiguration,
});
const request: DelegationRequest = {
  conversationId: 'conversation', workspace: 'D:/workspace', submissionId: 'request', prompt: '核对当前交付',
  delegation: { access: 'read-only' }, projectStaffing: { stage: 'review', focus: '回归', excludedIds: ['author'] },
  fileAttachments: uniqueAttachments([file, file]), sourceRequests: [{ id: 'input', text: '核对当前交付' }],
};
const delegated: Promise<Task> = createDelegatedTask(draft, request);
void delegated;
void createDelegatedTask(draft, { ...request, workerId: 'reviewer', workerName: '复核人', sourceTaskId: task.id });
// @ts-expect-error A project review is assigned to a supported project stage.
void createDelegatedTask(draft, { ...request, projectStaffing: { stage: 'accepted', focus: '回归', excludedIds: [] } });
// @ts-expect-error A temporary profile cannot override the read-only permission selected by the service.
void createDelegatedTask(draft, { ...request, temporaryWorker: { name: '临时', role: '测试', access: 'full-access' } });
// @ts-expect-error The assignment needs a stable submission identifier.
void createDelegatedTask(draft, { ...request, submissionId: 5 });
// @ts-expect-error A previous task's delivery is not an original user request.
void createDelegatedTask(draft, { ...request, sourceRequests: [completedSourceEvidence(task)] });

const records: Task[] = workerRecords(draft, task.conversationId, worker.id, task.workspace);
const override = { access: workerAccess(draft, task, worker), reasoningModel: task.model, reasoningEffort: 'high' };
attemptReasoning(sessionWorker(worker, override), records.at(-1)?.model);
// @ts-expect-error Unknown permission levels cannot authorize a session.
sessionWorker(worker, { access: 'admin' });
// @ts-expect-error A previous attempt needs a concrete input list to build a recovery prompt.
recoveryPrompt([task], []);
