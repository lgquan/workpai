import { relative } from 'node:path';
import type { WorkerAccess } from './access.js';
import { WorkerError } from './errors.js';
import { permanentWorkers, uniqueAttachments, type createWorkerDelegation, type DelegationRequest } from './service-delegation.js';
import { finishInputs, queueReport } from './service-delivery.js';
import type { Draft, Scope, ServiceState, SourceRequest, Task, Transaction } from './service-task.js';
import type { createWorkerViews } from './service-views.js';
import type { WorkerViewDependencies } from './service-views-types.js';
import { pendingStatuses } from './worker-session.js';

type Views = ReturnType<typeof createWorkerViews>;
type Snapshot = NonNullable<ReturnType<WorkerViewDependencies['projectExecutionSnapshot']>>;
type StageOptions = Scope & Pick<DelegationRequest, 'resolveModel' | 'signal'>;
type StageAssignment = Pick<DelegationRequest, 'workerId' | 'projectStaffing' | 'submissionId' | 'prompt'
  | 'title' | 'sourceTaskId' | 'projectReview'> & { access: WorkerAccess };
type Dispatch = (assignment: StageAssignment, executionId: string) => Promise<Task>;
type Session = { conversationId: string; cwd: string; signal?: AbortSignal };
type PlanningRequest = Session & Pick<DelegationRequest, 'workerName' | 'modelSelection' | 'turn' | 'fileAttachments' | 'imageAttachments'>
  & { requestId: string; sourceRequests: SourceRequest[] };
type Plan = { summary: string; criteria: string };
type Mode = 'stepwise' | 'automatic';
type ProjectStep = 'development' | 'review' | 'acceptance' | 'retry' | 'running';
type ProjectAction = ({ action: 'start'; mode?: Mode; draftId?: string } & Plan)
  | ({ id: string; revision: number } & (
    | { action: 'pause' | 'end' | 'retry-automation' | 'develop' | 'review' }
    | { action: 'resume'; next?: ProjectStep }
    | { action: 'set-mode'; mode: Mode; next?: ProjectStep }
    | ({ action: 'revise' } & Plan)
    | { action: 'retry' | 'recheck' | 'rework' | 'accept'; evidence: string }
  ));
type UpdateRequest = Session & Pick<DelegationRequest, 'resolveModel'> & {
  input: ProjectAction;
  isArchived?(conversationId: string): boolean;
};

interface ProjectExecutionDependencies {
  getState(): ServiceState;
  transaction: Transaction;
  requireOpen(): void;
  requireUnarchived(conversationId: string): void;
  usableWorkspace(cwd: string): Promise<string>;
  workspaceForRoster: Views['workspaceForRoster'];
  builtinWorkerIds: ReadonlySet<string>;
  resolveProjectModel?: DelegationRequest['resolveModel'];
  createDelegatedTask: ReturnType<typeof createWorkerDelegation>['createDelegatedTask'];
  projectExecutionSnapshot(state: ServiceState, conversationId: string, workspace: string): Snapshot;
  projectExecutionSnapshot(state: ServiceState, conversationId: string, workspace?: string): Snapshot | undefined;
  projectExecutionDetails(state: ServiceState, conversationId: string, workspace: string | undefined, id: string): {
    status: string; currentVersion: number; versions: { version: number; summary: string; planningTaskId?: string }[];
  };
  prepareProjectDraft(draft: Draft, params: Scope & { requestId: string; input: Plan }): void;
  applyProjectAction(draft: Draft, params: Scope & { input: ProjectAction; dispatch: Dispatch }): Promise<{
    task?: Task; cancel?: Task[];
  }>;
  running: ReadonlyMap<string, { controller: AbortController }>;
  startDrain(): void;
  publishWorker(task: Task): void;
  routerTaskView(task: Task): ReturnType<Views['routerTaskView']>;
  finishWorkerReplies(task: Task): void;
}

