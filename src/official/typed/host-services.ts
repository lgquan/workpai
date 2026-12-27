import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { runProfile } from '@deepseek-ai/dsh/profile-boot';
import type { WorkerModelSelection } from './worker/models.js';
import type { TaskExecutorDependencies } from './worker/service-execute-types.js';
import type { Selection } from './worker/service-task.js';
import type { snapshotHistory } from './worker/worker-history.js';
import type { connectCordisLogger, createDiagnostics } from './diagnostics.js';
import type { openDailyUsage } from './daily-usage.js';
import type { HostOptions, HostRuntime, StreamSource, SystemPaths } from './host-protocol.js';

export type DispatchInput = Parameters<NonNullable<TaskExecutorDependencies['dispatchProjectWork']>>[0];
export type Workspace = { id: string; path: string; title: string; sessionIds: readonly string[] };
export interface SessionSummary { sessionId: string; running?: boolean; blank?: boolean }
type ProjectAgent = { session: Session; model: { current(): Selection | undefined; select(model: Selection): void } };
type InitializeChat = (id: string, directory?: string, registeredWorkspaceId?: string) => Promise<boolean>;
type ResolveModel = (sessionId: string) => Promise<Selection | undefined>;
type Rows = ReturnType<typeof snapshotHistory>;
export type Continuation = { source: string; rows: Rows; head?: unknown; acknowledged: boolean };
type Handle = (request: Request, pathname: string) => Promise<Response | undefined>;
type Forward = (request: Request) => Promise<Response>;
type Adapt = (source: string) => string;
type ClientAdapter = (bundle: string) => Adapt | false | undefined;
type MaybePromise<T> = Promise<T> | T;
interface Close { close(): MaybePromise<void> }
export interface Plugin { dispose(): MaybePromise<void> }
interface ProjectView {
  isStandalone(workspace: Workspace | undefined): boolean;
  standaloneIds(): string[];
  removeEmptyChat: unknown;
  note(workspace: Workspace): unknown;
  createStandalone: unknown;
  createChatSession(workspace: Workspace | undefined, envelope: unknown, forward: () => Promise<Response>): Promise<Response>;
  handle(request: Request, pathname: string, forward: Forward): Promise<Response> | undefined;
}
interface ProjectWorktrees {
  executionDirectory(id: string, workspace: string): Promise<string>;
  hasBinding(id: string): boolean;
  has(id: string): boolean;
  origin(id: string): string | undefined;
  location: unknown;
  create(id: string, find: WorkerService['projectWorkerWorkspace'], initialize: InitializeChat,
    origin?: string, continuation?: Continuation): Promise<{ sessionId: string }>;
  branch(workspace: Workspace, initialize: InitializeChat, continuation: Continuation,
    standalone?: ProjectView['createStandalone']): Promise<{ sessionId: string }>;
  forget(id: string): Promise<void>;
  continuationStatus(id: string, path: string): Promise<unknown>;
  canCreate(path: string): Promise<boolean>;
}

type DiagnosticRecord = {
  id: string; at: string; type: string; text?: string; tool?: string; target?: string;
  displayArgs?: unknown; state?: string; durationMs?: number;
};
type Diagnostics = ReturnType<typeof createDiagnostics>;

