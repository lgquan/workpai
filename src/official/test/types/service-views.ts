import { createWorkerViews } from '../../typed/worker/service-views.js';
import type { ViewTask, WorkerViewDependencies } from '../../typed/worker/service-views-types.js';
import type { WorkerMessageRow } from '../../typed/worker/worker-history.js';
import { projectWorkerId } from '../../typed/worker/worker-session.js';

declare const dependencies: WorkerViewDependencies;
declare const tasks: ViewTask[];
const worker = createWorkerViews(dependencies);
const { views } = worker;
const cwd = 'D:/workspace';
const conversationId = 'project-session';
const scope = { conversationId, cwd, workerId: projectWorkerId };
const signal = new AbortController().signal;
const configuration = { name: 'Reviewer', role: 'review', prompt: 'Review changes.' };

worker.projectRun(cwd, conversationId, 'run');
worker.projectActivity(cwd, new Set([conversationId]));
worker.listTasks(conversationId, cwd);
worker.workerFocus(tasks);
worker.requireWorker(tasks, 'worker-session');
worker.planState(dependencies.getState(), conversationId);
const messages: Promise<WorkerMessageRow[]> = worker.workerEntries(tasks, cwd, signal, { view: 'memory' });
void messages;
void views.snapshot(conversationId, cwd);
void views.readWorkerSession({ ...scope, signal, transcriptCache: new Map() });
void views.readProjectMemoryHistory(conversationId, cwd);
void views.snapshotProjectConversation(conversationId, cwd, signal, 'message');
void views.createPersonalWorker({ ...scope, configuration, requestId: 'request', access: 'workspace-write' });
void views.saveWorker(undefined, { ...configuration, access: 'read-only' });
void views.saveWorkerGroup(undefined, { name: 'Reviewers', workerIds: ['worker'] });
void views.addSessionWorkerGroup(conversationId, 'group', cwd, signal);
void views.addSessionMember(conversationId, 'worker', cwd);
void views.saveSessionWorker(conversationId, projectWorkerId, cwd, { access: 'inherit', model: null }, true);
void views.saveTemporaryWorker({ ...scope, taskId: 'run', reminder: 'mute' });
void views.hasPendingConversationWork(conversationId);

// @ts-expect-error a workspace's active sessions must support membership checks
worker.projectActivity(cwd, [conversationId]);
// @ts-expect-error full chat history may include tools and commands
const chatMessages: Promise<WorkerMessageRow[]> = worker.workerEntries(tasks, cwd);
// @ts-expect-error use an explicit history view
void worker.workerEntries(tasks, cwd, signal, { view: 'summary' });
// @ts-expect-error a session lookup requires its worker identity
void views.readWorkerSession({ conversationId, cwd });
// @ts-expect-error the transcript cache is keyed by session ID
void views.readWorkerSession({ ...scope, transcriptCache: new Map<number, string>() });
// @ts-expect-error personal creation cannot grant full access
void views.createPersonalWorker({ ...scope, configuration, requestId: 'request', access: 'full-access' });
// @ts-expect-error worker defaults cannot use the session-only inherit value
void views.saveWorker(undefined, { ...configuration, access: 'inherit' });
// @ts-expect-error group membership consists of IDs
void views.saveWorkerGroup(undefined, { name: 'Reviewers', workerIds: [configuration] });
// @ts-expect-error dismissing the reminder must choose skip or mute
void views.saveTemporaryWorker({ ...scope, taskId: 'run', reminder: 'always' });
// @ts-expect-error a view must query the live task map
createWorkerViews({ ...dependencies, running: [] });
