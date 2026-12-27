import type { ProjectPermissions, WorkerAccess } from './access.js';
import type { BackgroundTask } from './background-state.js';
import type { createLocalServices } from './claude-services.js';
import type { SkillFiles } from './claude-skills.js';
import type { ExecutionState } from './execution-status.js';
import type { GatewayRequestSample } from './gateway-activity.js';
import type { createWorkerModels, WorkerModelBinding, WorkerModelSelection } from './models.js';
import type { ExternalSettings } from './service-external-skills.js';
import type { WorkerUsage } from './usage.js';
import type { WorkerHistoryOptions, WorkerHistoryRecord, WorkerTurnMetric, snapshotHistory } from './worker-history.js';
import type { WorkerProgressTask, groupSubagentProgress } from './worker-progress.js';
import type { SessionModel, WorkerTaskStatus, latestSessionContext } from './worker-session.js';
import type { TaskScope } from './worker-state.js';

export interface Conversation { conversationId: string }
export interface Member extends Conversation { workerId: string; workerName: string }
export interface SessionScope extends Conversation { workerId: string; cwd: string }
export interface SessionRead extends SessionScope {
  id?: string;
  signal?: AbortSignal;
  transcriptCache?: Map<string, unknown>;
  metadataOnly?: boolean;
  includePanel?: boolean;
}

export type HistoryOptions = WorkerHistoryOptions<NonNullable<SessionRead['transcriptCache']>>;
export type Phase = WorkerTaskStatus | 'stopping' | 'waiting-workspace-write' | 'approval' | 'question' | 'background' | 'tool' | 'model';
type Health = { code: string; alertId: string; message: string };
type TaskActivity = NonNullable<WorkerHistoryRecord['activity']>[number];
type Activity = Omit<TaskActivity, 'resultPreview' | 'resultImage' | 'resultImages' | 'resultImagesOnlySaved' | 'displayArgs'>;
export type ViewInput = NonNullable<WorkerHistoryRecord['chatInputs']>[number] & { followUpRequestId?: string; sentAt?: string };
interface TaskView extends Member {
  id: string;
  status: WorkerTaskStatus;
  phase: string;
  title?: string;
  updatedAt: string;
  activity: readonly Activity[];
  lastActivityAt?: string;
  execution?: ExecutionState;
  health?: Health;
  canFollowUp?: boolean;
  temporaryWorker?: boolean;
  workerSaveReminderDismissed?: boolean;
  savedWorkerName?: string;
  continuation?: { text: string; state: ViewInput['state'] | 'unconfirmed' };
  subagentProgress?: ReturnType<typeof groupSubagentProgress>;
  checklist?: NonNullable<WorkerProgressTask['groupChecklist']>['items'];
}
export interface ViewTask extends WorkerHistoryRecord, Pick<WorkerProgressTask, 'groupChecklist'> {
  conversationId: string;
  workerId: string;
  workerName: string;
  workspace: string;
  model?: WorkerModelBinding;
  config: { access: WorkerAccess };
  phase?: string;
  projectTaskTitle?: string;
  title?: string;
  routerSnapshot?: TaskView;
  temporaryAssignment?: boolean;
  skippedWorkerSaveReminder?: boolean;
  verification?: string;
  reasoningEffort?: string;
  chatInputs?: readonly ViewInput[];
  backgroundTasks?: readonly BackgroundTask[];
  usage?: WorkerUsage;
  contextUsage?: ReturnType<typeof latestSessionContext>;
  toolDurationMs?: number;
  turnMetrics?: readonly (WorkerTurnMetric & { requests?: readonly GatewayRequestSample[] })[];
}

type Runtime = NonNullable<HistoryOptions['runtime']> & {
  health?: { alert?: Health };
  controller: AbortController;
  promptId: string;
  lastActivityAt?: string;
  execution?: ExecutionState;
  primaryOutcome?: { activity?: readonly Activity[] };
  input: { open: boolean };
  access: WorkerAccess;
  requestSamples: ReadonlyMap<string, GatewayRequestSample>;
};
interface WorkerMetadata {
  category?: string;
  description?: string;
  tags?: string[];
}
export interface ViewWorker extends WorkerMetadata {
  id: string;
  name: string;
  access: WorkerAccess;
  prompt: string;
  role?: string;
  skills: string[];
  model?: WorkerModelSelection | null;
  knowledgeLibraryIds?: string[];
  builtin?: boolean;
  temporaryScope?: Conversation & { workspace: string; muteSaveReminder?: boolean };
}
export type RosterWorker = Omit<ViewWorker, 'prompt' | 'skills'>;
export type WorkerIdentity = RosterWorker | { name: string };
export type WorkerConfiguration = WorkerMetadata & Pick<ViewWorker, 'name' | 'access' | 'model' | 'knowledgeLibraryIds'>
  & { role: string; prompt?: string; skills?: string[] };
