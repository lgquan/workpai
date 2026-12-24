import { prepareTransientSession } from './transient-session.mjs';
import { bindWorkspaceTools } from '../generated/worker/dsh-workspace-tools.js';

export const createWorkerWorkspaceTools = bindWorkspaceTools({
  prepareTransientSession,
  executePatch(tools, batch) { return tools.execute(batch); },
});
