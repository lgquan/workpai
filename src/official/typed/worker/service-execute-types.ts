import type { UUID } from 'node:crypto';
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill';
import type { WorkerAccess } from './access.js';
import type { ChatInput } from './chat-input.js';
import type { WorkerImage } from './claude-inputs.js';
import type { createLocalServices } from './claude-services.js';
import type { ClaudeWorkerEvent, ClaudeWorkerOptions } from './claude-worker.js';
import type { ExecutionRuntime, RetryCandidate } from './execution-status.js';
import type { startWorkerGateway, WorkerGatewayOptions } from './gateway.js';
import type { StoredResponsesReplay } from './gateway-responses-replay.js';
import type { GatewayRequestSample } from './gateway-activity.js';
import type { bindHandoff } from './handoff.js';
import type { ResolvedWorkerModel } from './models.js';
import type { WorkerAdmissionDependencies } from './service-admission.js';
import type { WorkerInteractions } from './service-interactions.js';
import type { InteractionRuntime, InteractionState, InteractionTask, InteractionWindowCheck,
  WorkerInteractionDependencies } from './service-interactions-types.js';
import type { ServiceSkills, ServiceSkillState } from './service-skills.js';
import type { SourceRequest, Task } from './service-task.js';
import type { ProviderUsage, WorkerUsage } from './usage.js';
import type { AutoCompaction, completedReplies, TranscriptRow, WorkerHistoryOptions, WorkerHistoryRecord,
  WorkerHistoryRow, WorkerMessageRow, WorkerTurnMetric } from './worker-history.js';
import type { WorkerProgressTask } from './worker-progress.js';
import type { latestSessionContext, sessionFields } from './worker-session.js';
import type { TaskScope } from './worker-state.js';

type AdmissionTask = ReturnType<WorkerAdmissionDependencies['getTask']>;
type Input = NonNullable<AdmissionTask['chatInputs']>[number] & { followUpRequestId?: string; sentAt?: string };
type Activity = NonNullable<WorkerHistoryRecord['activity']>[number];
type ParseHandoff = ReturnType<typeof bindHandoff>['parseWorkerHandoff'];
type Handoff = NonNullable<ReturnType<ParseHandoff>>;
type Outcome = { status: 'completed' | 'failed'; progress: string; error: string; result: string;
  handoff?: Handoff; activity?: readonly Activity[] };
type Recovery = RetryCandidate & {
  attempt: 1; attemptId: UUID; resumeFrom: string; workspaceId: string; directory?: string;
  access: WorkerAccess; retryAt: string; startedAt?: string;
};
type UsageRequest = Parameters<NonNullable<WorkerGatewayOptions['onUsage']>>[0] & { recordedAt: string };
export type TaskMetrics = { usage?: WorkerUsage; usageRequests?: UsageRequest[] };
export type RequestSample = Omit<GatewayRequestSample, 'context'>;

export interface ExecutionTask extends Omit<AdmissionTask, 'projectPlanning' | 'userQuestions' | 'checklists' | 'subagents'>,
  WorkerProgressTask, TaskMetrics, Pick<InteractionTask, 'projectPlanning' | 'userQuestions' | 'fileApprovals'
    | 'analysisOnly' | 'delegatedAccess' | 'attemptConversationId'> {
  chatInputs?: Input[];
  recovery?: Recovery;
  responsesReplay?: StoredResponsesReplay;
  contextUsage?: ReturnType<typeof latestSessionContext>;
  projectReview?: boolean;
  continuationTaskId?: string;
  sourceEvidence?: Task['sourceEvidence'];
  sourceRequests?: SourceRequest[];
  handoff?: Handoff;
  followUp?: string;
  reportId?: string;
  routerSnapshot?: Task['routerSnapshot'];
  takeoverProgress?: { progress: string; tools: Pick<Activity, 'tool' | 'state'>[] };
  skillRequest?: string;
  skillTarget?: string;
}
export interface TaskUpdate extends TaskMetrics, ReturnType<typeof sessionFields>,
  Partial<Pick<ExecutionTask, 'contextUsage' | 'result' | 'error' | 'errorCode' | 'progress' | 'planProposal' | 'recovery'>> {
  status?: 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
  phase?: 'starting' | 'running';
  verification?: string;
  handoff?: Handoff;
}

