import { readFileSync } from 'node:fs';
import type { SkillSummary } from '@deepseek-ai/dsh-skill';
import { parseSkillMarkdown } from './skill-files.js';

// Only application assets can supply always-loaded instructions. Never resolve these IDs in the personal library.
function systemSkill(id: string, name: string) {
  const file = new URL(`../../worker/system-skills/${id}/SKILL.md`, import.meta.url);
  const { name: declaredId, description, body } = parseSkillMarkdown(readFileSync(file, 'utf8'));
  if (declaredId !== id || !description || !body.trim()) throw new Error(`Invalid system skill: ${id}`);
  return { id, name, description, markdown: body.trim() };
}

export const windowsDiagnosisSkill = 'diagnose-windows-sandbox-acl';

export function isOfficeSkill(skill: SkillSummary) {
  return skill.name === 'office' && skill.source === 'bundled' && skill.provider === 'dsh-office';
}

export function isSystemNativeSkill(skill: SkillSummary) {
  return isOfficeSkill(skill) || (skill.name === windowsDiagnosisSkill
    && skill.source === 'bundled' && skill.provider === 'dsh-windows-acl');
}

const workPaiSkills = [
  systemSkill('skill-creator', '创建技能'),
  systemSkill('skill-installer', '安装技能'),
  systemSkill('office', 'Office 办公'),
  systemSkill(windowsDiagnosisSkill, 'Windows 权限诊断'),
  systemSkill('computer-use', 'computer-use'),
  systemSkill('workpai-help', 'WorkPai 使用助手'),
  systemSkill('task-settings', '任务设置助手'),
  systemSkill('independent-review', '独立审查助手'),
] as const;

// The SDK supplies its own skill bodies. Keep the read-only UI summaries out of the system prompt.
function sdkSkill(id: string, description: string, markdown: string) {
  return { id, name: id, description, markdown, source: 'claude-sdk' as const };
}

export const sdkSystemSkills = [
  sdkSkill('run', '启动项目并验证应用的实际表现。',
    '根据项目的启动方式运行应用，核对改动后的界面或行为。操作窗口仍需用户指定目标并遵守会话权限。'),
  sdkSkill('dataviz', '设计图表、仪表盘和数据可视化。',
    '根据数据和读者要回答的问题选择图表，明确单位、比例和标注，检查结果是否准确易读。'),
  sdkSkill('code-review', '审查代码变更，定位缺陷和回归。',
    '围绕指定的变更检查行为和正确性，报告问题位置、影响与证据。可与个人同名技能分别使用。'),
  sdkSkill('simplify', '精简改动并改善代码复用与效率。',
    '在用户授权的改动范围内查找重复逻辑和不必要的复杂度。修改代码须遵守当前会话权限。'),
] as const;

export const systemSkills = [...workPaiSkills, ...sdkSystemSkills];

function instructions({ id, name, markdown }: typeof workPaiSkills[number]) {
  return `<skill_content name="${id}">\n${name}\n${markdown}\n</skill_content>`;
}

export const systemSkillInstructions = workPaiSkills.map(instructions).join('\n\n');
