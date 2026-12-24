import type { UUID } from 'node:crypto';
import type { bindClaudeWorker } from '../../typed/worker/claude-worker.js';
import { createTaskExecutor } from '../../typed/worker/service-execute.js';
import type { ExecutionTask, TaskExecutorDependencies, TaskRuntime } from '../../typed/worker/service-execute-types.js';

declare const deps: TaskExecutorDependencies;
declare const task: ExecutionTask;
declare const runtime: TaskRuntime;
declare const attemptId: UUID;
declare const run: ReturnType<typeof bindClaudeWorker>['runClaudeWorker'];

const execute = createTaskExecutor(deps);
void execute(task, runtime);
// @ts-expect-error Each attempt owns an abort controller, not just its signal.
void execute(task, { ...runtime, controller: runtime.controller.signal });
// @ts-expect-error The executor cannot authorize an arbitrary tool access level.
void execute({ ...task, delegatedAccess: 'administrator' }, runtime);
// @ts-expect-error Read shutdown state at cancellation time, never from a captured value.
createTaskExecutor({ ...deps, isClosed: true });

const recovery = {
  attempt: 1 as const, attemptId, workspaceId: 'ws', resumeFrom: task.id, directory: task.workspace,
  access: runtime.access, retryAt: new Date().toISOString(), reason: 'HTTP_429', requests: 1, sdkRetries: 0, fallbacks: 0,
};
void deps.updateTask(task.id, { recovery, progress: '等待重试。' });
// @ts-expect-error The automatic recovery budget permits only one attempt.
void deps.updateTask(task.id, { recovery: { ...recovery, attempt: 2 } });
// @ts-expect-error The user-visible task status cannot be set to an SDK stage.
void deps.updateTask(task.id, { status: 'retrying-model' });
// @ts-expect-error Accumulated token counters must be numbers.
void deps.updateTask(task.id, { usage: { outputTokens: '2' } });

declare const request: Parameters<TaskExecutorDependencies['run']>[0];
void request.onEvent({ type: 'started', sessionId: 'native-session' });
void request.onEvent({ type: 'chat-turn', status: 'completed', inputIds: [attemptId], assistantIds: [] });
void request.onEvent({ type: 'progress', text: '检查工作区' });
// @ts-expect-error A settled turn must identify the inputs it answered.
void request.onEvent({ type: 'chat-turn', status: 'completed', assistantIds: [] });
// @ts-expect-error A completed SDK call reports output text, not a result object.
const wrongRun: TaskExecutorDependencies['run'] = async () => ({ text: { content: 'hello' } });
// Configured launches provide the model required by the Claude adapter.
if (request.model !== undefined) void run({ ...request, model: request.model });