type Worker = ExecutionTask['config'] & {
  id: string; builtin?: boolean; temporaryScope?: { conversationId: string; workspace: string };
  knowledgeLibraryIds?: string[];
};
type Workspace = NonNullable<ReturnType<WorkerAdmissionDependencies['registeredWorkspace']>>;
interface ServiceState extends InteractionState, Pick<ServiceSkillState, 'anySearchEnabled' | 'disabledSkills' | 'externalSkills'> {
  workers: readonly Worker[];
  tasks: { get(id: string): ExecutionTask | undefined; select(scope: TaskScope): ExecutionTask[] };
  projectKnowledge?: Record<string, string[]>;
  projectSkills?: Record<string, string[]>;
  projectPlans?: Record<string, { id: string }>;
}

// Some JS execution engines still send a progress message without a tool name.
export type RunEvent = ClaudeWorkerEvent | { type: 'progress'; text: string; tool?: undefined };
type ChatEvent = Extract<RunEvent, { type: 'chat-turn' | 'chat-input' }>;
type Turn = Extract<RunEvent, { type: 'chat-turn' }>;
type ActivityEvent = Extract<RunEvent, { type: 'activity' }>;
type SpeechCallback = NonNullable<ReturnType<WorkerAdmissionDependencies['workerReplies']['get']>>['onSpeech'];
export type Speech = Parameters<NonNullable<SpeechCallback>>[0];
export type ProjectReply = { type: 'start'; planning?: boolean } | { type: 'finish' | 'cancel' }
  | { type: 'text'; id: string; text: string; partial: boolean };
interface RunHealth {
  alert?: { alertId: string; code: string; kind?: string };
  beginTool(id: string, agentId?: string): void;
  finishTool(id: string, event: ActivityEvent | Extract<RunEvent, { type: 'watchdog-rejection' }>): void;
  activity(toolId?: string): void;
  resetFailures(reason: 'interaction' | 'input' | Turn['status']): void;
}
interface Evidence { observe(event: RunEvent): void; summary(): string | undefined }
type BrowserTarget = { lease: string; origin: string };
export interface TaskRuntime extends Omit<InteractionRuntime, 'health'>, Omit<ExecutionRuntime, 'health'> {
  skillAuthorization?: AbortController;
  promptId: UUID;
  prompt: string;
  input: ChatInput;
  workspaceId?: string;
  fromProjectComposer?: boolean;
  replyGuidance?: string;
  reviewedPlan?: Input['reviewedPlan'];
  planModeId?: string;
  manualCompact?: true;
  compactingSince?: string;
  autoCompactions?: AutoCompaction[];
  imageAttachments?: readonly ImageAttachmentRef[];
  fileAttachments?: readonly FileAttachmentRef[];
  entries: NonNullable<WorkerHistoryOptions['runtime']>['entries'];
  requestSamples: Map<string, RequestSample>;
  saveInBackground: boolean;
  releaseWrite?(): void;
  browserTarget?: BrowserTarget;
  health?: RunHealth;
  evidence?: Evidence;
  toolStarted?: boolean;
  voiceToolStarted?: boolean;
  retired?: boolean;
  cleanupFailed?: boolean;
  primaryOutcome?: Outcome;
  separateTurn?: boolean;
  replyCount?: number;
}