export type PersonalWorker = Conversation & {
  cwd: string; requestId: string;
  configuration: Omit<WorkerConfiguration, 'access' | 'knowledgeLibraryIds' | 'model'> & { prompt: string };
  access?: 'read-only' | 'workspace-write';
  modelRequest?: { name: string; provider?: string };
  signal?: AbortSignal;
};
export type TemporaryWorker = Conversation & { cwd: string; taskId: string; reminder?: 'skip' | 'mute'; signal?: AbortSignal };
export interface Settings {
  access?: WorkerAccess;
  model?: WorkerModelSelection | null;
  reasoningEffort?: string;
  reasoningModel?: SessionModel;
}
export interface SettingsPatch {
  access?: WorkerAccess | 'inherit';
  model?: WorkerModelSelection | 'inherit' | null;
}
export interface SessionSettingsInput { access?: unknown; model?: unknown; reasoningEffort?: unknown }
export interface WorkerGroup { id: string; name: string; workerIds: string[] }
type Workspace = { id: string; path: string; name: string };
type Plan = { id: string; workspace: string };
type Project = Conversation & { status: string; plans?: { developerId?: string; reviewerId?: string }[] };
type TaskReader = {
  get(id: string): ViewTask | undefined;
  latest(scope: Pick<ViewTask, 'workspace' | 'workerId' | 'conversationId'>): ViewTask | undefined;
  select(scope?: TaskScope): ViewTask[];
};
export interface ViewState extends ExternalSettings, ProjectPermissions {
  workers: ViewWorker[];
  members: Member[];
  reports: Conversation[];
  overrides: (Conversation & { workerId: string; settings: Settings })[];
  tasks: TaskReader;
  workerGroups?: WorkerGroup[];
  projectExecutions?: Project[];
  projectDrafts?: Conversation[];
  projectSkills?: Record<string, string[]>;
  projectPlans?: Record<string, Plan>;
}
type Draft = ViewState & { tasks: { remove(id: string): void } };
type Interaction = { id: string; taskId: string; workerId: string; workerName: string; createdAt: string };
type Approval = Interaction & { tool: string; path: string };
type Question = Interaction & {
  questions: NonNullable<WorkerHistoryRecord['userQuestions']>[number]['questions'];
  projectInstructionsPatch?: string;
};
type ExecutionSnapshot = {
  owner?: string;
  history: readonly { id: string; status: string; summary: string; version: number }[];
  draft?: { id: string; summary: string };
  current?: { id: string; status: string; revision: number; next: string };
};

export interface WorkerViewDependencies {
  getState(): ViewState;
  isClosed(): boolean;
  planReview(records: readonly ViewTask[], mode: Plan): { id: string; markdown: string } | undefined;
  running: ReadonlyMap<string, Runtime>;
  waitingForAction(phase: Phase): boolean;
  publicTask(task: ViewTask): TaskView;
  liveFileApprovals(task: ViewTask, groupOnly?: boolean): Approval[];
  liveQuestions(task: ViewTask, groupOnly?: boolean): Question[];
  liveInteractions(task: ViewTask, collection: 'fileApprovals' | 'userQuestions'): readonly { id: string }[];
  requireOpen(): void;
  requireUnarchived(conversationId: string): void;
  transaction<T>(change: (draft: Draft) => T | Promise<T>, committed?: (value: T) => void): Promise<T>;
  stopRevokedAccess(): void;
  workerOnly: boolean;
  knowledge?: { list(): readonly { id: string; name: string }[] };
  permanentWorkers(state: ViewState): ViewWorker[];
  workerOverride(state: ViewState, conversationId: string, workerId: string): Settings | undefined;
  sessionWorker(worker: WorkerIdentity, override?: Settings): { model: WorkerModelSelection | null; access: WorkerAccess; reasoningEffort: string };
  workerInScope(worker: ViewWorker, conversationId: string, workspace?: string): boolean;
  workerAccess(state: ViewState, task: ViewTask, worker: WorkerIdentity, conversationId: string): WorkerAccess;
  projectWorker: ViewWorker;
  projectWorkerWorkspace(cwd?: string): Workspace | undefined;
  projectAccess(state: ViewState, conversationId: string, workspace: Workspace): WorkerAccess;
  registeredWorkspace(cwd?: string): Workspace | undefined;
  isStandalone?(workspace: Workspace): boolean;
  usableWorkspace(cwd: string): Promise<string>;
  workspaces(): Workspace[];
  validateWorkspace(workspace: Workspace): Promise<string>;
  workspaceRegistry?: { archivedSessionIds?: readonly string[] };
  workerRecords(state: ViewState, conversationId: string, workerId: string, workspace: string): ViewTask[];
  configDir: string;
  readTranscript: HistoryOptions['readTranscript'];
  deleteHistory(configDir: string, ids: Set<string>): Promise<void>;
  worktrees?: {
    location(conversationId: string, workspace: string): string | undefined;
    executionDirectory(conversationId: string, workspace: string): Promise<string>;
    continuation?(conversationId: string): { rows: ReturnType<typeof snapshotHistory> } | undefined;
  };
  localServices: Pick<ReturnType<typeof createLocalServices>, 'stop'>;
  store: { tasks: Pick<TaskReader, 'select'>; discardBackup(): Promise<void> };
  activityTimes: Map<string, { cwd: string; at?: number }>;
  models: Pick<ReturnType<typeof createWorkerModels>, 'list' | 'resolve' | 'select' | 'contextWindow'>;
  skillFile: SkillFiles['skillFile'];
  skillEnabled(id: string, state: ViewState): boolean;
  skillAuthorId: string;
  knowledgeAdministratorId: string;
  builtinWorkerIds: ReadonlySet<string>;
  normalizeCapability(value: string): string;
  listClaudeWorkerSkills(configDir: string): Promise<string[]>;
  skillCatalog(skills: string[]): Promise<{ id: string; name: string; enabled: boolean }[]>;
  measuredWorkerPerformance(requests: readonly GatewayRequestSample[], toolMs: number): {
    llmMs: number; toolMs: number; ttftMs: number; ttftSteps: number; decodeMs: number; decodeTokens: number;
  };
  measuredWorkerToolTime(activity?: ViewTask['activity']): number;
  getTask(state: ViewState, id: string): ViewTask;
  getDelegatedTask(state: ViewState, id: string): ViewTask;
  projectExecutionSnapshot(state: ViewState, conversationId: string, workspace?: string): ExecutionSnapshot | undefined;
  addMember(draft: Draft, member: Member): boolean;
  freeWorkerName(workers: readonly ViewWorker[], name: string): string;
  temporaryWorkerPrompt: string;
}
