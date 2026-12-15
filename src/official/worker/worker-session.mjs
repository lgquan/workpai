import { contextForRecord } from './context-usage.mjs';
import { WorkerError } from './errors.mjs';

export const projectWorkerId = 'workpai-project-worker';
export const projectWorkerName = 'WorkPai Worker';
export const pendingStatuses = new Set(['queued', 'running']);

export function trackedTask(task) {
  return task.origin !== 'direct' || (task.workerId === projectWorkerId && task.tracked === true);
}

// The WorkPai session survives changes of model and native session ID.
export function workerSessionId(records) {
  return records.find(record => record.workerSessionId)?.workerSessionId
    ?? records.reduce((first, record) => !first || record.createdAt < first.createdAt ? record : first, undefined)?.id;
}

// Archived segments precede the active one when timestamps tie in the transcript.
export function nativeSessionIds(records) {
  return new Set(records.flatMap(record => [...(record.archivedSessionIds ?? []), record.sessionId]).filter(Boolean));
}

export function unsharedSessionIds(targets, retained) {
  const shared = new Set(Array.from(nativeSessionIds(retained), id => id.toLowerCase()));
  const ids = nativeSessionIds(targets);
  for (const id of ids) {
    if (shared.has(id.toLowerCase())) ids.delete(id);
  }
  return ids;
}

export function assistantEntryId(messageId, sessionId) {
  return `assistant:${messageId}:${sessionId}`;
}

export function sameModel(left, right) {
  return left?.routeId === right?.routeId && left?.provider === right?.provider
    && left?.model === right?.model && left?.protocol === right?.protocol;
}

export function latestSessionContext(records, sessionId, model) {
  const latest = records.reduce((previous, record) => {
    const sample = record.contextUsage;
    return sample && sample.sessionId === sessionId && sameModel(record.model, model)
      && (!previous || sample.sampledAt >= previous.contextUsage.sampledAt) ? record : previous;
  }, undefined);
  return contextForRecord(latest);
}

export function latestNativeRecord(records) {
  const startedAt = record => record.sessionStartedAt ?? record.attemptCreatedAt ?? record.updatedAt;
  return records.reduce((latest, record) => record.sessionId && (!latest || startedAt(record) >= startedAt(latest))
    ? record : latest, undefined);
}

export function resumeSessionId(task, records) {
  if (task.attemptKind === 'legacy' && task.sessionId) return task.sessionId;
  const prior = latestNativeRecord(records);
  return prior && sameModel(prior.model, task.model) ? prior.sessionId : undefined;
}

export function sessionFields(current, sessionId) {
  if (!sessionId) return {};
  const archive = current.sessionId && current.sessionId !== sessionId
    ? [...new Set([...(current.archivedSessionIds ?? []), current.sessionId])] : undefined;
  return { sessionId, sessionStartedAt: new Date().toISOString(), ...(archive && { archivedSessionIds: archive }) };
}

export function interruptedProjectTurn(task) {
  const first = task?.chatInputs?.[0];
  return task?.workerId === projectWorkerId && task.origin === 'direct' && first?.fromProjectComposer
    && !first.manualCompact && !task.queueRemoved && task.progress !== '排队消息已删除。'
    && ['cancelled', 'failed', 'interrupted'].includes(task.status);
}

// Walk consecutive Continue clicks back to the user's original request, even across restarts.
export function interruptedAttempts(records, sourceId) {
  const byId = new Map(records.map(record => [record.id, record]));
  const attempts = [];
  while (sourceId) {
    const source = byId.get(sourceId);
    if (!source) throw new WorkerError('无法找到中断的任务，请重新发送要求。', 409);
    attempts.push(source);
    byId.delete(sourceId);
    sourceId = source.chatInputs[0].resumeFrom;
  }
  return attempts.reverse();
}
