import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { jsonToolResult } from './claude-tool-result.js';
import { ClaudeWorkerError } from './errors.js';

type Tools = NonNullable<Parameters<typeof createSdkMcpServer>[0]['tools']>;
type MaybePromise<T> = T | Promise<T>;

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

const projectMemoryInputs = { ...memoryInputs, decisionId: z.uuid().optional() };
type MemoryInput = z.infer<z.ZodObject<typeof projectMemoryInputs>>;
type Source = NonNullable<MemoryInput['source']>;
type Decision = { body: string; sourceRefs: Source[]; state: string };
type MemorySearch = {
  decisions: Decision[];
  messages: { excerpt: string }[];
  segments?: {
    title: string; summary: string; tags: string[]; startedAt: string; finishedAt: string; sourceRefs: Source[];
  }[];
  incomplete?: boolean;
};
type Original = { original: { text: string } | null };
type VerifiedRecords = {
  records: { kind: 'decision' | 'segment'; id: string; revision: number; title: string; text: string }[];
};
type MemoryResult = MemorySearch | Original | { versions: Decision[] };
type AgentLookup = (input: Omit<MemoryInput, 'decisionId'>) => MaybePromise<MemorySearch | Original | VerifiedRecords>;
type ProjectLookup = (input: MemoryInput) => MaybePromise<MemoryResult>;

function memoryExcerpt(text: string, limit: number) {
  return text.length <= limit ? { text } : { text: text.slice(0, limit), truncated: true };
}

