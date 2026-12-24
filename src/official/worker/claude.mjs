import { bindClaudeWorker } from '../generated/worker/claude-worker.js';
import { knowledgeGuidance } from '../knowledge.mjs';
import { createBrowserCheckServer, createProjectTools, createTaskTools } from './claude-project-tools.mjs';
import { createNativeSkillTools, createSkillAuthorServer, manageSkillTool, skillGuidance } from './claude-skill-tools.mjs';
import { browserCheckApprovalMs, normalizeBrowserCheck } from './browser-check.mjs';
import { createEditPreflight, toolAttempt, toolDeliveryEvidence } from './delivery-evidence.mjs';
import { createHandoffServer } from './handoff.mjs';
import * as skillFiles from './skill-files.mjs';
import { normalizeWorkerAnswers, normalizeWorkerQuestions } from './user-questions.mjs';
import { projectInstructionsToolId, projectSetupGuidance } from './project-instructions.mjs';
import { nativeSkillInstructions, windowsDiagnosisSkill } from './native-skills.mjs';
import { displayToolArguments, isClaudeNoResponseMarker, recordedToolPreview } from './transcript.mjs';
import { createSidebarBrowserServer, isSidebarBrowserTool, sidebarBrowserGuidance, sidebarBrowserServer, sidebarScreenshotTool } from '../../../plugins/browser-control/tools.mjs';
import { createPlaywrightServer, createVisualToolResults, operateWindowInput, operateWindowTool, playwrightInput, playwrightServer, playwrightTool,
  presentScreenshotsTool, windowCheckInput, windowCheckTool, windowScreenshotTool, windowStopPreview } from '../../../plugins/playwright-check/tools.mjs';
import { normalizeWindowScreenshot } from '../../../plugins/playwright-check/regions.mjs';
import { screenshotSelection } from '../../../plugins/playwright-check/screenshots.mjs';

export { ClaudeWorkerError, outputLimitMessage } from './errors.mjs';
export { createSdkChatTranscript, sdkExecutionEvent, sdkInputs } from './claude-stream.mjs';
export { diagnoseAclTool, loadOfficeSkillTool, readSkillResourceTool } from './claude-skill-tools.mjs';
export { ClaudeContextWindowError, ClaudeSessionUnavailableError, sdkExecutionError, sdkSessionFailure } from '../generated/worker/claude-failures.js';
export { runClaudeMemoryAgent } from '../generated/worker/claude-memory-agent.js';

export const { listClaudeWorkerSkills, runClaudeWorker } = bindClaudeWorker({
  knowledgeGuidance, createBrowserCheckServer, createProjectTools, createTaskTools,
  createNativeSkillTools, createSkillAuthorServer, manageSkillTool, skillGuidance, skillFiles,
  browserCheckApprovalMs, normalizeBrowserCheck, createEditPreflight, toolAttempt, toolDeliveryEvidence,
  createHandoffServer, normalizeWorkerAnswers, normalizeWorkerQuestions, projectInstructionsToolId, projectSetupGuidance,
  nativeSkillInstructions, windowsDiagnosisSkill, displayToolArguments, isClaudeNoResponseMarker, recordedToolPreview,
  createSidebarBrowserServer, isSidebarBrowserTool, sidebarBrowserGuidance, sidebarBrowserServer, sidebarScreenshotTool,
  createPlaywrightServer, createVisualToolResults, operateWindowInput, operateWindowTool, playwrightInput, playwrightServer,
  playwrightTool, presentScreenshotsTool, windowCheckInput, windowCheckTool, windowScreenshotTool, windowStopPreview,
  normalizeWindowScreenshot, screenshotSelection,
});