type GatewayRows = NonNullable<ExecutionTask['gatewayReasoning']>[number]['rows'];
type StreamMessage = Extract<RunEvent, { type: 'chat-text' | 'chat-reasoning' }>;
interface OutputBindings {
  createWorkerOutput(options: {
    runtime: TaskRuntime; signal: AbortSignal; publish(): void;
    onText?(event: StreamMessage, row: { id: string; text: string }): void;
    saveReasoning(sessionId: string, rows: GatewayRows, replay: Map<string, string>): Promise<void>;
  }): {
    reasoningReplay: Map<string, string>;
    onGatewayReasoning: NonNullable<WorkerGatewayOptions['onReasoning']>;
    onReasoningEnd: NonNullable<WorkerGatewayOptions['onReasoningEnd']>;
    onActivity(row: Activity): void;
    onMessage(event: StreamMessage | Extract<RunEvent, { type: 'chat-interrupted' }>): void;
    restoreReplay(records: ExecutionTask[], model: ExecutionTask['model'], sessionId: string): void;
    resetReplay(): void;
    persistReasoning(sessionId?: string): Promise<void>;
  };
  workerTurnMetrics(event: Turn & { memoryTurn?: string }, requests: Map<string, RequestSample>,
    sessionId: string | undefined, translated: boolean): WorkerTurnMetric | undefined;
  recordChatEvent(record: ExecutionTask, runtime: TaskRuntime, event: ChatEvent,
    ids: readonly (string | undefined)[], turnMetrics?: WorkerTurnMetric): void;
  saveGatewayReasoning(task: ExecutionTask, sessionId: string, rows: GatewayRows, replay: Map<string, string>): void;
  workerReplies: ReadonlyMap<string, { onSpeech?: SpeechCallback }>;
  onProjectReply?(conversationId: string, event: ProjectReply & { requestId: string }): void;
  publishWorker(task: ExecutionTask): void;
  publishWorkerReply(task: ExecutionTask, ids: string[], reply: Pick<Turn, 'status'> & { text?: string; replyId: string }): void;
  createDeliveryEvidence(task: ExecutionTask, prompt?: string): Evidence;
  parseWorkerHandoff: ParseHandoff;
}

type Tool<K extends keyof ClaudeWorkerOptions> = NonNullable<ClaudeWorkerOptions[K]>;
export type SkillResult = Awaited<ReturnType<ServiceSkills['manageSkills']>>;
type ProjectScope = { conversationId: string; workerId: string; cwd: string };
interface SkillBindings extends Pick<ServiceSkills, 'skillEnabled' | 'availableWorkerSkills' | 'listSkills' | 'skillDetails' | 'manageSkills' | 'resolveExternalSkill'> {
  listProjectSkills?(scope: ProjectScope, cwd: string, signal: AbortSignal): Promise<readonly SkillSummary[]>;
  readProjectSkill?(scope: ProjectScope, cwd: string, name: string, signal: AbortSignal,
    options?: { model: true }): Promise<SkillDefinition | undefined>;
  prepareWindowsDiagnosis(skill: SkillSummary, cwd: string, path: string): Promise<{ target: string; script: string }>;
  runWindowsDiagnosis(input: {
    workspace: string; target: string; script: string; dataDirectory: string; signal: AbortSignal;
  }): Promise<unknown>;
}

