import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-client-file-upload';
import type { WorkerModelSelection } from '../../typed/worker/models.js';
import { handleWorkerRequest, type WorkerRequestAdapters, type WorkerRequestView } from '../../typed/worker/native-requests.js';

interface View extends WorkerRequestView {
  label: string;
}
declare const view: View;
declare const request: Request;
declare const adapters: WorkerRequestAdapters<View>;
declare const ctx: Context;
declare const model: WorkerModelSelection;
const nativeServices: WorkerRequestAdapters<WorkerRequestView & { agent: Agent }>['ctx'] = ctx;
const response: Response | undefined = await handleWorkerRequest(request, 'session/prompt', adapters);
void [nativeServices, response];
adapters.setModel(view, { ...model, reasoningEffort: 'high' });
adapters.workers.validateWorkerModel({ ...model, reasoningEffort: 'high' });
// @ts-expect-error Native preflight requires the model ID as well as a provider.
adapters.workers.validateWorkerModel({ provider: 'responses' });
adapters.submitPrompt(view, [], 'id', request.signal, 'steer');
const item = { ...view.scope, itemId: 'user:id' };
adapters.workers.updateProjectQueue({ ...item, action: { kind: 'edit', content: [{ type: 'text', text: 'updated' }] } });
const resume = { ...view.scope, id: 'id', resumeFrom: 'task', signal: request.signal, resolveModel: adapters.resolveModel };
adapters.workers.createWorkerSession({ ...resume, mode: 'queue', fromProjectComposer: true });
// @ts-expect-error Only an actual request includes headers and an abort signal.
handleWorkerRequest('session/prompt', 'session/prompt', adapters);
// @ts-expect-error Resolution must return the complete view, including factory-owned fields.
const lookup: WorkerRequestAdapters<View>['requireActiveView'] = () => ({ agent: view.agent, scope: view.scope, direct: true });
// @ts-expect-error Worker prompts only support queue and steer delivery.
adapters.submitPrompt(view, [], 'id', request.signal, 'interrupt');
// @ts-expect-error Model selection needs the provider as well as the model.
adapters.setModel(view, { model: 'selected' });
// @ts-expect-error Model selection is redirected to the registered parent session.
adapters.ctx.sessionController.selectModel(model);
// @ts-expect-error Queue edits must provide replacement text.
adapters.workers.updateProjectQueue({ ...item, action: { kind: 'edit' } });
// @ts-expect-error Continue resumes the displayed project turn through the queue.
adapters.workers.createWorkerSession({ ...resume, mode: 'steer', fromProjectComposer: true });
// @ts-expect-error Only project composer requests may resume a project turn.
adapters.workers.createWorkerSession({ ...resume, mode: 'queue', fromProjectComposer: false });
// @ts-expect-error Retiring an upload binding requires its originating agent.
adapters.ctx.fileUploads.retirePrompt(view.scope, 'id');
