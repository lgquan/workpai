import type { WorkerRequestService } from '../../typed/worker/api.js';
import type { ClaudeWorkerOptions } from '../../typed/worker/claude-worker.js';
import {
  createWorkerInteractions, type InteractionTask, type InteractionRuntime, type WorkerInteractionDependencies,
} from '../../typed/worker/service-interactions.js';

declare const deps: WorkerInteractionDependencies;
declare const task: InteractionTask;
declare const runtime: InteractionRuntime;
declare const signal: AbortSignal;
const interactions = createWorkerInteractions(deps);
const { interactionPolicy, requestWorkerInteraction } = interactions;
const request = { toolUseId: 'tool-1', signal };
const scope = { conversationId: 'conversation', cwd: task.workspace, id: 'approval' };

// The SDK, MCP server and HTTP service use the same functions as the scheduler.
const callbacks: Pick<ClaudeWorkerOptions,
  'requestUserQuestions' | 'requestFileApproval' | 'requestCommandAccess' | 'checkBrowser' | 'checkSite' | 'captureTestWindow'> = {
  requestUserQuestions: input => interactions.requestUserQuestions(task, runtime, signal, input),
  requestFileApproval: input => interactions.requestFileApproval(task, runtime, signal, input),
  requestCommandAccess: (input, execute) => interactions.requestCommandApproval(task, runtime, signal, input, execute),
  checkBrowser: (input, toolSignal) => interactions.requestBrowserCheck(task, runtime, signal, input, toolSignal),
  checkSite: (input, toolSignal) => interactions.requestPlaywrightCheck(task, runtime, signal, input, toolSignal),
  captureTestWindow: (input, toolSignal) => interactions.requestWindowScreenshot(task, runtime, signal, input, toolSignal),
};
const api: Pick<WorkerRequestService, 'decideFileApproval' | 'answerUserQuestions'> = interactions;
void callbacks;
void api;

const allowed: Promise<boolean | undefined> = requestWorkerInteraction(task, runtime, signal, request,
  'fileApprovals', { tool: 'BrowserCheck', path: 'index.html', widths: [390] }, interactionPolicy);
const answers = requestWorkerInteraction(task, runtime, signal, request, 'userQuestions', {
  questions: [{ header: 'Scope', question: 'Continue?', multiSelect: false,
    options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }],
}, interactionPolicy);
void allowed;
void answers.then(rows => rows?.[0]?.selected[0]);
void interactions.decideFileApproval({ ...scope, decision: 'allow' });
void interactions.answerUserQuestions({ ...scope, expectedRunId: task.id, answers: [{ selected: ['Yes'] }] });
void interactions.liveInteractions(task, 'fileApprovals')[0]?.tool;
void interactions.liveInteractions(task, 'userQuestions')[0]?.questions;

// @ts-expect-error a question cannot be resolved as a boolean approval
const wrongAnswer: Promise<boolean | undefined> = answers;
// @ts-expect-error a file approval needs a path and tool, not a question payload
void requestWorkerInteraction(task, runtime, signal, request, 'fileApprovals', { questions: [] }, interactionPolicy);
// @ts-expect-error a command grant includes the command and its justification
void requestWorkerInteraction(task, runtime, signal, request, 'fileApprovals', { tool: 'WorkspaceCommand', path: 'root' }, interactionPolicy);
// @ts-expect-error a question receipt cannot include a tool destination
void interactions.liveInteractions(task, 'userQuestions')[0]?.path;
// @ts-expect-error approvals must carry the conversation and workspace
void interactions.decideFileApproval({ id: 'approval', decision: 'allow' });
// @ts-expect-error replies can be restricted only to a concrete run ID
void interactions.answerUserQuestions({ ...scope, expectedRunId: 1, cancel: true });
// @ts-expect-error the state is replaced after each commit and must be read through a getter
void createWorkerInteractions({ ...deps, getState: deps.getState() });
// @ts-expect-error a closed runtime cannot be represented by an arbitrary truthy value
void createWorkerInteractions({ ...deps, isClosed: () => 'closed' });
