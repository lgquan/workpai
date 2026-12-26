import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ProjectPermissions, WorkerAccess } from './access.js';
import type { ToolPolicy } from './claude-permissions.js';
import type { createLocalServices } from './claude-services.js';
import type { ClaudeWorkerBindings } from './claude-worker.js';
import type { WorkerSessionRecord } from './worker-session.js';
import type { TaskScope } from './worker-state.js';
import type { WorkspaceTools, workspaceCommandApproval } from './workspace-mcp.js';

type QuestionPolicy = NonNullable<ToolPolicy['questions']>;
type Questions = NonNullable<ReturnType<QuestionPolicy['normalizeWorkerQuestions']>>;
export type Answers = NonNullable<ReturnType<QuestionPolicy['normalizeWorkerAnswers']>>;
type Question = Questions[number];
export type FileRequest = Parameters<NonNullable<ToolPolicy['files']>['request']>[0];
export type QuestionRequest = InteractionRequest & {
  questions: (Omit<Question, 'multiSelect'> & { multiSelect?: boolean })[];
};
export interface InteractionRequest {
  toolUseId: string;
  signal?: AbortSignal;
  // Window control values and browser previews are live only.
  preview?: string | { target?: string; role?: string; name?: string; automationId?: string;
    value?: string; direction?: string };
}

interface Size { width: number; height: number }
interface Region extends Size { x: number; y: number; anchor?: 'top-left' | 'top-right' }
interface Locator { by: 'role' | 'text' | 'label' | 'test_id'; value: string; name?: string }
interface SiteCheck {
  url: string;
  viewports: Size[];
  steps: ({ target: Locator } & (
    { action: 'click' | 'wait_for' } | { action: 'fill'; text: string } | { action: 'press'; key: string }
  ))[];
  screenshot: boolean | { target: Locator } | { region: Region };
}
export type BrowserCheck = NonNullable<ReturnType<ClaudeWorkerBindings['normalizeBrowserCheck']>>;
export interface CaptureInput { title: string; region?: Region }
type CaptureResult =
  | { status: 'completed'; title: string; png: string; width: number; height: number; frame?: Size }
  | { status: 'skipped' | 'handoff' | 'unknown' | 'failed'; reason: string; png?: undefined };
export type InteractionReadFrame = (
  expectedHwnd: string | undefined, live: AbortSignal, verifyBeforeCapture?: () => Promise<void>,
) => Promise<CaptureResult>;
export interface InteractionWindowCheck {
  controlled?: boolean;
  screenshotTarget(title: string): string | undefined;
  capture(title: string, signal: AbortSignal, readFrame: InteractionReadFrame): Promise<CaptureResult>;
}

export type FileTool = 'Write' | 'Edit' | 'NotebookEdit';
export type ApprovalPayload = { path: string } & (
  | { tool: FileTool; overwrite?: boolean }
  | { tool: 'BrowserCheck'; widths: number[] }
  | { tool: 'PlaywrightCheck'; viewports: Size[]; stepCount: number; screenshot: SiteCheck['screenshot'] }
  | { tool: 'WindowScreenshot'; region?: Region; controlled?: boolean }
  | { tool: 'WindowOperation' | 'TestWindow'; scope: string; windowAppId?: string; windowAction?: string; access?: WorkerAccess }
  | { tool: 'WindowHandoff'; uncertain?: boolean }
  | { tool: typeof workspaceCommandApproval; command: string; justification: string }
  | { tool: 'WindowsSandboxDiagnosis'; scope: string }
  | { tool: 'SidebarBrowser'; browserAction: string; browserTitle?: string; browserLabel?: string }
);
export interface QuestionPayload { questions: Questions; projectInstructionsPatch?: string }
interface Receipt {
  id: string;
  taskId: string;
  attemptInputId: string;
  workerId: string;
  workerName: string;
  toolUseId: string;
  createdAt: string;
  decidedAt?: string;
  group?: boolean;
}
export interface Entries {
  fileApprovals: Receipt & ApprovalPayload & { status: 'pending' | 'allowed' | 'denied' | 'cancelled' };
  userQuestions: Receipt & QuestionPayload & (
    | { status: 'pending' | 'cancelled' }
    | { status: 'answered'; answers: Answers }
  );
}
export type Collection = keyof Entries;
export type Receipts = { [K in Collection]?: Entries[K][] };
export interface InteractionTask extends Receipts, Pick<WorkerSessionRecord, 'id' | 'status' | 'origin' | 'attemptKind'> {
  workerId: string;
  workerName: string;
  conversationId: string;
  workspace: string;
  attemptConversationId?: string;
  projectExecutionId?: string;
  projectPlanning?: boolean | { draftId: string | null; lastExecutionId?: string | null };
  analysisOnly?: boolean;
  delegatedAccess?: WorkerAccess;
}

