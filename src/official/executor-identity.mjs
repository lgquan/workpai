import { createHash } from 'node:crypto';

export function executorSessionId(parentId) {
  return 'workpai-executor-' + createHash('sha256').update(parentId).digest('hex').slice(0, 32);
}

export function standardExecutorSessionId(parentId) {
  return 'workpai-standard-executor-' + createHash('sha256').update(parentId).digest('hex').slice(0, 32);
}

export function isStandardExecutor(header, parentId = header?.parentSession) {
  return typeof parentId === 'string' && header?.origin === undefined && header.parentSession === parentId
    && header.isSeeded === false && header.agentPreset === 'standard' && header.id === standardExecutorSessionId(parentId);
}

export function isExecutorChild(header, parentId = header?.parentSession) {
  return isStandardExecutor(header, parentId) || (typeof parentId === 'string' && header?.origin === 'subagent'
    && header.parentSession === parentId && header.isSeeded === false && header.id === executorSessionId(parentId));
}
