import { contextForRecord } from './context-usage.js';
import { WorkerError } from './errors.js';
import type { WorkerModelBinding, WorkerModelSelection } from './models.js';

export const projectWorkerId = 'workpai-project-worker';
export const projectWorkerName = 'WorkPai Worker';
export type WorkerTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export const pendingStatuses: ReadonlySet<WorkerTaskStatus> = new Set(['queued', 'running']);

export type SessionModel = WorkerModelSelection & Partial<Pick<WorkerModelBinding, 'routeId' | 'protocol'>>;
export interface WorkerSessionInput {
  fromProjectComposer?: boolean;
  manualCompact?: boolean;
  resumeFrom?: string;
}

export interface WorkerSessionRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: WorkerTaskStatus;
  workerId?: string;
  origin?: 'task' | 'direct';
  tracked?: boolean;
  workerSessionId?: string;
  sessionId?: string;
  archivedSessionIds?: readonly string[];
  sessionStartedAt?: string;
  attemptCreatedAt?: string;
  attemptKind?: 'legacy' | 'chat';
  model?: SessionModel;
  queueRemoved?: boolean;
  progress?: string;
  chatInputs?: readonly WorkerSessionInput[];
}

type SessionIdentity = Pick<WorkerSessionRecord, 'id' | 'createdAt' | 'workerSessionId'>;
type NativeSessions = Pick<WorkerSessionRecord, 'sessionId' | 'archivedSessionIds'>;
type SessionFields = NativeSessions & Pick<WorkerSessionRecord, 'sessionStartedAt'>;
type NativeRecord = Pick<WorkerSessionRecord, 'sessionId' | 'sessionStartedAt' | 'attemptCreatedAt' | 'updatedAt' | 'model'>;
type ContextRecord = Omit<NonNullable<Parameters<typeof contextForRecord>[0]>, 'chatInputs'>
  & Pick<WorkerSessionRecord, 'chatInputs' | 'model'>;
type ProjectTurn = Pick<WorkerSessionRecord, 'workerId' | 'origin' | 'chatInputs' | 'queueRemoved' | 'progress' | 'status'>;

export function trackedTask(task: Pick<WorkerSessionRecord, 'origin' | 'workerId' | 'tracked'>) {
  return task.origin !== 'direct' || (task.workerId === projectWorkerId && task.tracked === true);
}

// The WorkPai session survives changes of model and native session ID.
export function workerSessionId(records: readonly SessionIdentity[]): string | undefined {
  return records.find(record => record.workerSessionId)?.workerSessionId
    ?? records.reduce<SessionIdentity | undefined>((first, record) =>
      !first || record.createdAt < first.createdAt ? record : first, undefined)?.id;
}

// Archived segments precede the active one when timestamps tie in the transcript.
export function nativeSessionIds(records: readonly NativeSessions[]): Set<string> {
  const ids = records.flatMap(record => [...(record.archivedSessionIds ?? []), record.sessionId]);
  return new Set(ids.filter((id): id is string => Boolean(id)));
}

export function unsharedSessionIds(targets: readonly NativeSessions[], retained: readonly NativeSessions[]) {
  const shared = new Set(Array.from(nativeSessionIds(retained), id => id.toLowerCase()));
  const ids = nativeSessionIds(targets);
  for (const id of ids) {
    if (shared.has(id.toLowerCase())) ids.delete(id);
  }
  return ids;
}

export function assistantEntryId(messageId: string, sessionId: string) {
  return `assistant:${messageId}:${sessionId}`;
}

export function sameModel(left: SessionModel | undefined, right: SessionModel | undefined) {
  return left?.routeId === right?.routeId && left?.provider === right?.provider
    && left?.model === right?.model && left?.protocol === right?.protocol;
}

export function latestSessionContext(
  records: readonly ContextRecord[], sessionId: string | undefined, model: SessionModel | undefined,
) {
  const latest = records.reduce<ContextRecord | undefined>((previous, record) => {
    const sample = record.contextUsage;
    return sample && sample.sessionId === sessionId && sameModel(record.model, model)
      && (!previous?.contextUsage || sample.sampledAt >= previous.contextUsage.sampledAt) ? record : previous;
  }, undefined);
  return contextForRecord(latest);
}

export function latestNativeRecord<T extends NativeRecord>(records: readonly T[]): T | undefined {
  const startedAt = (record: T) => record.sessionStartedAt ?? record.attemptCreatedAt ?? record.updatedAt;
  return records.reduce<T | undefined>((latest, record) => record.sessionId && (!latest || startedAt(record) >= startedAt(latest))
    ? record : latest, undefined);
}

export function resumeSessionId(
  task: Pick<WorkerSessionRecord, 'attemptKind' | 'sessionId' | 'model'>, records: readonly NativeRecord[],
) {
  if (task.attemptKind === 'legacy' && task.sessionId) return task.sessionId;
  const prior = latestNativeRecord(records);
  return prior && sameModel(prior.model, task.model) ? prior.sessionId : undefined;
}

export function sessionFields(current: NativeSessions, sessionId: string | undefined): SessionFields {
  if (!sessionId) return {};
  const archive = current.sessionId && current.sessionId !== sessionId
    ? [...new Set([...(current.archivedSessionIds ?? []), current.sessionId])] : undefined;
  return { sessionId, sessionStartedAt: new Date().toISOString(), ...(archive && { archivedSessionIds: archive }) };
}

export function interruptedProjectTurn(task: ProjectTurn | undefined) {
  const first = task?.chatInputs?.[0];
  return task?.workerId === projectWorkerId && task.origin === 'direct' && first?.fromProjectComposer
    && !first.manualCompact && !task.queueRemoved && task.progress !== '排队消息已删除。'
    && ['cancelled', 'failed', 'interrupted'].includes(task.status);
}

// Walk consecutive Continue clicks back to the user's original request, even across restarts.
export function interruptedAttempts<T extends { id: string; chatInputs: readonly WorkerSessionInput[] }>(
  records: readonly T[], sourceId: string | undefined,
): T[] {
  const byId = new Map(records.map(record => [record.id, record]));
  const attempts: T[] = [];
  while (sourceId) {
    const source = byId.get(sourceId);
    if (!source) throw new WorkerError('无法找到中断的任务，请重新发送要求。', 409);
    attempts.push(source);
    byId.delete(sourceId);
    sourceId = source.chatInputs[0].resumeFrom;
  }
  return attempts.reverse();
}