interface Worker { id: string; access: WorkerAccess }
interface Workspace { id: string; path: string }
export interface InteractionState extends ProjectPermissions {
  workers: readonly Worker[];
  members: readonly { conversationId: string; workerId: string }[];
  activeServiceRuns?: readonly string[];
  tasks: { get(id: string): InteractionTask | undefined; select(scope: TaskScope): InteractionTask[] };
}
export type InteractionPolicy = (draft: InteractionState, task: InteractionTask) => string | undefined;
export interface ActiveApproval { policy: string | undefined; getPolicy: InteractionPolicy }
export interface BrowserCheckOutcome { fingerprint?: string; failed: boolean }
export interface InteractionRuntime {
  controller: AbortController;
  access: WorkerAccess;
  promptId: string;
  cwd?: string;
  approvedFilePolicy?: string;
  activeApprovals?: Map<AbortController, ActiveApproval>;
  requestedInteractionTools?: Set<string>;
  browserCheckOutcomes?: Map<string, BrowserCheckOutcome>;
  health?: { resetFailures(reason: 'interaction'): void };
  primaryOutcome?: { status: 'completed' | 'failed' };
  hasAdditionalInput?: boolean;
}

export interface DecisionScope { id: string; conversationId: string; cwd: string; signal?: AbortSignal }
export interface AnswerInput extends DecisionScope {
  answers?: unknown;
  cancel?: boolean;
  expectedRunId?: string;
}

// The JS browser and window plugins own input validation and desktop transport.
interface VisualBindings extends Pick<ClaudeWorkerBindings, 'normalizeBrowserCheck' | 'browserCheckApprovalMs'> {
  attachments?: Pick<AttachmentStore, 'saveImage'>;
  browserCheckAction: 'BrowserCheck';
  browserCheckRunMs: number;
  browserFingerprint(value: string | Uint8Array): string;
  readBrowserResource(directory: string, path: string, signal: AbortSignal): Promise<Uint8Array>;
  checkBrowser?(request: { workspace: string; input: BrowserCheck; fingerprint: string }, signal: AbortSignal): Promise<{
    status: 'checked' | 'failed' | 'skipped'; reason?: string; path?: string;
    checks?: { width: number; viewportWidth: number; pageWidth: number; horizontalOverflow: boolean; missingImages: number }[];
    frames?: { base64: string; width: number }[];
  }>;
  playwrightInput(value: unknown): SiteCheck | undefined;
  playwrightApproval: 'PlaywrightCheck';
  playwrightRunMs: number;
  runPlaywrightCheck(check: SiteCheck, signal: AbortSignal, saveImage: AttachmentStore['saveImage']): Promise<{
    status: 'completed' | 'failed';
    viewports: (Size & { ok: boolean; overflow?: boolean; issue?: string; title?: string })[];
    frames: { data: Uint8Array; mediaType: 'image/jpeg'; attachment: ImageAttachmentRef }[];
  }>;
  captureTestWindow?(input: CaptureInput & { expectedHwnd?: string }, live: AbortSignal,
    approve: (target: CaptureInput, signal: AbortSignal) => Promise<boolean>): Promise<CaptureResult>;
  verifyWindowScreenshot(data: Buffer, width: number, height: number, region?: Region): Promise<void>;
  windowScreenshotApproval: 'WindowScreenshot';
  windowCheckApproval: 'TestWindow';
  windowsDiagnosisApproval: 'WindowsSandboxDiagnosis';
  sidebarBrowserApproval: 'SidebarBrowser';
  windowOperationApproval: 'WindowOperation';
  windowHandoff: 'WindowHandoff';
}

export interface WorkerInteractionDependencies extends VisualBindings,
  Pick<QuestionPolicy, 'normalizeWorkerQuestions' | 'normalizeWorkerAnswers'> {
  getState(): InteractionState;
  isClosed(): boolean;
  running: ReadonlyMap<string, InteractionRuntime>;
  localServices: Pick<ReturnType<typeof createLocalServices>, 'stop'>;
  workspaceTools?: WorkspaceTools;
  diagnostics?: { write(level: 'warn', code: 'app.worker.service-stop', info: { category: 'feature'; outcome: string }): void };
  registeredWorkspace(path: string): Workspace | undefined;
  usableWorkspace(path: string): Promise<string>;
  projectAccess(draft: InteractionState, conversationId: string, workspace?: Workspace): WorkerAccess;
  resolveWorker(draft: InteractionState, workerId: string): Worker | undefined;
  sessionWorker(worker: Worker, override?: { access?: WorkerAccess }): Worker;
  workerOverride(draft: InteractionState, conversationId: string, workerId: string): { access?: WorkerAccess } | undefined;
  workerAccess(draft: InteractionState, task: InteractionTask, worker: Worker, conversationId?: string, legacy?: boolean): WorkerAccess;
  transaction<T>(change: (draft: InteractionState) => T, committed?: (value: T) => void): Promise<T>;
  requireOpen(): void;
  getTask(draft: InteractionState, id: string): InteractionTask;
  publishWorker(task: InteractionTask): void;
}
