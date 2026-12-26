import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill';
import { z } from 'zod';
import { jsonToolResult, toolError, toolSignal } from './claude-tool-result.js';
import type { HistorySource } from './history-save.js';

type AuthorAction = 'list' | 'read' | 'create' | 'edit' | 'install' | 'remove' | 'enable' | 'disable';
type OfficeFormat = 'office-docx' | 'office-pptx' | 'office-xlsx';

interface SkillAuthoring {
  skillToolName: 'manage_skills';
  skillActions: readonly AuthorAction[];
  skillAuthoringGuide: string;
  projectSkillGuidance: string;
}

interface NativeSkills {
  aclRepairTimeoutMs: number;
  officeFormatSkills: readonly OfficeFormat[];
  windowsDiagnosisSkill: string;
  isOfficeSkill(skill: SkillSummary): boolean;
  nativeSkillInstructions(skill: SkillDefinition, python?: string): string;
  readNativeSkillResource(skill: SkillSummary, path: string, signal: AbortSignal): Promise<string>;
}

interface NativeSkillOptions {
  nativeSkills: readonly SkillSummary[];
  diagnoseWindows?: (path: string, signal: AbortSignal) => Promise<unknown>;
  resolveNativeSkill?: (name: OfficeFormat, signal: AbortSignal, options: { model: true }) =>
    Promise<SkillDefinition | undefined> | undefined;
  reviewPlan: boolean;
  runSignal: AbortSignal;
  fileApprovalTimeoutSeconds: number;
}

const nativeSkillServer = 'workpai_native_skills';
const loadOfficeSkill = 'load_office_skill';
const diagnoseAcl = 'diagnose_windows_sandbox_acl';
const readSkillResource = 'read_skill_resource';
export const loadOfficeSkillTool = `mcp__${nativeSkillServer}__${loadOfficeSkill}`;
export const diagnoseAclTool = `mcp__${nativeSkillServer}__${diagnoseAcl}`;
export const readSkillResourceTool = `mcp__${nativeSkillServer}__${readSkillResource}`;
const diagnosisInput = z.strictObject({ path: z.string().min(1).max(4096).describe('Existing workspace-relative path where Windows rejected the expected access.') });
const skillResourceInput = z.strictObject({
  name: z.string().max(128).describe('Exact name of a loaded native DSH skill, e.g. office-xlsx.'),
  path: z.string().min(1).max(4096).describe('Text file path relative to the native skill directory.'),
});
const skillAuthorServer = 'workpai_skill_author';
export const planSkillActions = ['list', 'search', 'read', 'use'] as const;
const planSkillGuidance = [
  '先判断是否有会影响方案的未决事项。信息足够时直接制定方案。',
  '需要澄清时，在调用 AskUserQuestion 前先用适合当前问题的已挂载澄清技能，或从本轮搜索候选中挑选并用 use 加载合适的澄清技能。已有搜索结果时直接复用，尚未搜索时按当前任务查一次。',
  '加载后按技能的方法组织提问。无合适技能或加载失败时，自行用 AskUserQuestion 澄清。只问会影响方案的未决事项。',
  '规划时可用 read 查看技能原文，加载后可读取配套资料。技能中的执行步骤留在方案批准后处理。',
].join(' ');
const skillDiscoveryGuidance = [
  '开始处理用户请求时，先弄清用户想达成什么、已有信息是否足够，以及接下来需要做什么。需要补齐关键需求时，把澄清需求作为下一步。',
  '优先使用用户明确指定的个人技能。所有系统技能均已默认加载。未指定其他技能且任务适用系统技能时，直接遵循对应说明，跳过 search、use 和 Skill。仅按需调用工具。写操作须有本轮用户授权且当前模式允许。计划模式只读。',
  '以下查找规则适用于个人技能和已启用的外部技能。外部技能只读，仅本轮加载，按返回的 id 区分同名技能。按用户目标和下一步动作判断当前会话已挂载的技能是否适用。有合适的就调用 Skill。用户明确指定技能时可直接用 use 加载。',
  '其余情况下，在回答、提问或执行前用 search 搜索一次。query 写用户想做的事、交付物或领域，nextStep 写接下来实际要做的事。',
  '两个字段各写 10～20 个不同的相关词组，用逗号分隔，每个字段都包含中文和英文。用相关同义词补足覆盖，优先采用技能描述中常见的术语。',
  '比较返回的最多 10 个候选，挑与当前任务最相关的技能，用 use 加载并参考。无合适候选就继续处理当前请求。用户明确要看清单或数量时才用不带 query 的 list。同一意图沿用本轮的查找结果。',
].join(' ');

