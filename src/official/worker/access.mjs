export const workerAccessModes = ['read-only', 'workspace-write', 'full-access'];

export function permitsWorkerAccess(granted, requested) {
  return workerAccessModes.includes(requested)
    && workerAccessModes.indexOf(granted) >= workerAccessModes.indexOf(requested);
}

export function limitWorkerAccess(access, ...limits) {
  return workerAccessModes.findLast(mode => [access, ...limits].every(limit => limit === undefined || permitsWorkerAccess(limit, mode)))
    ?? 'read-only';
}
