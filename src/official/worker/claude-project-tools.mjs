import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { workerChange, workerReadShape } from '../../../plugins/project-tasks/schema.mjs';
import { knowledgeGuidance, knowledgeTool } from '../knowledge.mjs';
import { knowledgeScopeShape, manageKnowledgeGuidance, manageKnowledgeShape, manageKnowledgeTool,
  readKnowledgeGuidance, readKnowledgeShape, readKnowledgeTool } from '../knowledge-tools.mjs';
import { browserCheckApprovalMs, browserCheckRunMs, normalizeBrowserCheck } from './browser-check.mjs';
import { maxProjectInstructionsPatch, projectInstructionsServer, projectInstructionsTool } from './project-instructions.mjs';
import { ClaudeWorkerError } from './errors.mjs';

const knowledgeServer = 'workpai_knowledge';
const memoryServer = 'workpai_memory';
const projectLedgerServer = 'workpai_project_ledger';
const projectLedgerRead = 'read_project_ledger';
const projectLedgerWrite = 'update_project_ledger';
const memoryTool = 'search_project_memory';
export const memoryGuidance = '需要沿用本工作区先前的决定、约束或交付要求，或接着做旧事项时，调用 search_project_memory。把「上次那个」等指代与当前事项、实体或验收对象一起查询。采用当前有效且适用的决定，摘要和对话原话可能只反映旧方案。解释版本变化时，使用查询结果的决定 ID 查历史版本，必要时回查原话。证据不足时缩小主题或请用户确认。当前对话背景已足够时可直接处理。';
const memoryInputs = {
  query: z.string().trim().min(1).max(400).optional(),
  source: z.strictObject({ conversationId: z.string().min(1).max(512), messageId: z.string().min(1).max(512) }).optional(),
};

function memoryExcerpt(text, limit) {
  return text.length <= limit ? { text } : { text: text.slice(0, limit), truncated: true };
}

async function memoryToolLookup(lookup, input) {
  if ([input.query, input.source, input.decisionId].filter(Boolean).length !== 1) {
    throw new ClaudeWorkerError('请提供一项：查询词、原话引用或决定 ID。');
  }
  const result = await lookup(input);
  if (input.decisionId) {
    return { versions: result.versions.slice(0, 6).map(({ body, sourceRefs, ...version }, index) => ({
      ...version, ...memoryExcerpt(body, 1000), sourceRefs: sourceRefs.slice(0, 3), current: index === 0 && version.state === 'active',
    })) };
  }
  if (input.source) {
    const { original } = result;
    return { original: original && { ...original, ...memoryExcerpt(original.text, 8000) } };
  }
  return {
    decisions: result.decisions.slice(0, 5).map(({ body, sourceRefs, ...decision }) => ({
      ...decision, ...memoryExcerpt(body, 1200), sourceRefs: sourceRefs.slice(0, 3),
    })),
    messages: result.messages.slice(0, 6).map(({ excerpt, ...message }) => ({ ...message, ...memoryExcerpt(excerpt, 800) })),
    segments: (result.segments ?? []).slice(0, 4).map(segment => ({
      title: segment.title, ...memoryExcerpt(segment.summary, 650), tags: segment.tags,
      startedAt: segment.startedAt, finishedAt: segment.finishedAt, sourceRefs: segment.sourceRefs.slice(0, 3),
    })),
    incomplete: result.incomplete,
  };
}

export function jsonToolResult(execute, signal) {
  return async input => {
    signal?.throwIfAborted();
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await execute(input)) }] };
    } catch (error) {
      signal?.throwIfAborted();
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  };
}

export function createMemoryAgentTools(lookupMemory, lookupTask, signal) {
  const tools = [];
  if (lookupMemory) {
    tools.push(tool(memoryTool, '查工作区的已有记忆和对话证据，或按引用查原话。', memoryInputs,
      jsonToolResult(input => memoryToolLookup(lookupMemory, input), signal), { annotations: { readOnlyHint: true, openWorldHint: false } }));
  }
  if (lookupTask) {
    tools.push(tool('read_task_evidence', '根据本批轮次提供的任务 ID 查阅公开的交付或失败结果。', {
      taskId: z.string().min(1).max(256),
    }, jsonToolResult(({ taskId }) => lookupTask(taskId), signal), { annotations: { readOnlyHint: true, openWorldHint: false } }));
  }
  return {
    allowedTools: tools.map(({ name }) => `mcp__${memoryServer}__${name}`),
    mcpServers: { [memoryServer]: createSdkMcpServer({ name: memoryServer, alwaysLoad: true, tools }) },
  };
}

const projectPrefixes = [knowledgeServer, memoryServer, projectLedgerServer].map(name => `mcp__${name}__`);

export function isProjectTool(name) {
  return projectPrefixes.some(prefix => name.startsWith(prefix));
}

async function updateLedger(projectLedger, { change }) {
  const { task, group } = await projectLedger.write(change);
  if (group) return { group };
  const { id, revision, planId, title, status } = task;
  return { task: { id, revision, planId, title, status } };
}