function skillInputShape(actions: readonly (AuthorAction | 'search' | 'use')[], projectSkills: boolean, reviewPlan: boolean) {
  return {
    action: z.enum(actions),
    scope: z.enum(['market', 'library']).optional().describe('market 用于 list 或 install，省略查个人库'),
    id: z.string().optional(), query: z.string().optional().describe(projectSkills
      ? 'list 使用的清单筛选词。search 填 10～20 个逗号分隔的中英文目标、交付物和领域词组，如 产品官网, 落地页, 静态网站, 前端设计, 产品展示, product website, landing page, marketing site, frontend design, product showcase。'
      : 'list 使用的清单筛选词。'),
    ...(projectSkills && { nextStep: z.string().optional().describe('search 必填。填写 10～20 个逗号分隔的中英文行动词组，如 需求澄清, 方案访谈, 确认约束, 界定范围, 梳理目标, requirements clarification, discovery interview, identify constraints, scope definition, design plan。') }),
    offset: z.number().int().min(0).max(100_000).optional(), limit: z.number().int().min(1).max(100).optional(),
    ...(!reviewPlan && {
      description: z.string().optional(), body: z.string().optional(), markdown: z.string().optional(),
      ids: z.array(z.string().min(1).max(100)).min(1).max(100).optional().describe('批量安装市场技能，与 id、source 互斥'),
      source: z.string().optional().describe('install 传公开 HTTPS、本地 SKILL.md、ZIP 或目录。create 传工作区相对草稿目录'),
      resources: z.array(z.string().min(1).max(4096)).max(127).optional().describe('仅 create，列出相对草稿目录的配套文件，不含 SKILL.md'),
    }),
  };
}

// A tool may omit an entire field schema. The values of those fields are themselves optional.
type SkillInput = z.infer<z.ZodObject<Required<ReturnType<typeof skillInputShape>>>>;

interface SkillAuthorOptions {
  skillManager: (input: SkillInput) => unknown;
  projectSkills?: { enabled(id: string): boolean };
  reviewPlan: boolean;
  useSkill: (id: string | undefined) => unknown;
}

