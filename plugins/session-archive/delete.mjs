import { executorSessionId, isExecutorChild, isStandardExecutor, standardExecutorSessionId } from '../../src/official/executor-identity.mjs';
import { WorkerError } from '../../src/official/worker/errors.mjs';
import { bindArchiveDeletion } from './generated/delete.js';

export const createArchiveDeletion = bindArchiveDeletion({
  executorSessionId, isExecutorChild, isStandardExecutor, standardExecutorSessionId, WorkerError,
});
