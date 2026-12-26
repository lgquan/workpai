import { randomUUID } from 'node:crypto';
import { interruptBackground, recordBackground, type WorkerBackgroundEvent } from './background-state.js';
import { displaySkillReferences } from './external-skills.js';
import { interruptWorkerSubagents, type WorkerProgressTask } from './worker-progress.js';
import { projectWorkerId, projectWorkerName } from './worker-session.js';
import { measuredWorkerToolTime } from './performance.js';
import { boundedText, taskTitle } from './service-values.js';
import { eligibleForFollowUp, waitingFollowUp } from './worker-scheduler.js';
import { getTask, type Task, type ActivityRecord, type TaskOutcome, type Member, type Registry,
  type Transaction, type Draft, type ServiceState } from './service-task.js';

type Recipient = Pick<Member, 'conversationId' | 'workerId'>;
type Receipt = { type: 'completed'; runId: string; messageId: string };
type Listener = (conversationId: string, workerId: string, event?: Receipt) => unknown;
type Metric = NonNullable<Task['turnMetrics']>[number];
type Reply = { status: 'failed'; message?: string }
  | ({ status: 'completed'; text?: string; replyId: string; taskId?: string } & Pick<Metric, 'fileChanges' | 'presentedFiles'>);
type Update = { event?: Omit<ActivityRecord, 'startedAt' | 'updatedAt'>; delegatedOutcome?: Pick<TaskOutcome, 'status' | 'result' | 'error' | 'progress' | 'handoff'> };
interface DeliveryOptions {
  getState(): ServiceState;
  workspaceRegistry?: Registry;
  transaction: Transaction;
  projectExecutionSnapshot(draft: Draft, conversationId: string, workspace: string): {
    owner?: unknown; current?: unknown; draft?: { id: string }; history: { id: string }[];
  };
  prepareProjectDraft(draft: Draft, params: { conversationId: string; workspace: string; requestId?: string;
    input: { summary: string; criteria: string }; planningTaskId: string }): void;
}

const activityLimit = 20;

export function publicTask(task: Task) {
  const { workerId, workerName, id, followUp, status, progress, result, summary, error, conversationId, workspace,
    createdAt, attemptCreatedAt, updatedAt, sessionId, model, usage } = task;
  const first = task.chatInputs?.[0];
  const prompt = workerId === projectWorkerId && first?.fromProjectComposer
    ? displaySkillReferences(task.prompt, id => first.externalSkillNames?.[id]) : task.prompt;
  const projectStage = task.projectPlanning ? 'planning' : task.projectReview ? 'review'
    : task.projectExecutionId ? task.sourceEvidence ? 'rework' : 'development' : undefined;
  return {
    workerId, workerName: workerId === projectWorkerId ? projectWorkerName : workerName,
    id, prompt, followUp, status, progress, result, summary, error, conversationId, workspace,
    title: task.workerId === projectWorkerId ? task.projectTaskTitle || taskTitle(prompt, prompt) : task.title,
    ...(status === 'failed' && task.errorCode && { errorCode: task.errorCode }),
    ...(task.recovery && { recovery: { ...task.recovery } }),
    ...(!!task.verification && { verification: task.verification }),
    ...(task.backgroundTasks?.length && { backgroundTasks: structuredClone(task.backgroundTasks) }),
    ...(projectStage && { projectStage }),
    ...(task.workerId === projectWorkerId && { projectWorker: true, submissionId: task.submissionId }),
    createdAt, ...(attemptCreatedAt && { attemptCreatedAt }), updatedAt, usage,
    ...((task.replacementTaskId || task.sourceEvidence) && { sourceTaskId: task.replacementTaskId ?? task.sourceEvidence?.taskId }),
    ...(task.transferredToTaskId && { transferredToTaskId: task.transferredToTaskId }),
    ...(task.takeoverProgress && { takeoverFromTaskId: task.replacementTaskId }),
    ...(task.sourceRequests?.length && { sourceRequests: structuredClone(task.sourceRequests) }),
    ...(task.continuationTaskId && { continuationTaskId: task.continuationTaskId }),
    ...(status === 'completed' && task.handoff && { handoff: structuredClone(task.handoff) }),
    phase: task.phase ?? status, activity: (task.activity ?? []).map(({ resultPreview, resultImage, resultImages, resultImagesOnlySaved, displayArgs, ...activity }) => activity),
    tracked: task.tracked === true, model: model ? {
      provider: model.provider, model: model.model, label: model.label, providerLabel: model.providerLabel, protocol: model.protocol,
    } : undefined,
  };
}

