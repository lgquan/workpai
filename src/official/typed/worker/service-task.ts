import type { ChatInputMessage } from './chat-input.js';
import type { WorkerAccess } from './access.js';
import type { WorkerHistoryRecord, WorkerTurnMetric } from './worker-history.js';
import type { WorkerSessionRecord } from './worker-session.js';
import type { WorkerProgressTask } from './worker-progress.js';
import type { BackgroundTask } from './background-state.js';
import type { WorkerModelSelection, WorkerModelBinding } from './models.js';
import type { ClaudeFileChanges } from './claude-tool-activity.js';
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { WorkerUsage } from './usage.js';
import type { bindHandoff } from './handoff.js';
import type { TaskScope } from './worker-state.js';
import { WorkerError } from './errors.js';
import { trackedTask } from './worker-session.js';

export type Selection = WorkerModelSelection & { reasoningEffort?: string };
export type Scope = { conversationId: string; workspace: string };
export type Worker = {
  id: string; name: string; role: string; prompt: string; skills: string[];
  access: WorkerAccess; model?: WorkerModelSelection | null; tags?: string[]; description?: string;
  temporaryScope?: Scope & { muteSaveReminder?: boolean }; knowledgeLibraryIds?: string[];
};
export type Override = { access?: WorkerAccess; model?: WorkerModelSelection | null;
  reasoningModel?: WorkerModelBinding; reasoningEffort?: string };
export type Member = { conversationId: string; workerId: string; workerName: string };
export type SourceRequest = { id: string; text: string };
type Handoff = NonNullable<ReturnType<ReturnType<typeof bindHandoff>['parseWorkerHandoff']>>;
export type Recovery = { attempt: 1; attemptId: string; workspaceId: string; directory: string; access: WorkerAccess;
  resumeFrom: string; retryAt: string; startedAt?: string };
export type TaskInput = ChatInputMessage & NonNullable<WorkerHistoryRecord['chatInputs']>[number] & {
  followUpRequestId?: string; sentAt?: string; reviewedPlan?: { markdown: string }; planModeId?: string;
};
type Approval = { status: 'pending' | 'allowed' | 'denied' | 'cancelled'; decidedAt?: string };
type Response = { status: 'pending' | 'answered' | 'cancelled'; decidedAt?: string };
type Metric = WorkerTurnMetric & { fileChanges?: ClaudeFileChanges; presentedFiles?: readonly FileAttachmentRef[] };
type Activity = NonNullable<WorkerHistoryRecord['activity']>[number];
export type ActivityRecord = Omit<Activity, 'startedAt' | 'updatedAt'> & { startedAt: string; updatedAt: string };
export interface TaskOutcome {
  prompt: string; followUp?: string; result?: string; error?: string; summary?: string; handoff?: Handoff;
  status: WorkerSessionRecord['status']; phase?: string; progress?: string;
  backgroundTasks?: BackgroundTask[]; activity?: Partial<ActivityRecord>[];
  fileApprovals?: Approval[]; userQuestions?: Response[];
}
export interface Task extends Omit<WorkerSessionRecord, 'workerId' | 'chatInputs' | 'status' | 'model'>,
    Member, TaskOutcome, WorkerProgressTask {
  workspace: string; prompt: string; title?: string; projectTaskTitle?: string; submissionId?: string;
  model: WorkerModelBinding; config: Pick<Worker, 'prompt' | 'skills' | 'access'>;
  chatInputs?: TaskInput[]; attemptInputId: string; attemptConversationId?: string;
  phase?: string; activity?: ActivityRecord[]; toolDurationMs?: number; errorCode?: string;
  turnMetrics?: Metric[]; routerSnapshot?: TaskOutcome & { title?: string };
  projectPlanning?: { draftId: string | null; lastExecutionId: string | null };
  projectReview?: boolean; projectExecutionId?: string; analysisOnly?: boolean;
  recovery?: Recovery; workerInitialAccess?: WorkerAccess; initialAccess?: WorkerAccess; delegatedAccess?: WorkerAccess;
  followModel?: boolean; reasoningEffort?: string; reportId?: string; replacementTaskId?: string;
  transferredToTaskId?: string; continuationTaskId?: string; verification?: unknown;
  sourceEvidence?: { taskId: string; assignment?: unknown }; sourceRequests?: SourceRequest[];
  fileAttachments?: readonly FileAttachmentRef[]; imageAttachments?: readonly ImageAttachmentRef[];
  takeoverProgress?: { progress: string; tools: { tool: string; state: ActivityRecord['state'] }[] };
  usage?: WorkerUsage; temporaryAssignment?: boolean;
}
export interface Report {
  id: string; taskId: string; conversationId: string; workerName: string; prompt: string;
  kind?: 'task'; title?: string; submissionId?: string; status?: Task['status']; turn?: number;
  result?: string; error?: string;
}
export interface ProjectStage extends Scope {
  id: string; status: string; attempts: { taskId: string }[]; plans: { developerId: string }[];
}
export type Workspace = { id: string; path: string; sessionIds?: string[] };
export type Registry = { get(id: string): Workspace | undefined; archivedSessionIds?: readonly string[] };
export interface ServiceState {
  workers: Worker[]; reports: Report[]; members: Member[]; projectExecutions?: ProjectStage[];
  overrides: { workerId: string; conversationId: string; settings: Override }[];
  projectPermissions: Record<string, WorkerAccess>;
  projectPlans?: Record<string, { id: string; workspace: string }>;
  tasks: { select(scope?: TaskScope): Task[]; get(id: string | undefined): Task | undefined };
}
export type Draft = ServiceState & { tasks: { put(task: Task): void; remove(id: string): void } };
export type Transaction = <T>(change: (draft: Draft) => T | Promise<T>, committed?: (value: T) => void) => Promise<T>;

export function getTask(draft: ServiceState, id: string) {
  const task = draft.tasks.get(id);
  if (!task) throw new WorkerError('找不到该任务。', 404);
  return task;
}

export function getDelegatedTask(draft: ServiceState, id: string) {
  const task = getTask(draft, id);
  if (!trackedTask(task)) throw new WorkerError('找不到该任务。', 404);
  return task;
}