type Journals = Parameters<NonNullable<ReturnType<typeof openDailyUsage>>['start']>;
interface WorkerService extends Close {
  usageHistory: Journals[0]['usageHistory'];
  desktopSkillFile(id: string, revision?: string): Promise<string | undefined>;
  beginShutdown(): void;
  hasPendingTasks(): boolean;
  projectWorkerRunning(id: string): boolean;
  hasConversationHistory(id: string): boolean;
  projectWorkerModel(id: string, cwd?: string): WorkerModelSelection | undefined;
  projectWorkerWorkspace(path: string): Workspace | undefined;
  createWorkerSession(input: {
    conversationId: string; workerId: string; cwd: string; id: string;
    text: string; imageAttachments?: DispatchInput['imageAttachments']; fileAttachments?: DispatchInput['fileAttachments'];
    resolveModel: ResolveModel; signal?: AbortSignal; accessLimit?: 'workspace-write';
  }): Promise<unknown>;
  readProjectMemoryHistory: unknown;
  listTasks: unknown;
  projectActivity: unknown;
  projectRun(directory: string, conversationId: string, runId: string): { status: string; reply?: string } | undefined;
  pendingProjectRuns: unknown;
  projectActivityAt(id: string, cwd: string): number | undefined;
  onWorkerChanged(callback: (sessionId: string, workerId: string, event: unknown) => void): () => void;
  initializeProjectPermission(id: string, reuseBlank?: boolean): Promise<void>;
  pruneProjectPermissions(): Promise<void>;
  pruneKnowledgeProjects(): Promise<void>;
  recoverFollowUps(): void;
  knowledge: unknown;
  readWorkerSession(input: { conversationId: string; workerId: string; cwd: string; signal: AbortSignal }):
    Promise<{entries: DiagnosticRecord[]}>;
  snapshotProjectConversation(id: string, path: string, signal: AbortSignal, messageId?: string): Promise<Rows>;
  reviewProjectWorktree(id: string, path: string, signal: AbortSignal, token?: string):
    Promise<{ applied?: boolean; target?: string; verificationQueued?: boolean }>;
}
interface NativeConversations extends Close {
  listProjectSkills: NonNullable<TaskExecutorDependencies['listProjectSkills']>;
  readAloudConversation(id: string): string;
  readAloudMessage(id: string, messageId: string): string | undefined;
  readProjectSkill(...args: unknown[]): unknown;
  prepare(input: { conversationId: string; messageId?: string; workerId: string; cwd: string;
    signal: AbortSignal; direct: true; preview: true }): unknown;
  disposeConversation(id: string): Promise<void>;
  isWorker(id: string): boolean;
  allowsScreenSharing(id: string): boolean;
  projectVoice: unknown;
  submitVoice: unknown;
  handleRequest(request: Request): Promise<Response | undefined>;
  verifyVoice(id: string): void;
}
interface TaskChats extends Close {
  reconcileProjects(): void;
  removeStaleProjections(): Promise<void>;
  deleteConversation(id: string): void;
  handleRequest(request: Request): Promise<Response | undefined>;
  verifyVoice(id: string): void;
}

interface Memory {
  initializeSession(id: string, workspace?: string): void;
  settings(): { organizerModel?: WorkerModelSelection };
}
interface RuntimeServices {
  workPaiMemory: {
    memory: Memory; global: unknown; fetch: Handle;
    lookup(id: string, cwd: string, input: unknown, signal: AbortSignal): unknown;
  };
  workPaiProjectTasks: {
    readForAssistant: unknown; sessionTasks: unknown; fetch: Handle;
    openForWorker(id: string, signal: AbortSignal): Promise<unknown>;
  };
  workPaiConnectors: { openWorker(...args: unknown[]): unknown; fetch: Handle };
  sessionProjectionCache: { write(session: Session): Promise<unknown> };
}
interface ReadAloud {
  update(id: string, event: unknown): void;
  stopAll(): void;
  stopMessage(id: string, playbackId: string): void;
  playMessage(id: string, text: string | undefined, signal: AbortSignal): StreamSource;
  open(id: string, sessionId: string, signal: AbortSignal): StreamSource;
}