export function queueReport(state: Pick<Draft, 'reports'>, task: Task) {
  if (task.origin === 'direct' || task.attemptKind === 'chat') return;
  const projection = task.routerSnapshot ?? task;
  const metric = task.turnMetrics?.findLast(item => item.inputIds.includes(task.attemptInputId));
  const id = randomUUID();
  task.reportId = id;
  state.reports.push({
    id, taskId: task.id, conversationId: task.conversationId, workerName: task.workerName, title: task.title,
    prompt: projection.followUp || projection.prompt, status: projection.status,
    result: projection.status === 'completed' ? projection.result : '', error: projection.error || '',
    ...(task.transferredToTaskId && { transferredToTaskId: task.transferredToTaskId }),
    ...(projection.status === 'completed' && projection.handoff && { handoff: projection.handoff }),
    ...(projection.status === 'completed' && metric?.fileChanges && { fileChanges: metric.fileChanges }),
    ...(projection.status === 'completed' && metric?.presentedFiles?.length && { presentedFiles: metric.presentedFiles }),
    ...(task.tracked && { tracked: true, submissionId: task.submissionId, ...(task.followUp && { continued: true }) }),
  });
}

export function finishActivities(task: TaskOutcome & Pick<WorkerProgressTask, 'subagents' | 'checklists'>, updatedAt: string) {
  interruptBackground(task, updatedAt);
  for (const activity of task.activity ?? []) {
    if (activity.state === 'running') Object.assign(activity, { state: 'interrupted', updatedAt });
  }
  interruptWorkerSubagents(task, updatedAt);
  for (const checklist of task.checklists ?? []) checklist.finishedAt ??= updatedAt;
  for (const entry of [...(task.fileApprovals ?? []), ...(task.userQuestions ?? [])]) {
    if (entry.status === 'pending') Object.assign(entry, { status: 'cancelled', decidedAt: updatedAt });
  }
}

export function finishInputs(task: Pick<Task, 'chatInputs'>, preserveFollowUps = false) {
  for (const input of task.chatInputs ?? []) {
    if (input.state === 'queued' && !(preserveFollowUps && waitingFollowUp(input))) input.state = 'not-delivered';
  }
}


