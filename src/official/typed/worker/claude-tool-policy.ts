import type { McpSdkServerConfigWithInstance, Options } from '@anthropic-ai/claude-agent-sdk';
import { attachmentReadInput, readAttachmentToolName, type TaskFileAccess } from './attachments.js';
import type { createClaudeBackground } from './claude-background.js';
import { askUserQuestionTool, writeTools, type ToolPolicy } from './claude-permissions.js';
import { isProjectTool } from './claude-project-tools.js';
import { serviceTool, type LocalServiceScope } from './claude-services.js';
import { diagnoseAclTool, loadOfficeSkillTool, readSkillResourceTool, skillToolActions, type bindSkillTools } from './claude-skill-tools.js';
import {
  browserToolName, parallelJobs, parallelToolName, sourceHistoryTool, sourceImageTool, submitPlanTool,
  type bindBrowserCheck, type TaskToolOptions,
} from './claude-task-tools.js';
import {
  backgroundTools, projectDirectoryTools, readTools, sharedTools, skillNamespace, toolInput, toolsOutsideTask,
  unrestrictedExecutionTools, type bindActivityTarget,
} from './claude-tool-access.js';
import { clockToolName } from './clock.js';
import { helpInput, helpTool } from './claude-help.js';
import { handoffToolName } from './handoff.js';
import { historySaveInput } from './history-save.js';
import type { OfficeName } from './office.js';
import {
  applyPatchTool, historySaveTool, officeToolInput, unavailableOfficeTools, workspaceCommandTool,
  workspaceServerName, workspaceToolInput, type WorkspaceServerOptions,
} from './workspace-mcp.js';

type SkillTools = ReturnType<typeof bindSkillTools>;
type AuthorOptions = Parameters<SkillTools['createSkillAuthorServer']>[0];
type VisualToolNames = Parameters<typeof bindActivityTarget>[0];
type BrowserInput = NonNullable<ReturnType<Parameters<typeof bindBrowserCheck>[0]['normalizeBrowserCheck']>>;
type WindowInput = { title: string; action: 'inspect' | 'invoke' | 'setValue' | 'select' | 'scroll' };
type OperationInput = WindowInput | { title: string; action: 'handoff' };
type CaptureInput = { title: string };
type SiteInput = { url: string };
type Screenshots = { revoke(source: string): void };
type VisualCheck<Input> = (input: Input, signal?: AbortSignal) => Promise<unknown>;

// The JS plugins own the full schemas. Only require the fields used by the Worker.
export interface ToolPolicyBindings extends VisualToolNames {
  manageSkillTool: SkillTools['manageSkillTool'];
  projectInstructionsToolId: string;
  presentScreenshotsTool: string;
  operateWindowInput(input: unknown): OperationInput | undefined;
  windowCheckInput(input: unknown): WindowInput | undefined;
  normalizeWindowScreenshot(input: unknown): CaptureInput | undefined;
  screenshotSelection(input: unknown): { images: { id: string; label?: string }[]; layout: 'gallery' | 'grid' } | undefined;
  normalizeBrowserCheck(input: unknown): Pick<BrowserInput, keyof BrowserInput> | undefined;
  playwrightInput(input: unknown): SiteInput | undefined;
  isSidebarBrowserTool(name: string): boolean;
}

