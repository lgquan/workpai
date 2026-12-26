export const workerAccessModes = ['read-only', 'workspace-write', 'full-access'] as const;
export type WorkerAccess = (typeof workerAccessModes)[number];

export interface ProjectPermissions {
  lastProjectPermission: WorkerAccess;
  conversationPermissions: Record<string, WorkerAccess>;
}

function isWorkerAccess(value: unknown): value is WorkerAccess {
  return typeof value === 'string' && (workerAccessModes as readonly string[]).includes(value);
}

export function permitsWorkerAccess(granted: unknown, requested: unknown): requested is WorkerAccess {
  return isWorkerAccess(granted) && isWorkerAccess(requested)
    && workerAccessModes.indexOf(granted) >= workerAccessModes.indexOf(requested);
}

export function limitWorkerAccess(access: unknown, ...limits: readonly unknown[]): WorkerAccess {
  for (let index = workerAccessModes.length - 1; index >= 0; index--) {
    const mode = workerAccessModes[index];
    if ([access, ...limits].every(limit => limit === undefined || permitsWorkerAccess(limit, mode))) return mode;
  }
  return 'read-only';
}