export function createProjectTools({ lookupKnowledge, projectKnowledge, readKnowledge, manageKnowledge, lookupMemory, projectLedger }) {
  const servers = {};
  const access = new Map();
  // The host grants access from its own registrations, independently of MCP hints.
  function register(name, reads, writes = []) {
    for (const entry of reads) access.set(`mcp__${name}__${entry.name}`, 'read');
    for (const entry of writes) access.set(`mcp__${name}__${entry.name}`, 'write');
    servers[name] = createSdkMcpServer({ name, alwaysLoad: true, tools: [...reads, ...writes] });
  }

  const read = { annotations: { readOnlyHint: true, openWorldHint: false } };
  const write = { annotations: { destructiveHint: true, openWorldHint: false } };
  if (lookupKnowledge) {
    const searchShape = {
      query: z.string().trim().min(1).max(240),
      ...(projectKnowledge && { ...knowledgeScopeShape, libraryId: z.uuid().optional().describe('仅检索这个已授权知识库。') }),
    };
    const reads = [tool(knowledgeTool, knowledgeGuidance, searchShape, jsonToolResult(lookupKnowledge), read)];
    if (readKnowledge) reads.push(tool(readKnowledgeTool, readKnowledgeGuidance, readKnowledgeShape, jsonToolResult(readKnowledge), read));
    const writes = manageKnowledge ? [tool(manageKnowledgeTool, manageKnowledgeGuidance, manageKnowledgeShape,
      jsonToolResult(manageKnowledge), write)] : [];
    register(knowledgeServer, reads, writes);
  }
  if (lookupMemory) {
    register(memoryServer, [tool(memoryTool, '查工作区记忆。传 query 搜索，传 source 查原话，或传 decisionId 查同一决定的版本。', {
      ...memoryInputs, decisionId: z.uuid().optional(),
    }, jsonToolResult(input => memoryToolLookup(lookupMemory, input)), read)]);
  }
  if (projectLedger) {
    const lookup = tool(projectLedgerRead, '读取当前项目概览、按任务 ID 查详情，或按关键词、分组、状态和逾期分页查任务，每页 30 条。',
      workerReadShape, jsonToolResult(projectLedger.read), read);
    const writes = projectLedger.write ? [tool(projectLedgerWrite,
      '将一项变更立即保存到当前项目任务表。按字段说明填写，只提交有依据且确实改变的字段。信息未知时省略该字段，明确需要清空时才对可空字段传 null。宿主自动关联本轮原话。',
      { change: workerChange }, jsonToolResult(input => updateLedger(projectLedger, input)), write)] : [];
    register(projectLedgerServer, [lookup], writes);
  }
  return { servers, access };
}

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

export function createBrowserCheckServer(checkBrowser, { imageHandler }) {
  return createSdkMcpServer({
    name: browserServerName, alwaysLoad: true, timeout: browserCheckApprovalMs + browserCheckRunMs + 5000,
    tools: [tool('check_local_page',
      'Render a local workspace HTML page, check horizontal overflow and return viewport screenshots. The host requests approval unless the session has full access. Only local page assets are loaded. Recheck the final version after editing.',
      {
        path: z.string().describe('Workspace-relative HTML path using forward slashes, for example site/index.html.'),
        widths: z.array(z.number().int().min(320).max(1920)).min(1).max(5).optional()
          .describe('Viewport widths in CSS pixels. Defaults to 1440, 1024, 768, 390, 360.'),
        recheck: z.boolean().optional().describe('Run one follow-up check after editing only the page assets, such as CSS or JavaScript.'),
      }, imageHandler(checkBrowser, normalizeBrowserCheck, '本地网页检查'), { annotations: { openWorldHint: false } })],
  });
}

export function createPlanTools(submit) {
  return { [planServer]: createSdkMcpServer({ name: planServer, alwaysLoad: true,
    tools: [tool(submitPlan, planInstructions, { markdown: z.string().trim().min(1).max(24_000) }, async ({ markdown }) => {
      submit(markdown);
      return { content: [{ type: 'text', text: '方案已提交，等待用户审核。' }] };
    })],
  }) };
}

export function createTaskTools({ continuation, startParallelWork, proposeProjectInstructions, recordMutation }) {
  return {
    ...(continuation && { [continuationServer]: createSdkMcpServer({
      name: continuationServer, alwaysLoad: true,
      tools: [tool('read_history', 'Read the public source conversation, starting at offset 0. Use nextOffset to read more.',
        { offset: z.int().nonnegative().optional() }, jsonToolResult(({ offset = 0 }) => continuation.history(offset)),
        { annotations: { readOnlyHint: true } }),
      ...(continuation.image ? [tool('read_image', 'Read an image attached to the source conversation by its inherited image ID.',
        { id: z.int().positive() }, async ({ id }) => {
          try {
            const { data, media_type: mimeType } = await continuation.image(id);
            return { content: [{ type: 'image', data, mimeType }] };
          } catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
        }, { annotations: { readOnlyHint: true } })] : [])],
    }) }),
    ...(startParallelWork && { [parallelServer]: createSdkMcpServer({
      name: parallelServer, alwaysLoad: true, timeout: 240_000,
      tools: [tool('start_work', 'Start separate working copies for project changes the user explicitly asked to run independently or concurrently.',
        { jobs: parallelJobs }, async (input, context) => {
          const { data } = parallelJobs.safeParse(input?.jobs);
          return jsonToolResult(() => {
            if (!data) throw new ClaudeWorkerError('请提交有效的独立事项。');
            return startParallelWork(data, context?.signal);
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
}