async function memoryToolLookup(lookup: AgentLookup | ProjectLookup, input: MemoryInput, organizing = false) {
  if ([input.query, input.source, input.decisionId].filter(Boolean).length !== 1) {
    throw new ClaudeWorkerError('请提供一项：查询词、原话引用或决定 ID。');
  }
  const result = await lookup(input);
  if (input.decisionId && 'versions' in result) {
    return { versions: result.versions.slice(0, 6).map(({ body, sourceRefs, ...version }, index) => ({
      ...version, ...memoryExcerpt(body, 1000), sourceRefs: sourceRefs.slice(0, 3), current: index === 0 && version.state === 'active',
    })) };
  }
  if (input.source && 'original' in result) {
    const { original } = result;
    return { original: original && { ...original, ...memoryExcerpt(original.text, 8000) } };
  }
  // Older project grants restrict the organizer to pre-verified records.
  if (organizing && input.query && 'records' in result) {
    return { records: result.records.slice(0, 6).map(({ kind, title, text, id, revision }) => ({
      kind, title, ...memoryExcerpt(text, kind === 'decision' ? 1200 : 650), id, revision,
    })) };
  }
  if (!input.query || !('decisions' in result)) throw new ClaudeWorkerError('记忆查询结果与请求不匹配。');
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

export function createMemoryAgentTools(
  lookupMemory: AgentLookup | undefined, lookupTask: ((taskId: string) => unknown) | undefined, signal: AbortSignal,
) {
  const tools: Tools = [];
  if (lookupMemory) {
    tools.push(tool(memoryTool, '查工作区的已有记忆和对话证据，或按引用查原话。', memoryInputs,
      jsonToolResult(input => memoryToolLookup(lookupMemory, input, true), signal), { annotations: { readOnlyHint: true, openWorldHint: false } }));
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

export function isProjectTool(name: string) {
  return projectPrefixes.some(prefix => name.startsWith(prefix));
}

// The JS plugins own the validators. Bind their MCP shapes without copying validation rules.
type Scope = 'project' | 'personal';
type KnowledgeRead = {
  action: 'list_libraries' | 'list_entries' | 'read_note';
  libraryId?: string; documentId?: string; offset?: number; scope?: Scope;
};
type KnowledgeWrite = {
  action: 'create_library' | 'rename_library' | 'create_folder' | 'rename_folder' | 'create_note' | 'edit_note' | 'delete_note';
  libraryId?: string; folderId?: string | null; parentId?: string | null; documentId?: string;
  name?: string; title?: string; text?: string;
};
type LedgerRead = {
  overview?: boolean; taskId?: string; query?: string; status?: string; groupId?: string | null;
  archived?: boolean; overdue?: boolean; offset?: number;
};
// The task plugin validates individual evidence entries and task fields before forwarding.
type LedgerEdit = { evidence: unknown[]; note?: string };
type LedgerTarget = LedgerEdit & { taskId: string; planId: string; expectedRevision: string };
type TitledFields = Record<string, unknown> & { title: string };
type LedgerChange =
  | { action: 'createGroup'; name: string }
  | { action: 'renameGroup'; name: string; groupId: string; expectedRevision: string }
  | (LedgerEdit & { action: 'createTask'; fields: TitledFields })
  | (LedgerTarget & { action: 'updateTask'; fields: Record<string, unknown> })
  | (LedgerTarget & { action: 'revisePlan'; fields: TitledFields; note: string })
  | (LedgerTarget & { action: 'addEvidence' });
type LedgerResult =
  | { group: { id: string; revision: string; name: string } }
  | { task: { id: string; revision: string; planId: string; title: string; status: string } };
type Shape<T> = { [K in keyof T]-?: z.ZodType<T[K]> };

interface ProjectSchemas {
  workerReadShape: Shape<LedgerRead>;
  workerChange: z.ZodType<LedgerChange>;
  knowledgeTool: string;
  knowledgeGuidance: string;
  knowledgeScopeShape: Shape<{ scope?: Scope }>;
  readKnowledgeTool: string;
  readKnowledgeGuidance: string;
  readKnowledgeShape: Shape<KnowledgeRead>;
  manageKnowledgeTool: string;
  manageKnowledgeGuidance: string;
  manageKnowledgeShape: Shape<KnowledgeWrite>;
}

export interface ProjectToolOptions {
  lookupKnowledge?: (input: { query: string; libraryId?: string; scope?: Scope }) => unknown;
  projectKnowledge?: boolean;
  readKnowledge?: (input: KnowledgeRead) => unknown;
  manageKnowledge?: (input: KnowledgeWrite) => unknown;
  lookupMemory?: ProjectLookup;
  projectLedger?: {
    read: (input: LedgerRead) => unknown;
    write?: false | ((change: LedgerChange) => MaybePromise<LedgerResult>);
  };
}

function summarizeLedger(result: LedgerResult) {
  if ('group' in result) return { group: result.group };
  const { id, revision, planId, title, status } = result.task;
  return { task: { id, revision, planId, title, status } };
}

export function bindProjectTools({
  workerChange, workerReadShape, knowledgeGuidance, knowledgeTool, knowledgeScopeShape, readKnowledgeGuidance,
  readKnowledgeShape, readKnowledgeTool, manageKnowledgeGuidance, manageKnowledgeShape, manageKnowledgeTool,
}: ProjectSchemas) {
  return function createProjectTools({
    lookupKnowledge, projectKnowledge, readKnowledge, manageKnowledge, lookupMemory, projectLedger,
  }: ProjectToolOptions) {
    const servers: Record<string, McpSdkServerConfigWithInstance> = {};
    const access = new Map<string, 'read' | 'write'>();
    // The host grants access from its own registrations, independently of MCP hints.
    function register(name: string, reads: Tools, writes: Tools = []) {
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
      const reads: Tools = [tool(knowledgeTool, knowledgeGuidance, searchShape, jsonToolResult(lookupKnowledge), read)];
      if (readKnowledge) reads.push(tool(readKnowledgeTool, readKnowledgeGuidance, readKnowledgeShape, jsonToolResult(readKnowledge), read));
      const writes = manageKnowledge ? [tool(manageKnowledgeTool, manageKnowledgeGuidance, manageKnowledgeShape,
        jsonToolResult(manageKnowledge), write)] : [];
      register(knowledgeServer, reads, writes);
    }
    if (lookupMemory) {
      register(memoryServer, [tool(memoryTool, '查工作区记忆。传 query 搜索，传 source 查原话，或传 decisionId 查同一决定的版本。',
        projectMemoryInputs, jsonToolResult(input => memoryToolLookup(lookupMemory, input)), read)]);
    }
    if (projectLedger) {
      const lookup = tool(projectLedgerRead, '读取当前项目概览、按任务 ID 查详情，或按关键词、分组、状态和逾期分页查任务，每页 30 条。',
        workerReadShape, jsonToolResult(projectLedger.read), read);
      const writes = projectLedger.write ? [tool(projectLedgerWrite,
        '将一项变更立即保存到当前项目任务表。按字段说明填写，只提交有依据且确实改变的字段。信息未知时省略该字段，明确需要清空时才对可空字段传 null。宿主自动关联本轮原话。',
        { change: workerChange }, jsonToolResult(async ({ change }) => {
          if (!projectLedger.write) throw new ClaudeWorkerError('当前任务不能修改项目任务表。');
          return summarizeLedger(await projectLedger.write(change));
        }), write)] : [];
      register(projectLedgerServer, [lookup], writes);
    }
    return { servers, access };
  };
}
