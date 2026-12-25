import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local';
import { isUserInvocable, renderSkillContent } from '@deepseek-ai/dsh-skill';
import { resolvePrimaryRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies';
import { isOfficeSkill, windowsDiagnosisSkill } from '../generated/worker/system-skills.js';
import { maxSkillBytes } from './skill-files.mjs';
import { contains, workspacePath } from './workspace-path.mjs';

export { isOfficeSkill, windowsDiagnosisSkill };
export const officeFormatSkills = ['office-docx', 'office-pptx', 'office-xlsx'];
export const windowsDiagnosisApproval = 'WindowsSandboxDiagnosis';
export const aclRepairTimeoutMs = 120_000;
const runFile = promisify(execFile);

export function slashSkillNames(text) {
  return [...new Set(Array.from(text.matchAll(/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/gu), match => match[2]))];
}

function skillRegistry(ctx, agent) {
  return (agent && ctx.get('agentPresets')?.serviceFor(agent, 'skills')) ?? ctx.get('skills');
}

export async function listNativeSkills(ctx, agent, cwd, signal) {
  return skillRegistry(ctx, agent)?.list({ cwd, scope: agent, signal }) ?? [];
}

export async function readNativeSkill(ctx, agent, cwd, name, signal, { model = false } = {}) {
  const registry = skillRegistry(ctx, agent);
  const options = { cwd, scope: agent, signal };
  let skill = await registry?.get(name, options);
  // DSH now ships one Office skill. An exact match from another provider still wins.
  if (!skill && officeFormatSkills.includes(name)) {
    skill = await registry?.get('office', options);
    if (!skill || !isOfficeSkill(skill)) return undefined;
  }
  if (!skill || (model ? !skill.invocation.modelInvocable : !isUserInvocable(skill))) return undefined;
  if (Buffer.byteLength(skill.content) > maxSkillBytes) throw new Error(`技能 ${name} 超过加载上限。`);
  return skill;
}

export function nativeSkillInstructions(skill, python) {
  if (!isOfficeSkill(skill)) return renderSkillContent(skill);
  // The upstream preamble assumes DSH's tool activation and bundled Python.
  const content = skill.content.split('\n## Python environment\n')[0]
    .replace(/^`document_render`[^\n]*\n/mu, '')
    .replace(/\bdocument_(render|convert|recalculate)\b/gu, 'office_$1');
  const guidance = [
    'Office 预览、转换和公式重算分别使用 office_render、office_convert 和 office_recalculate，以本轮实际提供的工具为准。',
    python ? `除非用户或项目另有指定，使用应用配置的 Python 解释器 ${JSON.stringify(python)}。` : '使用项目或用户已有的 Python 环境。',
    '执行前检查所需的 Python 库。缺少依赖时告知用户。使用工作区内的脚本和输出路径，按当前权限执行，使用 present 交付已完成的文件。',
  ].join('\n');
  return renderSkillContent({ ...skill, content: `${content.trim()}\n\n${guidance}` });
}

export function resolveOfficePython(source) {
  let runtime;
  return source ? async () => {
    runtime ??= resolvePrimaryRuntime(source).catch(error => {
      runtime = undefined;
      throw error;
    });
    return (await runtime).python;
  } : undefined;
}

export async function readNativeSkillResource(skill, path, signal) {
  if (skill.name === windowsDiagnosisSkill || skill.resourceBase?.kind !== 'directory' || isAbsolute(path)) {
    throw new Error('此技能不提供该配套文件。');
  }
  const root = await realpath(skill.resourceBase.path);
  const target = await workspacePath(root, path, { directory: false });
  if (!target) throw new Error('找不到此技能的配套文件。');
  signal.throwIfAborted();
  await using file = await open(target, 'r');
  const data = Buffer.alloc(maxSkillBytes + 1);
  const { bytesRead } = await file.read(data);
  signal.throwIfAborted();
  if (bytesRead > maxSkillBytes || data.subarray(0, bytesRead).includes(0)) throw new Error('配套文件必须是 64 KB 以内的文本。');
  return data.toString('utf8', 0, bytesRead);
}

export async function prepareWindowsDiagnosis(skill, workspace, path) {
  if (process.platform !== 'win32' || skill.source !== 'bundled' || skill.provider !== 'dsh-windows-acl'
      || skill.resourceBase?.kind !== 'directory') throw new Error('当前会话的 DSH Windows 诊断不可用。');
  const target = await workspacePath(workspace, path, { writing: true });
  if (!target) throw new Error('请选择当前工作区内存在的文件或目录。');
  const directory = await realpath(skill.resourceBase.path);
  const script = join(directory, 'scripts', `${windowsDiagnosisSkill}.ps1`);
  const entry = await lstat(script);
  const canonical = await realpath(script);
  if (!entry.isFile() || entry.nlink !== 1 || !contains(directory, canonical)) throw new Error('DSH 诊断脚本不可用。');
  return { target, script: canonical };
}

export async function runWindowsDiagnosis({ workspace, target, script, dataDirectory, signal }) {
  if (await realpath(workspace) !== workspace || await workspacePath(workspace, target, { writing: true }) !== target) {
    throw new Error('工作区或目标已移动，请重新检查。');
  }
  const reports = join(dataDirectory, 'diagnostics', 'windows-acl');
  await mkdir(reports, { recursive: true });
  const output = await mkdtemp(join(reports, 'check-'));
  try {
    const { stdout, stderr } = await runFile(resolvePwshPath(), ['-NoProfile', '-NonInteractive', '-File', script,
      '-Path', target, '-AllowRoot', workspace, '-Out', output], {
      cwd: workspace, windowsHide: true, signal, timeout: aclRepairTimeoutMs, maxBuffer: 8 * 1024 * 1024,
    });
    const records = stdout.split(/\r?\n/u);
    const recap = records.findLast(line => line.startsWith('RECAP '));
    if (!recap) throw new Error('DSH 未返回诊断结果。');
    const { verdicts, changes, verifications, refusals, report } = JSON.parse(recap.slice(6));
    const summary = records.findLast(line => line.startsWith('REPORT ') && JSON.parse(line.slice(7)).kind === 'summary');
    const { nextAction, rollback, recoveries } = summary ? JSON.parse(summary.slice(7)).details : {};
    return { verdicts, changes, verifications, refusals, report, reportDirectory: output, nextAction, rollback,
      ...(stderr.includes('REPORT_IO_FAILED') && { reportIncomplete: true }),
      recoveryCount: recoveries?.length ?? 0 };
  } catch (error) {
    const summary = error.stdout?.split(/\r?\n/u).findLast(line => line.startsWith('RECAP '));
    throw new Error(`Windows 权限诊断未完成。报告与恢复记录目录 ${output}${summary ? `\n${summary.slice(0, 2400)}` : ''}`, { cause: error });
  }
}
