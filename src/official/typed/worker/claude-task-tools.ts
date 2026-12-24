import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { jsonToolResult, toolError, toolSignal } from './claude-tool-result.js';
import { ClaudeWorkerError } from './errors.js';

const parallelServer = 'workpai_parallel';
export const parallelToolName = `mcp__${parallelServer}__start_work`;
const continuationServer = 'workpai_source_chat';
export const sourceHistoryTool = `mcp__${continuationServer}__read_history`;
export const sourceImageTool = `mcp__${continuationServer}__read_image`;
export const parallelJobs = z.array(z.strictObject({
  title: z.string().trim().min(1).max(80), task: z.string().trim().min(1).max(1600),
})).min(1).max(6);
const planServer = 'workpai_planning';
const submitPlan = 'submit_plan';
export const submitPlanTool = `mcp__${planServer}__${submitPlan}`;
export const planInstructions = '先用只读工具调查和澄清需求。向 WorkPai 的 submit_plan 提交完整 Markdown 方案，包含范围、步骤、验收和未决事项。使用此工具代替 Claude 的计划文件和 ExitPlanMode。提交成功后结束本轮，等待用户在方案卡审核。';
export const browserServerName = 'workpai_browser';
export const browserToolName = `mcp__${browserServerName}__check_local_page`;
export const browserGuidance = `需要在浏览器验收本次任务的工作区 HTML 时，直接调用 ${browserToolName}。`
  + '它会在用户批准后返回布局结果和截图。页面改完后可申请一次复查，只修改 CSS 或 JavaScript 时使用 recheck。已批准的检查失败后，排除原因再申请一次。用户拒绝或取消时说明未验证的部分。';

interface BrowserCheck {
  path: string;
  widths: number[];
  recheck?: true;
}
type CheckBrowser = (options: BrowserCheck, signal?: AbortSignal) => Promise<{
  status: string; reason?: string; frames?: { data: Uint8Array; mediaType: string; attachment: unknown }[];
}>;
interface BrowserAdapter {
  browserCheckApprovalMs: number;
  browserCheckRunMs: number;
  normalizeBrowserCheck(input: unknown): BrowserCheck | undefined;
}
interface ProjectInstructions {
  projectInstructionsServer: string;
  projectInstructionsTool: string;
  maxProjectInstructionsPatch: number;
}
type RecordMutation = (path: string, signal?: AbortSignal) => Promise<void>;
export interface TaskToolOptions {
  continuation?: {
    history(offset: number): { text: string; nextOffset?: number };
    image?(id: number): Promise<{ data: string; media_type: string }>;
  };
  startParallelWork?: (jobs: z.infer<typeof parallelJobs>, signal?: AbortSignal) => unknown;
  proposeProjectInstructions?: (patch: string, beforeSave?: RecordMutation) => unknown;
  recordMutation?: RecordMutation;
}

const browserShape = {
  path: z.string().describe('Workspace-relative HTML path using forward slashes, for example site/index.html.'),
  widths: z.array(z.number().int().min(320).max(1920)).min(1).max(5).optional()
    .describe('Viewport widths in CSS pixels. Defaults to 1440, 1024, 768, 390, 360.'),
  recheck: z.boolean().optional().describe('Run one follow-up check after editing only the page assets, such as CSS or JavaScript.'),
};
interface VisualResults {
  imageHandler(
    run: CheckBrowser, parse: BrowserAdapter['normalizeBrowserCheck'], label: string,
  ): SdkMcpToolDefinition<typeof browserShape>['handler'];
}

export function bindBrowserCheck({ browserCheckApprovalMs, browserCheckRunMs, normalizeBrowserCheck }: BrowserAdapter) {
  return function createBrowserCheckServer(checkBrowser: CheckBrowser, { imageHandler }: VisualResults) {
    return createSdkMcpServer({
      name: browserServerName, alwaysLoad: true, timeout: browserCheckApprovalMs + browserCheckRunMs + 5000,
      tools: [tool('check_local_page',
        'Render a local workspace HTML page, check horizontal overflow and return viewport screenshots. The host requests approval unless the session has full access. Only local page assets are loaded. Recheck the final version after editing.',
        browserShape, imageHandler(checkBrowser, normalizeBrowserCheck, '本地网页检查'), { annotations: { openWorldHint: false } })],
    });
  };
}

export function createPlanTools(submit: (markdown: string) => void) {
  return { [planServer]: createSdkMcpServer({ name: planServer, alwaysLoad: true,
    tools: [tool(submitPlan, planInstructions, { markdown: z.string().trim().min(1).max(24_000) }, async ({ markdown }) => {
      submit(markdown);
      return { content: [{ type: 'text', text: '方案已提交，等待用户审核。' }] };
    })],
  }) };
}

export function bindTaskTools({ maxProjectInstructionsPatch, projectInstructionsServer, projectInstructionsTool }: ProjectInstructions) {
  return function createTaskTools({
    continuation, startParallelWork, proposeProjectInstructions, recordMutation,
  }: TaskToolOptions) {
    return {
      ...(continuation && { [continuationServer]: createSdkMcpServer({
        name: continuationServer, alwaysLoad: true,
        tools: [tool('read_history', 'Read the public source conversation, starting at offset 0. Use nextOffset to read more.',
          { offset: z.int().nonnegative().optional() }, jsonToolResult(({ offset = 0 }) => continuation.history(offset)),
          { annotations: { readOnlyHint: true } }),
        ...(continuation.image ? [tool('read_image', 'Read an image attached to the source conversation by its inherited image ID.',
          { id: z.int().positive() }, async ({ id }) => {
            try {
              if (!continuation.image) throw new ClaudeWorkerError('找不到这张来源图片。');
              const { data, media_type: mimeType } = await continuation.image(id);
              return { content: [{ type: 'image', data, mimeType }] };
            } catch (error) { return toolError(error); }
          }, { annotations: { readOnlyHint: true } })] : [])],
      }) }),
      ...(startParallelWork && { [parallelServer]: createSdkMcpServer({
        name: parallelServer, alwaysLoad: true, timeout: 240_000,
        tools: [tool('start_work', 'Start separate working copies for project changes the user explicitly asked to run independently or concurrently.',
          { jobs: parallelJobs }, async (input, context) => {
            const { data } = parallelJobs.safeParse(input?.jobs);
            return jsonToolResult(() => {
              if (!data) throw new ClaudeWorkerError('请提交有效的独立事项。');
              return startParallelWork(data, toolSignal(context));
            })();
          })],
      }) }),
      ...(proposeProjectInstructions && { [projectInstructionsServer]: createSdkMcpServer({
        name: projectInstructionsServer, alwaysLoad: true,
        tools: [tool(projectInstructionsTool, '提交一个项目约定 Markdown 文件的差异供用户审阅。',
          { patch: z.string().min(1).max(maxProjectInstructionsPatch).describe('单文件 Codex apply_patch 格式。') },
          jsonToolResult(({ patch }) => proposeProjectInstructions(patch, recordMutation)))],
      }) }),
    };
  };
}