type Peer = { principal: { kind: 'owner' } };
type Observation = Disposable & { events: readonly SessionEvent[]; inheritedEventCount: number };
type SettingsSection = {
  ns: string; user: Record<string, unknown>; value?: { enabled?: boolean }; revision: unknown;
};
export interface DesktopContext {
  typert: { lookups: { get(name: 'workspaceFileScope'): {
    resolve(id: string): Promise<{ workspaceRoot: string } | undefined>;
  } | undefined } };
  logger: Parameters<typeof connectCordisLogger>[0]['logger'] & { warn(message: string, detail: unknown): void };
  settings: {
    describe(): SettingsSection[];
    mutate(ns: string, edits: { op: string; path: string[]; value: unknown }[], revision: unknown): Promise<unknown>;
  };
  clientModules: { fetchBundle(request: Request): Promise<Response> };
  remoteAccess: { snapshotFor(principal: Peer['principal']): unknown };
  connection: {
    createSharedFetchHandler(prefix: string): { fetch(request: Request, peer: Peer): Promise<Response> };
    createPeer(options: Peer & { interactions: 'answer' }): Peer;
  };
  typertGateway: { wireStream: {
    open(endpoint: string, payload: unknown, uplink: AsyncIterable<unknown>, peer: Peer, signal: AbortSignal): Promise<AsyncIterable<unknown>>;
    failure: HostRuntime['streamFailure'];
  } };
  storageDomain: Pick<DomainFacility, 'open'>;
  screenVoice: { readAloud: ReadAloud; registerWorkerTarget(options: {
    isWorker: NativeConversations['isWorker']; allowsScreenSharing: NativeConversations['allowsScreenSharing'];
    project: unknown; userNickname(): string | undefined; submit: unknown;
  }): () => void };
  agents: { list(): { status: string; inbox: { hasPending: boolean } }[] };
  sessions: { get(id: string): Session | undefined; flush(session: Session): Promise<boolean> };
  sessionController: {
    resolveAgent(id: string): Promise<{ agent: ProjectAgent } | { error: unknown }>;
    rename(input: { sessionId: string; title: string }): Promise<unknown>;
  };
  sessionQuery: { observeSession(id: string, options: { projectionMode: 'none'; signal?: AbortSignal }): Promise<Observation> };
  workspaceRegistry: {
    get(id: string): Workspace | undefined;
    list(): Workspace[];
    archivedSessionIds: readonly string[];
  };
  systemPrompt: { section(section: {name: string; order: number; text(): string | undefined; interpolate: boolean}): void };
  sessionProjections: { register(projection: unknown): Promise<void> };
  permissionPresets: { defaultPreset: string };
  attachments: unknown;
  llm: unknown;
  on(name: 'llm/stream', observer: unknown): void;
  on(name: 'session/event', listener: (session: Session, event: SessionEvent) => void): void;
  on(name: 'api-session/added', listener: (summary: SessionSummary) => void, options: { prepend: true }): void;
  emit(name: 'webserver/index-inject', injections: unknown[], peer: Peer): void;
  emit(name: 'workpai/project-worker-changed' | 'api-session/status', sessionId: string, running: boolean): void;
  parallel(name: 'workpai/workspaces-changed' | 'workpai/session-deleted', sessionId?: string): Promise<unknown>;
  effect(effect: () => () => void): void;
  provide(name: 'workPaiDesktopReady', ready: true): void;
  get<K extends keyof RuntimeServices>(key: K): RuntimeServices[K];
  get(key: 'officeKit' | 'credentials' | 'workspaceRegistry' | 'webServer' | 'screenVoice'): unknown;
  plugin(plugin: unknown, config: Record<string, unknown>): Promise<Plugin>;
}

interface WorkerModels { select(selection: WorkerModelSelection): unknown; list(): unknown }
interface GlobalRouter extends Close {
  usageHistory: Journals[1]['usageHistory'];
  acceptsInput(id: string): boolean;
  activeSessionId(): string;
  trackVoice(id: string): () => void;
  previousReply(id: string, messageId: string, signal: AbortSignal): Promise<string | undefined>;
  recover(): Promise<void>;
  handleMemory: Handle;
  handle: Handle;
}
interface Wechat {
  close(): Promise<void>;
  followupDestination(id: string): unknown;
  desktopFollowupDestination(): unknown;
  isFollowupTarget(target: unknown): boolean;
  sendFileFollowup(target: unknown, file: unknown, key: string, valid: () => boolean): unknown;
  sendFollowup(target: unknown, text: string, key: string, valid: () => boolean, signal: AbortSignal): Promise<string>;
  unattendedEnabled: boolean;
  handle(request: Request, pathname: string): Promise<Response>;
}
interface ArchiveDeletion extends Close {
  deleteConfirmed: unknown;
  recover(): Promise<void>;
  repairExecutorArchives(): Promise<void>;
  handle(request: Request, pathname: string): Promise<Response>;
}
interface ProjectRouter extends Close {
  closeRemovedProjects(): Promise<void>;
  readEvents(id: string, history: unknown, signal: AbortSignal): unknown;
}
interface Unattended extends Close {
  idleResult: HostRuntime['idleResult'];
  changed(id: string, running: boolean, event: unknown): void;
  read(id: string, messageId: string): void;
  reset(): void;
  discard(id: string): void;
}
interface Followups {
  onChoice(runId: string): void;
  destination(id: string): unknown;
  desktopTarget(): unknown;
  conversationId(id: string): string;
  accepts(target: unknown): boolean;
  sendFile: Wechat['sendFileFollowup'];
  send(target: unknown, text: string, key: string, valid: () => boolean,
    item: {origin: string; conversationId: string; runId: string; fallbackEvent?: string},
    options: {signal: AbortSignal; status: string; fallback: string}): Promise<string>;
}
interface RouterOptions {
  readLedger: unknown; sessionTasks: unknown; isStandalone: ProjectView['isStandalone'];
  projectActivity: unknown; projectRun: unknown; desktopPath?: string; systemPaths: SystemPaths;
  pendingProjectRuns: unknown; projectActivityAt: WorkerService['projectActivityAt'];
  delegation: unknown; followups: Followups;
}