export type KnowledgeChange = Parameters<Tool<'manageKnowledge'>>[0];
export type KnowledgeScope = Parameters<Tool<'lookupKnowledge'>>[0]['scope'];
type Ledger = Tool<'projectLedger'>;
type LedgerWrite = Exclude<Ledger['write'], false | undefined>;
type ProjectLedger = Pick<Ledger, 'read'> & {
    write?: false | ((inputId: string, input: Parameters<LedgerWrite>[0]) => ReturnType<LedgerWrite>);
};
export interface Knowledge {
  list(): { id: string }[];
  search(input: { query: string }, options: { libraryIds?: string[]; signal: AbortSignal }): unknown;
}
interface ProjectBindings {
  profilePrompt(): string;
  projectKnowledgeGuidance: string;
  knowledge?: Knowledge;
  knowledgeAdministratorId: string;
  projectKnowledgeIds(id: string): string[];
  prepareKnowledgeOperation(knowledge: Knowledge, input: KnowledgeChange): {
    operation: KnowledgeChange; label: string; version: string;
  };
  managePersonalKnowledge(knowledge: Knowledge, input: KnowledgeChange, newLibraryId?: string): unknown;
  readPersonalKnowledge(knowledge: Knowledge, input: Parameters<Tool<'readKnowledge'>>[0], libraryIds?: string[]): unknown;
  openProjectLedger?(conversationId: string, signal: AbortSignal): Promise<ProjectLedger | undefined>;
  lookupMemory?(conversationId: string, workspace: string, input: Parameters<Tool<'lookupMemory'>>[0],
    signal: AbortSignal): ReturnType<Tool<'lookupMemory'>>;
  openConnectors?(workspaceId: string | undefined, conversationId: string, signal: AbortSignal,
    acceptsImages: boolean): ClaudeWorkerOptions['connectors'];
  prepareProjectInstructions(cwd: string, patch: string): { name: string; unchanged?: boolean; create?: boolean; save(): void };
  dispatchProjectWork?(input: {
    workspace: string; origin: string; jobs: Parameters<Tool<'startParallelWork'>>[0]; text: string;
    imageAttachments?: readonly ImageAttachmentRef[]; fileAttachments?: readonly FileAttachmentRef[];
    model: ExecutionTask['model']; reasoningEffort?: string; signal: AbortSignal; checkAccess(): void;
  }): Promise<{ started: { title: string; sessionId: string }[]; failed: { title: string; sessionId?: string; error: string }[] }>;
  worktrees?: {
    executionDirectory(conversationId: string, workspace: string): Promise<string>;
    continuation?(conversationId: string): { rows: NonNullable<Parameters<typeof completedReplies>[2]> } | undefined;
  };
}

type BrowserAction = { action: string; origin: string; title?: string; label?: string; preview?: string };
type BrowserResponse = {
  status?: string; id?: string; tab?: string; origin?: string;
  completed?: { index: number; action: string; target?: string }[];
};
type WindowTarget = {
  title: string; path: string; windowAppId?: string; appId?: string; pid: number; started: string; hwnd: string;
};
type WindowDriver = () => Promise<{ resolveWindow(title: string): WindowTarget }>;
export interface WindowCheck extends InteractionWindowCheck {
  readonly revoked: boolean;
  run: Tool<'operateWindow'>;
  close(): Promise<void>;
}
interface DesktopBindings extends Pick<WorkerInteractionDependencies,
  'windowCheckApproval' | 'windowOperationApproval' | 'windowHandoff' | 'windowsDiagnosisApproval'
  | 'sidebarBrowserApproval' | 'browserFingerprint' | 'checkBrowser' | 'captureTestWindow'> {
  questionCollection: 'userQuestions';
  approvalCollection: 'fileApprovals';
  sidebarBrowserHandoffMs: number;
  controlBrowser?(request: { operation: 'end'; runId: string } | {
    operation: string; input: Parameters<Tool<'sidebarBrowser'>>[1]; access: WorkerAccess;
    runId: string; sessionId: string; target?: BrowserTarget;
  }, signal: AbortSignal, approve?: (input: BrowserAction, signal: AbortSignal) => Promise<boolean>): Promise<BrowserResponse>;
  windowCheckTool: string;
  operateWindowTool: string;
  windowScreenshotTool: string;
  presentScreenshotsTool: string;
  windowDriver: WindowDriver;
  windowTasks: boolean;
  isStandalone?(workspace?: Workspace): boolean;
  createWindowCheck(options: {
    signal: AbortSignal; driver: WindowDriver; controlled: boolean;
    onClose(): void;
    approve(target: WindowTarget, signal: AbortSignal, step: {
      action: string; target?: string; value?: string; direction?: string;
    }, control?: { role: string; name?: string; automationId?: string }): Promise<boolean | {
      allowed: boolean; decision: 'auto' | 'confirm' | 'handoff' | 'deny';
    }>;
    handoff(target: WindowTarget, waiting: AbortSignal, uncertain: boolean): Promise<void>;
    record(target: WindowTarget | undefined, action: string, outcome: string, durationMs: number, decision?: string): void;
  }): WindowCheck;
  diagnostics?: { write(level: 'info', code: 'app.worker.window', info: {
    category: 'feature'; sessionId: string; workspaceId?: string; operationId: string;
    stage: string; outcome: string; durationMs: number; artifactId?: string; decision?: string;
  }): void };
}

