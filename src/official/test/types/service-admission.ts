import { createWorkerAdmission, type WorkerAdmissionDependencies } from '../../typed/worker/service-admission.js';
import { projectWorkerId } from '../../typed/worker/worker-session.js';

declare const dependencies: WorkerAdmissionDependencies;
const admission = createWorkerAdmission(dependencies);
const scope = { conversationId: 'session', cwd: 'D:/project' };
const worker = { ...scope, workerId: projectWorkerId };
const message = { id: '00000000-0000-4000-8000-000000000001', text: '继续' };
const signal = new AbortController().signal;
const resolveModel = () => ({ provider: 'local', model: 'configured' });
const itemId = `user:${message.id}`;

void admission.runProjectWorker({ ...scope, ...message, signal, resolveModel });
void admission.createWorkerSession({ ...worker, ...message, mode: 'queue', accessLimit: 'read-only' });
void admission.sendWorkerMessage({ ...worker, id: 'worker-session', messageId: message.id, text: message.text });
void admission.delegateProjectMessage({ ...scope, ...message, workspaceId: 'project', model: resolveModel() });
void admission.steerProjectRun({ ...scope, ...message, workspaceId: 'project', runId: 'active' });
void admission.stopProjectRun({ ...scope, runId: 'active', signal });
void admission.stopWorker(worker);
void admission.changeProjectPlan({ ...scope, action: 'enter' });
void admission.changeProjectPlan({ ...scope, action: 'approve', reviewId: 'plan' });
void admission.changeProjectPlan({ ...scope, action: 'feedback', reviewId: 'plan', feedback: '再做复核' });
void admission.updateProjectQueue({ ...scope, itemId, action: { kind: 'edit', content: [{ type: 'text', text: '补充' }] } });
void admission.updateProjectQueue({ ...scope, itemId, action: { kind: 'steer' } });
void admission.sendWorkerVoice({ ...worker, ...message, signal, onSpeech(update) {
  if (update.type === 'text') update.text.trim();
} });
void admission.readProjectVoiceActivity(scope);
void admission.withdrawProjectVoiceInput({ ...scope, taskId: message.id, signal });
void admission.stopProjectVoiceTask({ ...scope, taskId: message.id, signal });

// @ts-expect-error a project approval must identify the reviewed proposal
void admission.changeProjectPlan({ ...scope, action: 'approve' });
// @ts-expect-error feedback must include a revision request
void admission.changeProjectPlan({ ...scope, action: 'feedback', reviewId: 'plan' });
// @ts-expect-error steering from a delegation must target a particular run
void admission.steerProjectRun({ ...scope, ...message, workspaceId: 'project' });
// @ts-expect-error queue edits require text blocks
void admission.updateProjectQueue({ ...scope, itemId, action: { kind: 'edit', content: ['text'] } });
// @ts-expect-error worker access cannot exceed the three supported modes
void admission.createWorkerSession({ ...worker, ...message, accessLimit: 'admin' });
// @ts-expect-error model selection requires a provider
void admission.runProjectWorker({ ...scope, ...message, resolveModel: () => ({ model: 'configured' }) });
// @ts-expect-error the voice acceptance callback receives the queue flag
void admission.sendWorkerVoice({ ...worker, ...message, onAccepted: (queued: string) => queued });
// @ts-expect-error stopping a live voice task requires a cancellation signal
void admission.stopProjectVoiceTask({ ...scope, taskId: message.id });
// @ts-expect-error admission must read the latest state at the transaction boundary
createWorkerAdmission({ ...dependencies, getState: dependencies.getState() });