export interface ToolPolicyOptions extends
  Pick<WorkspaceServerOptions, 'workspace' | 'signal' | 'access' | 'history' | 'requestCommandAccess'>,
  Pick<TaskToolOptions, 'continuation' | 'startParallelWork' | 'proposeProjectInstructions'> {
  projectWorker: boolean;
  reviewPlan: boolean;
  canAskQuestions: boolean;
  askFileApproval: boolean;
  canCheckBrowser: boolean;
  skills: readonly string[];
  bundledSkills?: readonly string[];
  projectSkills?: AuthorOptions['projectSkills'];
  skillManager?: AuthorOptions['skillManager'];
  onHelpLookup?: (matched: boolean) => void;
  hasSkill(id: string): boolean;
  skillResources: ReadonlyMap<string, string>;
  nativeTools: Pick<ReturnType<SkillTools['createNativeSkillTools']>, 'inputFor'>;
  projectTools: { access: ReadonlyMap<string, 'read' | 'write'> };
  background?: ReturnType<typeof createClaudeBackground>;
  services?: Pick<LocalServiceScope, 'manage'>;
  handoffOpen(): boolean;
  files?: TaskFileAccess;
  windowOperation?: VisualCheck<OperationInput> | false;
  windowCheck?: VisualCheck<WindowInput> | false;
  playwright?: McpSdkServerConfigWithInstance | false;
  captureTestWindow?: VisualCheck<CaptureInput>;
  screenshots?: Screenshots;
  currentScreenshots(): Screenshots | undefined;
  connectors?: { tools: { has(name: string): boolean } };
  siteCheck?: VisualCheck<SiteInput> | false;
  sidebarBrowser?: (operation: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  workspaceTools?: WorkspaceServerOptions['tools'];
  officeNames: readonly OfficeName[];
}

export function bindToolPolicy({
  manageSkillTool, projectInstructionsToolId, operateWindowTool, operateWindowInput, windowCheckTool, windowCheckInput,
  windowScreenshotTool, normalizeWindowScreenshot, presentScreenshotsTool, screenshotSelection, normalizeBrowserCheck,
  playwrightTool, playwrightInput, isSidebarBrowserTool,
}: ToolPolicyBindings) {
  return function createToolPolicy({
    workspace, signal, access, projectWorker, proposeProjectInstructions, reviewPlan, canAskQuestions, askFileApproval,
    skills, bundledSkills, projectSkills, background, services, nativeTools, skillManager, onHelpLookup, projectTools, hasSkill, skillResources,
    handoffOpen, files, windowOperation, windowCheck, playwright, captureTestWindow, currentScreenshots, connectors,
    canCheckBrowser, siteCheck, sidebarBrowser, startParallelWork, continuation, history, workspaceTools,
    requestCommandAccess, officeNames, screenshots,
  }: ToolPolicyOptions) {
    const fullAccess = access === 'full-access' && !reviewPlan;
    const allowedSkillActions = skillToolActions(reviewPlan, Boolean(projectSkills));
    const tools: NonNullable<Options['tools']> = proposeProjectInstructions || reviewPlan
      ? [...readTools, ...(canAskQuestions ? [askUserQuestionTool] : []), ...(reviewPlan && projectSkills ? ['Skill'] : [])]
      : fullAccess ? { type: 'preset', preset: 'claude_code' } : [
        ...readTools, ...sharedTools,
        ...(access === 'workspace-write' || askFileApproval ? writeTools : []),
        ...(canAskQuestions ? [askUserQuestionTool] : []),
        ...(skills.length || projectSkills ? ['Skill'] : []),
      ];
    const disallowedTools: NonNullable<Options['disallowedTools']> = [
      ...toolsOutsideTask,
      ...(background && fullAccess ? [] : backgroundTools),
      ...(services ? [] : [serviceTool]),
      ...(reviewPlan ? ['ExitPlanMode', 'EnterPlanMode', 'Agent', ...writeTools] : []),
      ...unavailableOfficeTools(officeNames),
      ...(history ? [] : [historySaveTool]),
      ...(windowCheck ? [] : [windowCheckTool]),
      ...(windowOperation ? [] : [operateWindowTool]),
      ...(playwright && captureTestWindow ? [] : [windowScreenshotTool]),
      ...(screenshots ? [] : [presentScreenshotsTool]),
      ...(projectWorker && fullAccess ? projectDirectoryTools : []),
      ...(fullAccess ? [] : unrestrictedExecutionTools),
      ...(access === 'read-only' && !askFileApproval ? writeTools : []),
      ...(canAskQuestions ? [] : [askUserQuestionTool]),
    ];

    // Re-evaluate plugin mounts for each request, including after manage_skills/use and on resume.
    const prefix = skillNamespace + ':';
    const canUseSkill = (skill: string) => !proposeProjectInstructions && (skill.startsWith(prefix)
      ? hasSkill(skill.slice(prefix.length)) : !reviewPlan && Boolean(bundledSkills?.includes(skill)));
    const decisionFor: ToolPolicy['decide'] = async (name, input) => {
      if (projectWorker && projectDirectoryTools.includes(name)) return undefined;
      if (signal.aborted) return undefined;
      if (name === 'Skill') return typeof input.skill === 'string' && canUseSkill(input.skill) ? input : undefined;
      if (name === helpTool) {
        if (!projectSkills) return undefined;
        if (!helpInput(input)) {
          onHelpLookup?.(false);
          return undefined;
        }
      }
      if (name === serviceTool) return services && input;
      if (backgroundTools.includes(name) && (!background || !fullAccess || input?.persistent)) return undefined;
      if (name === loadOfficeSkillTool || name === diagnoseAclTool || name === readSkillResourceTool) {
        return nativeTools.inputFor(name, input);
      }
      if (name === manageSkillTool) {
        return skillManager && !proposeProjectInstructions && allowedSkillActions.some(action => action === input?.action) ? input : undefined;
      }
      if (reviewPlan) {
        if (projectTools.access.get(name) !== 'read' && !readTools.includes(name) && ![
          submitPlanTool, readAttachmentToolName, sourceHistoryTool, sourceImageTool, clockToolName, helpTool,
        ].includes(name)) return undefined;
        if (name === submitPlanTool) return input;
        if (readTools.includes(name)) {
          return toolInput(workspace, hasSkill, skillResources, 'read-only', name, input).catch(() => undefined);
        }
      }
      if (proposeProjectInstructions) {
        if (name === projectInstructionsToolId) return input;
        if (!readTools.includes(name)) return undefined;
      }
      if (name === handoffToolName) return handoffOpen() && input ? input : undefined;
      if (name === readAttachmentToolName) return files && attachmentReadInput(input);
      if (name === operateWindowTool) return windowOperation && operateWindowInput(input);
      if (name === windowCheckTool) return windowCheck && windowCheckInput(input);
      if (name === windowScreenshotTool) return playwright && captureTestWindow && normalizeWindowScreenshot(input);
      if (name === presentScreenshotsTool) return currentScreenshots() && screenshotSelection(input);
      if (connectors?.tools.has(name)) return input;
      if (name === browserToolName) return canCheckBrowser && normalizeBrowserCheck(input);
      if (name === playwrightTool) return siteCheck && playwrightInput(input);
      if (isSidebarBrowserTool(name)) return sidebarBrowser && input;
      if (name === parallelToolName) return startParallelWork && parallelJobs.safeParse(input?.jobs).success && input;
      if (name === sourceHistoryTool) return continuation && input;
      if (name === sourceImageTool) return continuation?.image && input;
      if (isProjectTool(name)) return projectTools.access.has(name) && input;
      if (name === historySaveTool) return history && historySaveInput.safeParse(input).data;
      if (name === applyPatchTool || name === workspaceCommandTool) {
        return workspaceToolInput(name, input, access, workspaceTools, requestCommandAccess);
      }
      if (name.startsWith(`mcp__${workspaceServerName}__`)) return officeToolInput(name, input, officeNames);
      return toolInput(workspace, hasSkill, skillResources, access, name, input).catch(() => undefined);
    };
    return { tools, disallowedTools, decisionFor, canUseSkill };
  };
}
