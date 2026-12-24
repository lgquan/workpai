import { workerChange, workerReadShape } from '../../../plugins/project-tasks/schema.mjs';
import { knowledgeGuidance, knowledgeTool } from '../knowledge.mjs';
import { knowledgeScopeShape, manageKnowledgeGuidance, manageKnowledgeShape, manageKnowledgeTool,
  readKnowledgeGuidance, readKnowledgeShape, readKnowledgeTool } from '../knowledge-tools.mjs';
import * as browserCheck from './browser-check.mjs';
import * as projectInstructions from './project-instructions.mjs';
import { bindProjectTools } from '../generated/worker/claude-project-tools.js';
import { bindBrowserCheck, bindTaskTools } from '../generated/worker/claude-task-tools.js';

export { jsonToolResult } from '../generated/worker/claude-tool-result.js';
export { createMemoryAgentTools, isProjectTool, memoryGuidance } from '../generated/worker/claude-project-tools.js';
export {
  browserGuidance, browserServerName, browserToolName, createPlanTools, parallelJobs, parallelToolName,
  planInstructions, sourceHistoryTool, sourceImageTool, submitPlanTool,
} from '../generated/worker/claude-task-tools.js';

export const createProjectTools = bindProjectTools({
  workerChange, workerReadShape, knowledgeGuidance, knowledgeTool, knowledgeScopeShape,
  readKnowledgeGuidance, readKnowledgeShape, readKnowledgeTool, manageKnowledgeGuidance, manageKnowledgeShape, manageKnowledgeTool,
});
export const createBrowserCheckServer = bindBrowserCheck(browserCheck);
export const createTaskTools = bindTaskTools(projectInstructions);