export function createWorkerDelivery({ getState, transaction, projectExecutionSnapshot, prepareProjectDraft,
  workspaceRegistry }: DeliveryOptions) {
  const workerListeners = new Set<Listener>();
  const workerReplies = new Map<string, { resolve(reply: Reply): void }>();

  function publishWorker(record: Recipient, event?: Receipt) {
    for (const listener of workerListeners) void Promise.resolve()
      .then(() => listener(record.conversationId, record.workerId, event)).catch(() => {});
  }

  function publishWorkerReply(task: Recipient, ids: readonly string[], reply: Reply) {
    for (const id of ids) workerReplies.get(JSON.stringify([task.conversationId, task.workerId, id]))?.resolve(reply);
  }

  function finishWorkerReplies(task: Task) {
    if (workerReplies.size && eligibleForFollowUp.has(task.status)) {
      const stopped: Reply = { status: 'failed', message: task.error || 'Worker 已停止处理这条消息。' };
      if (task.workerId === projectWorkerId && task.status === 'completed') {
        const metric = task.turnMetrics?.findLast(item => item.inputIds.includes(task.attemptInputId));
        const reply: Reply = { status: 'completed', text: task.result, replyId: task.attemptInputId,
          ...(task.tracked === true && { taskId: task.id }),
          ...(metric?.fileChanges && { fileChanges: metric.fileChanges }),
          ...(metric?.presentedFiles?.length && { presentedFiles: metric.presentedFiles }) };
        publishWorkerReply(task, [task.attemptInputId], reply);
      } else publishWorkerReply(task, (task.chatInputs ?? []).map(input => input.id), stopped);
    }
  }

  async function saveBackground(owner: string, event: WorkerBackgroundEvent) {
    const task = await transaction(draft => recordBackground<Task>(draft, owner, event));
    if (task) publishWorker(task);
  }

  async function updateTask(id: string, fields: Partial<Task>, { event, delegatedOutcome }: Update = {}) {
    const task = await transaction(draft => {
      const task = getTask(draft, id);
      if (task.transferredToTaskId) return task;
      const updatedAt = new Date().toISOString();
      if (event) {
        task.activity ??= [];
        const activity = task.activity.find(row => row.id === event.id);
        if (event.state === 'running' && !activity) {
          const tool = boundedText(event.tool, 48);
          const target = boundedText(event.target, 240);
          const agentId = typeof event.agentId === 'string' && /^[-\w.:]{1,128}$/u.test(event.agentId) ? event.agentId : undefined;
          task.activity.push({ id: event.id, tool, ...(target && { target }), ...(agentId && { agentId }),
            ...(event.displayArgs && { displayArgs: event.displayArgs }),
            ...(event.assistantId && { assistantId: event.assistantId }),
            state: 'running', startedAt: updatedAt, updatedAt });
          const hasImages = (row: ActivityRecord) => row.resultImage || row.resultImages?.length;
          if (task.activity.filter(row => !hasImages(row)).length > activityLimit) {
            const oldest = task.activity.findIndex(row => !hasImages(row) && row.state !== 'running');
            if (oldest !== -1) task.activity.splice(oldest, 1);
          }
          task.progress = `正在使用 ${tool}。`;
        } else if (activity?.state === 'running' && event.state !== 'running' && ['completed', 'failed', 'interrupted'].includes(event.state)) {
          task.toolDurationMs ??= measuredWorkerToolTime(task.activity);
          Object.assign(activity, { state: event.state, updatedAt });
          if (typeof event.resultPreview === 'string') activity.resultPreview = event.resultPreview;
          if (event.resultImages?.length) {
            activity.resultImages = event.resultImages;
            if (event.resultImagesOnlySaved) activity.resultImagesOnlySaved = true;
          }
          if (event.durationMs !== undefined && Number.isFinite(event.durationMs) && event.durationMs >= 0) activity.durationMs = event.durationMs;
          task.toolDurationMs += measuredWorkerToolTime([activity]);
          if (task.activity.at(-1) === activity) {
            const toolState = { completed: '已完成', failed: '失败', interrupted: '已中断' }[event.state];
            task.progress = `${activity.tool} ${toolState}。`;
          }
        }
      }
      Object.assign(task, fields, { updatedAt });
      if (fields.status && eligibleForFollowUp.has(fields.status)) {
        task.phase = fields.status;
        finishActivities(task, updatedAt);
        const primary = task.chatInputs?.find(input => input.id === task.attemptInputId);
        if (fields.status !== 'interrupted' && primary?.followUpRequestId && primary.state === 'queued') {
          primary.state = 'not-delivered';
        }
        finishInputs(task, fields.status !== 'cancelled');
        if (delegatedOutcome && task.origin !== 'direct' && task.attemptKind !== 'chat') {
          const snapshot = publicTask({ ...task, ...delegatedOutcome, phase: delegatedOutcome.status });
          finishActivities(snapshot, updatedAt);
          task.routerSnapshot = snapshot;
        }
        if (task.projectPlanning && fields.status === 'completed') {
          const snapshot = projectExecutionSnapshot(draft, task.conversationId, task.workspace);
          const { draftId, lastExecutionId } = task.projectPlanning;
          if (snapshot.owner || snapshot.current || workspaceRegistry?.archivedSessionIds?.includes(task.conversationId)
              || (snapshot.draft?.id ?? null) !== draftId || (snapshot.history[0]?.id ?? null) !== lastExecutionId) {
            task.progress = '项目状态已更新，方案保留在专家交付中。';
          } else {
            const plan = task.handoff?.projectPlan;
            if (!plan) throw new TypeError('项目规划任务缺少开工方案。');
            const { summary, criteria } = plan;
            prepareProjectDraft(draft, { conversationId: task.conversationId, workspace: task.workspace,
              requestId: task.submissionId, input: { summary, criteria: criteria.join('\n') }, planningTaskId: task.id });
            task.progress = '开工方案待确认。';
          }
        }
        queueReport(draft, task);
      }
      return task;
    });
    // Only the terminal commit produces a receipt, never a view refresh,
    // replayed history or an intermediate SDK step.
    const completed = task.workerId === projectWorkerId && fields.status === 'completed' && task.status === 'completed';
    publishWorker(task, completed ? {
      type: 'completed', runId: task.id,
      messageId: task.turnMetrics?.at(-1)?.assistantId ?? `result:${task.attemptInputId ?? task.id}`,
    } : undefined);
    if (fields.status && eligibleForFollowUp.has(fields.status)) {
      finishWorkerReplies(task);
    }
    return task;
  }

  return {
    workerReplies, publishWorker, publishWorkerReply, finishWorkerReplies, saveBackground, updateTask,
    pendingReports() {
      return structuredClone(getState().reports);
    },
    async acknowledgeReport(id: string, summary?: string) {
      await transaction(draft => {
        const index = draft.reports.findIndex(report => report.id === id);
        if (index === -1) return;
        const [report] = draft.reports.splice(index, 1);
        const task = draft.tasks.get(report.taskId);
        if (summary && task?.reportId === id) {
          const projection = task.routerSnapshot ?? task;
          if (projection.status === 'completed') projection.summary = summary;
        }
      });
    },
    onWorkerChanged(listener: Listener) {
      workerListeners.add(listener);
      return () => workerListeners.delete(listener);
    },
  };
}
