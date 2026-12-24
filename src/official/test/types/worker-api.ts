import { bindWorkerApi, type WorkerRequestService } from '../../typed/worker/api.js';

declare const workers: WorkerRequestService;
declare const request: Request;
const handle = bindWorkerApi(() => true, 400_000);
const response: Promise<Response> = handle(workers, request);
workers.changeProjectPlan({ action: 'exit', cwd: 'project', signal: request.signal, conversationId: 'session' });
// @ts-expect-error a URL lacks the request headers, body and abort signal
handle(workers, request.url);
// @ts-expect-error an approval must be bound to the workspace resolved from the conversation
workers.decideFileApproval({ id: 'id', decision: 'allow', conversationId: 'session', signal: request.signal });
// @ts-expect-error the plan action must be a validated string
workers.changeProjectPlan({ action: ['enter'], cwd: 'project', signal: request.signal, conversationId: 'session' });
// @ts-expect-error session observations must release the borrowed view
handle(workers, request, { observeSession: async () => ({ header: { cwd: 'project' } }) });