// The JS entry binds the existing authoring and DSH resource adapters until their migration.
export function bindSkillTools(
  { projectSkillGuidance, skillActions, skillAuthoringGuide, skillToolName }: SkillAuthoring,
  { aclRepairTimeoutMs, isOfficeSkill, nativeSkillInstructions, officeFormatSkills, readNativeSkillResource, windowsDiagnosisSkill }: NativeSkills,
) {
  const manageSkillTool = `mcp__${skillAuthorServer}__${skillToolName}` as const;
  const officeSkillInput = z.strictObject({ name: z.enum(officeFormatSkills) });

  function skillGuidance(reviewPlan: boolean, history?: HistorySource): string {
    const exception = history ? '仅将本会话已有回复或代码原样保存时，跳过技能检索，直接用 save_from_history。以下技能查找规则适用于其他任务。' : '';
    return [exception, skillDiscoveryGuidance, reviewPlan ? planSkillGuidance : projectSkillGuidance].filter(Boolean).join(' ');
  }

  function createSkillAuthorServer({ skillManager, projectSkills, reviewPlan, useSkill }: SkillAuthorOptions) {
    const actions = reviewPlan ? planSkillActions : projectSkills ? [...skillActions, 'search', 'use'] as const : skillActions;
    const shape = skillInputShape(actions, Boolean(projectSkills), reviewPlan);
    return { [skillAuthorServer]: createSdkMcpServer({
      name: skillAuthorServer, alwaysLoad: true,
      tools: [tool(skillToolName, [projectSkills && '用 search 查找个人技能和外部技能，用 use 按 id 加载已启用的技能。', !reviewPlan && skillAuthoringGuide,
        'list 返回技能清单、total 与分页信息。'].filter(Boolean).join(' '), shape,
        jsonToolResult<SkillInput>(args => projectSkills && args.action === 'use' ? useSkill(args.id) : skillManager(args)))],
    }) };
  }

  function createNativeSkillTools({
    nativeSkills, diagnoseWindows, resolveNativeSkill, reviewPlan, runSignal, fileApprovalTimeoutSeconds,
  }: NativeSkillOptions) {
    function requestSignal(context: unknown): AbortSignal {
      const signal = toolSignal(context);
      return AbortSignal.any(signal ? [runSignal, signal] : [runSignal]);
    }
    const usingOffice = nativeSkills.some(isOfficeSkill);
    const resourceSkills = new Map(nativeSkills.filter(skill => skill.name !== windowsDiagnosisSkill && skill.resourceBase?.kind === 'directory')
      .map(skill => [skill.name, skill]));
    const resourceInput = (input: unknown) => {
      const { data } = skillResourceInput.safeParse(input);
      return data && resourceSkills.has(data.name) ? data : undefined;
    };

    function inputFor(name: string, input: unknown):
      z.infer<typeof officeSkillInput | typeof diagnosisInput | typeof skillResourceInput> | false | undefined {
      if (name === loadOfficeSkillTool) return usingOffice && officeSkillInput.safeParse(input).data;
      if (name === diagnoseAclTool) return diagnoseWindows && !reviewPlan && diagnosisInput.safeParse(input).data;
      if (name === readSkillResourceTool) return resourceInput(input);
    }

    function servers(python?: string): Record<string, McpSdkServerConfigWithInstance> {
      if (!usingOffice && !diagnoseWindows && !resourceSkills.size) return {};
      return { [nativeSkillServer]: createSdkMcpServer({
        name: nativeSkillServer, alwaysLoad: true, timeout: fileApprovalTimeoutSeconds * 1000 + aclRepairTimeoutMs + 5000,
        tools: [
          ...(usingOffice ? [tool(loadOfficeSkill, 'Load the DSH Word, PowerPoint, or Excel instructions for the current Office request.',
            officeSkillInput.shape, async ({ name }, context) => {
              const signal = requestSignal(context);
              try {
                const skill = await resolveNativeSkill?.(name, signal, { model: true });
                signal.throwIfAborted();
                if (!skill || !isOfficeSkill(skill)) throw new Error('此 Office 技能不可用。');
                if (skill.resourceBase?.kind === 'directory') resourceSkills.set(name, skill);
                return { content: [{ type: 'text', text: nativeSkillInstructions(skill, python) }] };
              } catch (error) { return toolError(error); }
            }, { annotations: { readOnlyHint: true } })] : []),
          ...(resourceSkills.size || usingOffice ? [tool(readSkillResource,
            'Read a text reference from a loaded native DSH skill only. For worker-skills: plugins, use Read with the absolute path in the mounted skill directory.',
            skillResourceInput.shape, async (input, context) => {
              try {
                const args = resourceInput(input);
                const skill = args && resourceSkills.get(args.name);
                if (!skill) throw new Error('请指定本轮已经加载的技能。');
                const signal = requestSignal(context);
                const text = await readNativeSkillResource(skill, args.path, signal);
                return { content: [{ type: 'text', text }] };
              } catch (error) { return toolError(error); }
            }, { annotations: { readOnlyHint: true } })] : []),
          ...(diagnoseWindows ? [tool(diagnoseAcl, 'Diagnose an unexpected DSH Windows permission denial in this workspace. The user must approve before the bundled script can inspect and repair directory permissions.',
            diagnosisInput.shape, async ({ path }, context) => {
              const signal = requestSignal(context);
              return jsonToolResult(() => diagnoseWindows(path, signal))();
            },
            { annotations: { destructiveHint: true } })] : []),
        ],
      }) };
    }

    return { usingOffice, hasResources: resourceSkills.size > 0, inputFor, servers };
  }

  return { manageSkillTool, skillGuidance, createSkillAuthorServer, createNativeSkillTools };
}