export interface HostBindings {
  runProfile(options: Parameters<typeof runProfile>[0]): Promise<{
    ctx: DesktopContext; shutdown: { shutdown(code: number): MaybePromise<void> };
  }>;
  createModelProviderOrder(ctx: DesktopContext): Promise<Close & { injection(): unknown; handle: Handle }>;
  createArchiveDiscovery(ctx: DesktopContext, allowed: (id: string) => boolean,
    read: ProjectRouter['readEvents']): Handle;
  createWorkerModels(ctx: DesktopContext, options: { dataRoot: string }): WorkerModels;
  globalRouterId: string;
  globalRouterIdPattern: RegExp;
  globalRouterName: string;
  isGlobalRouter(id: string): boolean;
  enableProjectChat(ctx: DesktopContext, workers: WorkerService, id: string, directory?: string): Promise<boolean>;
  isDirectProjectChat(input: unknown): boolean;
  publishProjectChat(ctx: DesktopContext, agent: ProjectAgent, at: number): void;
  reconcileProjectChatActivity(items: SessionSummary[], workspaces: Workspace[], archived: readonly string[],
    activity: WorkerService['projectActivityAt']): boolean;
  rememberProjectModel(agent: ProjectAgent, read: () => WorkerModelSelection | undefined): boolean;
  generateTaskAnswer(llm: unknown, model: WorkerModelSelection, signal: AbortSignal, system: string, ...args: unknown[]): Promise<string>;
  createExternalFileRecorder(ctx: DesktopContext): Close & { begin: unknown };
  createWorkerWorkspaceTools(ctx: DesktopContext): Promise<Close>;
  workerPerformanceProjection: unknown;
  workerContextProjection: unknown;
  projectResumeProjection: unknown;
  modelRetryProjection: unknown;
  runHealthProjection: unknown;
  workspaceWriteWaitProjection: unknown;
  projectWorktreeProjection: unknown;
  createProjectWorktrees(ctx: DesktopContext, dataRoot: string): Promise<ProjectWorktrees>;
  connectorsPlugin: unknown;
  workspaceMemoryPlugin: unknown;
  projectTasksPlugin: unknown;
  createWorkerService(options: Record<string, unknown> & {
    dataRoot: string; models: WorkerModels; worktrees: ProjectWorktrees;
    dispatchProjectWork: NonNullable<TaskExecutorDependencies['dispatchProjectWork']>;
    resolveProjectModel: ResolveModel;
    openConnectors(...args: unknown[]): unknown;
    listProjectSkills: NonNullable<TaskExecutorDependencies['listProjectSkills']>;
    readProjectSkill(...args: unknown[]): unknown;
    onProjectReply(conversationId: string, event: unknown): void;
    lookupMemory: RuntimeServices['workPaiMemory']['lookup'];
    openProjectLedger: RuntimeServices['workPaiProjectTasks']['openForWorker'];
    isStandalone(workspace: Workspace): boolean;
    defaultProjectPermission(): string;
  }): Promise<WorkerService>;
  resolveOfficePython(path?: string): unknown;
  createKnowledgeBase(root: string): Promise<unknown>;
  createProjectMemoryRunner(options: {dataRoot: string; models: WorkerModels; resolveModel: ResolveModel; storage?: string}): unknown;
  createProjectRouter(ctx: DesktopContext, workers: WorkerService, resolve: ResolveModel,
    options: { profilePrompt(): string | undefined; reconcileSessionSummary(summary: SessionSummary): boolean; readLedger: unknown }): ProjectRouter;
  createNativeTaskQuestions(ctx: DesktopContext, workers: WorkerService, resolve: ResolveModel,
    answer: (model: WorkerModelSelection, signal: AbortSignal, system: string, ...args: unknown[]) => Promise<string>,
    root: string, router: ProjectRouter): TaskChats;
  createWorkspaceProjects(ctx: DesktopContext, reconcile: () => Promise<void>, reviews: unknown,
    options: {hasHistory(id: string): boolean}): Promise<ProjectView & Close>;
  createArchiveDeletion(ctx: DesktopContext, home: string, workers: WorkerService,
    onDelete: (id: string) => Promise<void>, lifecycle: unknown, onEmpty: unknown): ArchiveDeletion;
  trackArchiveAgentLifecycle(ctx: DesktopContext): unknown;
  createGlobalRouter(ctx: DesktopContext, root: string, remove: unknown, global: unknown, memory: Memory,
    control: HostOptions['controlBrowser'], readAloud: ReadAloud, options: RouterOptions): Promise<GlobalRouter>;
  createProjectDelegation(ctx: DesktopContext, options: {
    dataRoot: string; workspaceProjects: ProjectView; workers: WorkerService; models: WorkerModels;
    initializeProjectChat: InitializeChat; resolveModel: ResolveModel;
  }): unknown;
  relayWorkerReport(ctx: DesktopContext, origin: string, valid: () => boolean, options: {
    id: string; senderSessionId: string; text: string; waitForReply: boolean; signal: AbortSignal;
  }): Promise<string | undefined>;
  requestUuid(key: string, purpose: string): string;
  observeMarinaHealth(ctx: DesktopContext, active: (id: string) => boolean, diagnostics: Diagnostics): () => void;
  retireLegacyProjectChats(ctx: DesktopContext, workers: WorkerService, archive: ArchiveDeletion, chats: TaskChats, root: string): Promise<void>;
  createNativeWorkerConversations(ctx: DesktopContext, workers: WorkerService, resolve: ResolveModel,
    worktrees: ProjectWorktrees, organizer: () => WorkerModelSelection | undefined): NativeConversations;
  createWechatBridge(ctx: DesktopContext, options: {
    dataRoot: string; crypto: HostOptions['credentialCrypto']; router: GlobalRouter; diagnostics: Diagnostics;
    onUnattendedRead(id: string, messageId: string): void; onUnattendedReset(): void; prepareTranscription(): unknown;
  }): Promise<Wechat>;
  prepareBailianTranscription(ctx: DesktopContext): unknown;
  parseSpeechTags(input: string): { text: string };
  createUnattendedReminders(ctx: DesktopContext, options: {
    workers: WorkerService; projects: Memory; wechat: Wechat; watchIdle: HostOptions['watchIdle'];
  }): Unattended;
  serveFileChanges(ctx: DesktopContext, request: Request, path: string, search: URLSearchParams): Promise<Response | undefined>;
  globalRouterRestriction(request: Request, path: string, search: URLSearchParams,
    forward: Forward, accepts: GlobalRouter['acceptsInput']): Promise<Response | undefined>;
  prepareKnowledgeFolder(knowledge: unknown, search: URLSearchParams): Promise<Response>;
  handleVoiceSettings(request: Request, env: NodeJS.ProcessEnv, save: (settings: {autoReadReplies: boolean}) => void): Promise<Response>;
  webMessageRequestAllowed(request: Request): boolean;
  handleWorkerRequest(workers: WorkerService, request: Request, query: DesktopContext['sessionQuery'],
    prepare: NativeConversations['prepare'], chats: TaskChats, warn: (error: unknown) => void): Promise<Response>;
  withPinnedWorkspaceTree: Adapt;
  withProjectDialog: Adapt;
  workerComposerAdapter: ClientAdapter;
  previewNoticeAdapter: ClientAdapter;
  modelSettingsAdapter: ClientAdapter;
  globalRouterClientAdapter: ClientAdapter;
  adaptFileChangesClient: ClientAdapter;
  adaptModelProviderOrderClient: ClientAdapter;
  sidebarGuideAdapter: ClientAdapter;
  worktreeFileSidebarAdapter: ClientAdapter;
  memoryTabAdapter: ClientAdapter;
  globalReplyText(session: Session | undefined, messageId: string, signal: AbortSignal): string | undefined;
  marinaVoiceOperations(ctx: DesktopContext, router: GlobalRouter, id: string, options: {workerModels: WorkerModels}): unknown;
  openVoiceStream(ctx: DesktopContext, id: string, uplink: ReadableStream<unknown> | undefined, signal: AbortSignal,
    options: {operations?: unknown; allowScreenSharing: boolean; retain?: () => () => void}): StreamSource;
}

export type HostService<K extends keyof HostBindings> = HostBindings[K] extends (...args: never[]) => infer R ? Awaited<R> : never;
