import {
  ClaudeWorkerError, outputLimitMessage, WorkerError, WorkerMatchError,
} from '../../typed/worker/errors.js';
import {
  limitWorkerAccess, permitsWorkerAccess, workerAccessModes, type WorkerAccess,
} from '../../typed/worker/access.js';

const access: WorkerAccess = 'full-access';
const limited: WorkerAccess = limitWorkerAccess(access, 'workspace-write');
const allowed: boolean = permitsWorkerAccess(access, limited);
const message: string = outputLimitMessage;
const worker: WorkerError = new WorkerError(message);
const match: WorkerMatchError = new WorkerMatchError();
const claude: ClaudeWorkerError = new ClaudeWorkerError('failed');
const modes: readonly WorkerAccess[] = workerAccessModes;
void [worker, match, claude, modes, allowed];

// @ts-expect-error Access levels are a closed ordered set.
const invalidAccess: WorkerAccess = 'project-write';
// @ts-expect-error The helper returns an access level, not an arbitrary string.
const invalidResult: 'project-write' = limitWorkerAccess(access);
