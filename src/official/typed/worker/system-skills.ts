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

export const systemSkills = [
  systemSkill('skill-creator', '创建技能'),
  systemSkill('skill-installer', '安装技能'),
  systemSkill('office', 'Office 办公'),
  systemSkill(windowsDiagnosisSkill, 'Windows 权限诊断'),
  systemSkill('computer-use', 'computer-use'),
  systemSkill('workpai-help', 'WorkPai 使用助手'),
  systemSkill('task-settings', '任务设置助手'),
  systemSkill('independent-review', '独立审查助手'),
] as const;

function instructions({ id, name, markdown }: typeof systemSkills[number]) {
  return `<skill_content name="${id}">\n${name}\n${markdown}\n</skill_content>`;
}

export const systemSkillInstructions = systemSkills.map(instructions).join('\n\n');
