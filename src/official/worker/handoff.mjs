import { maxProjectCriteria } from '../project-execution.mjs';
import { bindHandoff } from '../generated/worker/handoff.js';

export { handoffGuidance, handoffServerName, handoffToolName } from '../generated/worker/handoff.js';
export const { createHandoffServer, parseWorkerHandoff } = bindHandoff(maxProjectCriteria);
