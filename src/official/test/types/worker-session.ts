import {
  assistantEntryId, interruptedAttempts, interruptedProjectTurn, latestNativeRecord, latestSessionContext, nativeSessionIds,
  pendingStatuses, projectWorkerId, resumeSessionId, sameModel, sessionFields, trackedTask, unsharedSessionIds, workerSessionId,
  type SessionModel, type WorkerSessionRecord,
} from '../../typed/worker/worker-session.js';

const model: SessionModel = { provider: 'fixture', model: 'model', protocol: 'openai-completions', routeId: 'route' };
const task = {
  id: 'task', workerId: projectWorkerId, origin: 'direct', status: 'interrupted', model,
  createdAt: 'start', updatedAt: 'stop', sessionId: 'session', archivedSessionIds: ['old'],
  chatInputs: [{ fromProjectComposer: true, resumeFrom: 'initial' }],
} satisfies WorkerSessionRecord;
const records = [task, { ...task, sessionId: 'new' }];
const workerId: string | undefined = workerSessionId(records);
const ordered: Set<string> = nativeSessionIds(records);
const disposable: Set<string> = unsharedSessionIds(records, [task]);
const latest: typeof task | undefined = latestNativeRecord(records);
const resumed: string | undefined = resumeSessionId(task, records);
const updated: WorkerSessionRecord = { ...task, ...sessionFields(task, resumed) };
const attempts = interruptedAttempts(records, 'task');
const request: string = attempts[0].chatInputs[0].resumeFrom;
const sample = latestSessionContext([{
  ...task, contextUsage: { sessionId: 'session', sampledAt: 'end', usedTokens: 1, contextWindow: 100 },
}], task.sessionId, model);
const total: number | undefined = sample?.usedTokens;
const entry: string = assistantEntryId('message', task.sessionId);
const canContinue: boolean | undefined = interruptedProjectTurn(task);
void [workerId, ordered, disposable, latest, updated, request, total, entry, canContinue,
  pendingStatuses.has(task.status), trackedTask(task), sameModel(model, undefined)];

// @ts-expect-error Session identity falls back to the creation time and task ID.
workerSessionId([{ id: 'task' }]);
// @ts-expect-error Archived SDK session IDs are strings.
nativeSessionIds([{ archivedSessionIds: [1] }]);
// @ts-expect-error Routes use the supported model protocols.
sameModel(model, { ...model, protocol: 'unknown' });
// @ts-expect-error Context recovery needs a sample timestamp.
latestSessionContext([{ contextUsage: { sessionId: 'session', usedTokens: 1 } }], 'session', model);
// @ts-expect-error A previous native record may be absent.
const active: string = latestNativeRecord(records).sessionId;
// @ts-expect-error An interrupted input links to a previous task by ID.
interruptedAttempts([{ id: 'task', chatInputs: [{ resumeFrom: true }] }], 'task');
// @ts-expect-error Background service readiness is not a Worker task status.
pendingStatuses.has('ready');