export function createProjectExecutionService(deps: ProjectExecutionDependencies) {
  const {
    getState, transaction, requireOpen, requireUnarchived, usableWorkspace, workspaceForRoster, builtinWorkerIds, resolveProjectModel,
    createDelegatedTask, projectExecutionSnapshot, projectExecutionDetails, prepareProjectDraft, applyProjectAction, running,
    startDrain, publishWorker, routerTaskView, finishWorkerReplies,
  } = deps;

  function dispatchProjectStage(draft: Draft, { conversationId, workspace, resolveModel = resolveProjectModel, signal }: StageOptions): Dispatch {
    return ({ workerId, access, ...assignment }, executionId) => createDelegatedTask(draft, {
      ...assignment, projectExecutionId: executionId, workerId, delegation: { access },
      workerName: draft.workers.find(worker => worker.id === workerId)?.name,
      conversationId, workspace, resolveModel, signal,
    });
  }

  function projectExecution(conversationId: string, cwd: string) {
    return projectExecutionSnapshot(getState(), conversationId, workspaceForRoster(cwd));
  }

  function readProjectExecutionDetails(conversationId: string, cwd: string, id: string) {
    return projectExecutionDetails(getState(), conversationId, workspaceForRoster(cwd), id);
  }

  async function requestProjectPlanning({
    conversationId, cwd, requestId, workerName, sourceRequests, fileAttachments, imageAttachments, modelSelection, turn, signal,
  }: PlanningRequest) {
    const task = await transaction(async draft => {
      requireOpen();
      requireUnarchived(conversationId);
      const workspace = await usableWorkspace(cwd);
      signal?.throwIfAborted();
      const [existing] = draft.tasks.select({ conversationId, submissionId: requestId });
      if (existing?.projectPlanning) return existing;
      if (existing) throw new WorkerError('这条消息已用于另一项任务。', 409);
      const snapshot = projectExecutionSnapshot(draft, conversationId, workspace);
      if (snapshot.owner || snapshot.current) throw new WorkerError('该工作区已有项目在推进，请在原项目推进面板处理。', 409);
      if (draft.tasks.select({ conversationId, workspace, statuses: [...pendingStatuses] }).some(row => row.projectPlanning
          && relative(row.workspace, workspace) === '' && pendingStatuses.has(row.status))) {
        throw new WorkerError('本会话已经在准备方案。请答复项目负责人的提问，或取消原任务后重新准备。', 409);
      }
      const worker = workerName && permanentWorkers(draft).find(row => row.name === workerName && !builtinWorkerIds.has(row.id));
      if (workerName && !worker) throw new WorkerError('找不到可担任项目负责人的专家。', 404);
      const projectPlanning = { draftId: snapshot.draft?.id ?? null, lastExecutionId: snapshot.history[0]?.id ?? null };
      return createDelegatedTask(draft, {
        conversationId, workspace, submissionId: requestId, modelSelection, resolveModel: resolveProjectModel, signal, turn,
        delegation: { access: 'read-only' }, projectPlanning, sourceRequests,
        fileAttachments: fileAttachments && uniqueAttachments(fileAttachments),
        imageAttachments: imageAttachments && uniqueAttachments(imageAttachments),
        ...(worker ? { workerName: worker.name, workerId: worker.id } : {
          projectStaffing: { stage: 'planning', focus: sourceRequests.map(request => request.text).join('\n').slice(0, 6000), excludedIds: [] },
        }),
        title: '准备项目方案',
        prompt: '作为本次项目负责人，依据用户原话、附件和工作区准备开工草稿。只做方案准备。影响范围、关键取舍或验收的疑问用 AskUserQuestion 与用户确认。方案包含交付范围、技术方案和已确认的约束，验收条件逐项可核验。完成后调用 mcp__workpai_handoff__submit，提交 projectPlan.summary 和 projectPlan.criteria，交由用户在开工窗口确认。',
      });
    });
    startDrain();
    publishWorker(task);
    return routerTaskView(task);
  }

  async function prepareProjectStart({ conversationId, cwd, requestId, input, signal }: Session & { requestId: string; input: Plan }) {
    return transaction(async draft => {
      requireOpen();
      requireUnarchived(conversationId);
      const workspace = await usableWorkspace(cwd);
      signal?.throwIfAborted();
      prepareProjectDraft(draft, { conversationId, workspace, requestId, input });
    });
  }

  async function updateProjectExecution({ conversationId, cwd, input, resolveModel, signal, isArchived }: UpdateRequest) {
    const outcome = await transaction(async draft => {
      requireOpen();
      signal?.throwIfAborted();
      if (isArchived?.(conversationId)) throw new WorkerError('请先恢复归档会话再推进项目。', 409);
      const workspace = await usableWorkspace(cwd);
      const outcome = await applyProjectAction(draft, {
        conversationId, workspace, input,
        dispatch: dispatchProjectStage(draft, { conversationId, workspace, resolveModel, signal }),
      });
      const queued: Task[] = [];
      const active: string[] = [];
      for (const task of outcome.cancel ?? []) {
        if (running.has(task.id)) {
          active.push(task.id);
        } else if (task.status === 'queued') {
          Object.assign(task, { status: 'cancelled', phase: 'cancelled', progress: '任务已取消。', updatedAt: new Date().toISOString() });
          finishInputs(task);
          queueReport(draft, task);
          queued.push(task);
        }
      }
      return { ...outcome, queued, active, workspace };
    }, ({ active }) => {
      for (const id of active) running.get(id)?.controller.abort();
    });
    for (const task of outcome.queued) {
      publishWorker(task);
      finishWorkerReplies(task);
    }
    startDrain();
    if (outcome.task) publishWorker(outcome.task);
    return projectExecutionSnapshot(getState(), conversationId, outcome.workspace);
  }

  return {
    dispatchProjectStage, projectExecution, projectExecutionDetails: readProjectExecutionDetails,
    requestProjectPlanning, prepareProjectStart, updateProjectExecution,
  };
}
