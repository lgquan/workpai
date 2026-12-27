import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill';
import { z } from 'zod';
import { jsonToolResult, toolError, toolSignal } from './claude-tool-result.js';
import { skillActions, type SkillAction } from './skill-authoring.js';

type OfficeFormat = 'office-docx' | 'office-pptx' | 'office-xlsx';

interface SkillAuthoring {
  skillToolName: 'manage_skills';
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
export const planSkillActions = ['list', 'read', 'use'] as const;
const projectSkillActions = [...skillActions, 'use'] as const;

export function skillToolActions(reviewPlan: boolean, projectSkills: boolean) {
  return reviewPlan ? planSkillActions : projectSkills ? projectSkillActions : skillActions;
}

const planSkillGuidance = [
  '先判断是否有会影响方案的未决事项。信息足够时直接制定方案。',
  '需要澄清时，从目录中选用合适的澄清技能，优先复用已挂载的技能。',
  '加载后按技能的方法组织提问。无合适技能或加载失败时，自行用 AskUserQuestion 澄清。只问会影响方案的未决事项。',
  '规划时可用 read 查看技能原文，加载后可读取配套资料。技能中的执行步骤留在方案批准后处理。',
].join(' ');
const skillSelectionGuidance = [
  '优先使用用户明确指定的个人技能或外部技能。已随提示加载的 WorkPai 系统说明直接遵循。根据用户目标和下一步动作从可用技能目录中选择，无合适技能时直接继续。',
  '已挂载的用全名调用 Skill，未挂载的用 manage_skills 的 use 按准确 id 加载并参考返回的正文。外部技能只读，仅本轮挂载。同名时按 id 区分，目标不明确先询问。',
  '仅在用户要查清单、状态或市场时使用 list。写操作须有本轮用户授权且当前模式允许。计划模式只读。',
].join(' ');

function skillInputShape(actions: readonly (SkillAction | 'use')[], reviewPlan: boolean) {
  return {
    action: z.enum(actions),
    scope: z.enum(['market', 'library']).optional().describe(reviewPlan ? 'list 默认查个人库，market 查市场' : 'market 用于 list 或 install，省略查个人库'),
    id: z.string().optional(), query: z.string().optional().describe('list 使用的清单筛选词。'),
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
  { projectSkillGuidance, skillAuthoringGuide, skillToolName }: SkillAuthoring,
  { aclRepairTimeoutMs, isOfficeSkill, nativeSkillInstructions, officeFormatSkills, readNativeSkillResource, windowsDiagnosisSkill }: NativeSkills,
) {
  const manageSkillTool = `mcp__${skillAuthorServer}__${skillToolName}` as const;
  const officeSkillInput = z.strictObject({ name: z.enum(officeFormatSkills) });

  function skillGuidance(reviewPlan: boolean): string {
    return [skillSelectionGuidance, reviewPlan ? planSkillGuidance : projectSkillGuidance].join(' ');
  }

  function createSkillAuthorServer({ skillManager, projectSkills, reviewPlan, useSkill }: SkillAuthorOptions) {
    const shape = skillInputShape(skillToolActions(reviewPlan, Boolean(projectSkills)), reviewPlan);
    return { [skillAuthorServer]: createSdkMcpServer({
      name: skillAuthorServer, alwaysLoad: true,
      tools: [tool(skillToolName, [projectSkills && '用 use 按准确 id 加载已启用的个人技能或外部技能。', !reviewPlan && skillAuthoringGuide,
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