// Old credential-only tasks have no configured model. Only configured routes use the gateway.
type TaskRoute = (ResolvedWorkerModel & { protocol: NonNullable<WorkerGatewayOptions['protocol']> })
  | { apiKey: string; protocol: 'anthropic-messages'; baseUrl?: undefined; model?: undefined;
    contextWindow?: undefined; acceptsImages?: undefined };
type RunOptions = Omit<ClaudeWorkerOptions, 'model' | 'onEvent'> & {
  model?: string; onEvent(event: RunEvent): Promise<void>;
};
export interface RunOutput { sessionId?: string; text: string; proposedPlan?: string; usage?: ProviderUsage }
type InteractionMethods = Pick<WorkerInteractions, 'interactionPolicy' | 'commandApprovalPolicy' | 'requestWorkerInteraction'
  | 'requestUserQuestions' | 'requestFileApproval' | 'requestCommandApproval' | 'requestBrowserCheck'
  | 'requestPlaywrightCheck' | 'requestWindowScreenshot'>;

export interface TaskExecutorDependencies extends OutputBindings, SkillBindings, ProjectBindings, DesktopBindings, InteractionMethods,
  Pick<WorkerAdmissionDependencies, 'requireOpen' | 'requireUnarchived' | 'registeredWorkspace' | 'usableWorkspace'
    | 'resolveProjectModel' | 'initializeProjectInstructions' | 'slashSkillNames'>,
  Pick<ClaudeWorkerOptions, 'workspaceTools' | 'beginFileChanges' | 'officeKit' | 'presentFiles' | 'officePython'> {
  getState(): ServiceState;
  isClosed(): boolean;
  getTask(state: ServiceState, id: string): ExecutionTask;
  transaction<T>(change: (draft: ServiceState) => T | Promise<T>, committed?: () => void): Promise<T>;
  updateTask(id: string, fields: TaskUpdate, options?: {
    event?: ActivityEvent & { assistantId?: string }; delegatedOutcome?: Outcome;
  }): Promise<ExecutionTask>;
  stopQueue(): void;
  saveBackground(taskId: string, event: Extract<RunEvent, { type: 'background' }>): Promise<void>;
  run(options: RunOptions): Promise<RunOutput>;
  startGateway: typeof startWorkerGateway;
  onReceipt?: WorkerGatewayOptions['onReceipt'];
  readTranscript(options: {
    configDir: string; workspace: string; sessionId: string; signal: AbortSignal; recoveryInputId: string;
  }): Promise<readonly TranscriptRow[]>;
  taskRoute(task: ExecutionTask): Promise<TaskRoute>;
  listTaskModels?: import('./task-assistants.js').ListTaskModels;
  configDir: string;
  dataDirectory: string;
  resolveWorker(state: ServiceState, workerId: string): Worker | undefined;
  workerAccess(state: ServiceState, task: ExecutionTask, worker: Worker, conversationId?: string, legacy?: boolean): WorkerAccess;
  workerEntries(records: ExecutionTask[], cwd: string, signal: AbortSignal): Promise<WorkerHistoryRow[]>;
  workerEntries(records: ExecutionTask[], cwd: string, signal: AbortSignal, options: { view: 'source' }): Promise<WorkerMessageRow[]>;
  attachments?: Pick<AttachmentStore, 'readFileStream' | 'readImage' | 'saveImage'>;
  taskImages(refs: readonly ImageAttachmentRef[] | undefined, route: TaskRoute, signal: AbortSignal): Promise<WorkerImage[]>;
  reserveWorkspaceWrite(cwd: string, signal: AbortSignal, waiting: () => void): Promise<() => void>;
  localServices: Pick<ReturnType<typeof createLocalServices>, 'scope' | 'stop'>;
  temporaryWorkerPrompt: string;
  analysisScope: string;
  retryableInput(task: ExecutionTask): boolean | undefined;
}
