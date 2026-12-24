import { relative } from 'node:path';
import type { Task, TaskInput, Recovery } from './service-task.js';
import { projectWorkerId, type WorkerTaskStatus } from './worker-session.js';

export const eligibleForFollowUp: ReadonlySet<WorkerTaskStatus> = new Set([
  'completed', 'failed', 'cancelled', 'interrupted',
]);

export function waitingFollowUp(input: Pick<TaskInput, 'followUpRequestId' | 'state' | 'sentAt'>) {
  return Boolean(input.followUpRequestId && input.state === 'queued' && !input.sentAt);
}

type RunLocation = Pick<Task, 'workspace' | 'conversationId'>;
// In a shared workspace, only project chats in distinct conversations may overlap.
export function conflictsWithRun(task: RunLocation & { workerId: string }, runtime: RunLocation & { projectChat: boolean }) {
  if (relative(runtime.workspace, task.workspace) !== '') return false;
  return !runtime.projectChat || task.workerId !== projectWorkerId || runtime.conversationId === task.conversationId;
}

export function cancellationFields(now = new Date().toISOString()) {
  return { status: 'cancelled' as const, phase: 'cancelled', progress: '任务已取消。', updatedAt: now };
}

export function retryableInput(task: Task) {
  const input = task.chatInputs?.[0];
  return task.workerId === projectWorkerId && task.origin === 'direct' && input?.fromProjectComposer
    && task.chatInputs?.length === 1 && task.id === input.id && !input.resumeFrom && !input.manualCompact
    && !input.reviewedPlan && !input.replyGuidance && !task.activity?.length && !task.subagents?.length
    && !task.backgroundTasks?.length && !task.result && !task.fileApprovals?.length && !task.userQuestions?.length
    && !task.turnMetrics?.some(row => row.outcome === 'completed' || row.fileChanges || row.presentedFiles?.length);
}

export function pendingRecovery(task: Task, now = Date.now()): task is Task & { recovery: Recovery } {
  const recovery = task.recovery;
  if (!recovery) return false;
  const remaining = Date.parse(recovery.retryAt) - now;
  return recovery.resumeFrom === task.id && recovery.attempt === 1 && !recovery.startedAt
    && remaining <= 10_000 && remaining >= -120_000 && Boolean(retryableInput(task));
}
