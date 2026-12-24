import { createProjectExecutionService } from '../../typed/worker/service-project-execution.js';
import type { Draft } from '../../typed/worker/service-task.js';

declare const deps: Parameters<typeof createProjectExecutionService>[0];
declare const draft: Draft;
const service = createProjectExecutionService(deps);
const scope = { conversationId: 'session', cwd: 'project' };
const plan = { summary: 'Plan', criteria: 'Checks pass' };
const version = { id: 'execution', revision: 1 };
void service.projectExecution(scope.conversationId, scope.cwd)?.history[0]?.id;
void service.projectExecutionDetails(scope.conversationId, scope.cwd, version.id).versions;
void service.prepareProjectStart({ ...scope, requestId: 'prepare', input: plan });
void service.requestProjectPlanning({ ...scope, requestId: 'plan', sourceRequests: [{ id: 'input', text: 'Build' }] });
void service.updateProjectExecution({ ...scope, input: { action: 'start', mode: 'automatic', ...plan } });
void service.updateProjectExecution({ ...scope, input: { action: 'accept', ...version, evidence: 'Tests passed' } });
const dispatch = service.dispatchProjectStage(draft, { workspace: scope.cwd, conversationId: scope.conversationId });
void dispatch({ access: 'read-only', workerId: 'reviewer', submissionId: 'submit', prompt: 'Review' }, version.id);

// @ts-expect-error a stage assignment must carry the authority for this delegation
void dispatch({ workerId: 'reviewer', submissionId: 'submit', prompt: 'Review' }, version.id);
// @ts-expect-error the planning request needs the source messages
void service.requestProjectPlanning({ ...scope, requestId: 'plan' });
// @ts-expect-error a new plan must include acceptance criteria
void service.prepareProjectStart({ ...scope, requestId: 'prepare', input: { summary: 'Plan' } });
// @ts-expect-error ending a project requires the observed revision
void service.updateProjectExecution({ ...scope, input: { action: 'end', id: 'execution' } });
// @ts-expect-error accepting a project must provide evidence
void service.updateProjectExecution({ ...scope, input: { action: 'accept', ...version } });
