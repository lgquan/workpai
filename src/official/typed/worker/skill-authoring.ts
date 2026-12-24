import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WorkerError } from './errors.js';
import { hasSkillFileError, maxSkillBytes, readSkillMarkdown, skillFile } from './skill-files.js';

export const skillAuthorId = 'builtin-skill-author';
export const skillAuthoringGuide = '用 list 查看 WorkPai 技能清单，用 read 检查原文。只有本轮用户明确要求管理技能时才提交写操作。修改从原文开始并保留无关内容。创建时说明触发场景、输入、步骤和交付。安装时用用户提供的本地路径或找到的可信 HTTPS 来源。关键要求、来源或目标不清楚时，用提问工具收集答案后继续。以实际工具回执确认操作并报告结果。';
export const projectSkillGuidance = '询问技能数量或完整清单时，直接调用不带 query 的 list，依据 total 回答。默认返回技能名、描述和启用状态。若 hasMore 为 true，使用 nextOffset 继续读取。'
  + '按返回的技能目录读取引用资料和模板。用工作区已授权的终端运行必要的配套脚本，用返回的工具名调用 WorkPai 已接入的服务。只检查技能内容时用 read。';
export const skillActions = ['list', 'read', 'create', 'edit', 'install', 'remove', 'enable', 'disable'] as const;
export type SkillAction = typeof skillActions[number];
export const skillToolName = 'manage_skills';
export const maxSkillSearchFieldLength = 640;

export function requestedSkillActions(text: string): SkillAction[] {
  const request = text.normalize('NFKC').trim();
  if (/^(?:(?:请问|告诉我|请告诉我|想了解)[\s，,]*)?(?:怎么|如何|能否教我|how to\b|how (?:can|do) I\b)/iu.test(request)
      || /(?:创建|新建|建|新增)[^，,。！？!?\n]{0,30}技能(?:管理|创建|编写|制作)?专家/u.test(request)) return [];
  const skillTarget = /技能|\bskills?\b|SKILL\.md|\.zip\b|AnySearch|AIHOT/iu;
  const clauses = request.split(/[。！？!?；;，,\n]/u)
    .filter(clause => !/(?:不要|不用|先别|先不|只讨论|暂不|\bdo not\b|\bdon't\b)/iu.test(clause))
    .flatMap(clause => clause.split(/然后|接着|并且?/u))
    .filter(clause => skillTarget.test(clause) || !/知识库|\bknowledge (?:base|libra(?:ry|ries))\b/iu.test(clause));
  if (!clauses.some(clause => skillTarget.test(clause))) return [];
  const commands = new Map<SkillAction, RegExp>([
    ['create', /创建|新建|制作|编写|(?<!改)写(?:[个一份]|\s*(?:技能|skill\b))|做[个一份]|新增|生成|整理成|做成|沉淀成|\b(?:create|build|write|make|generate)\b/iu],
    ['edit', /编辑|修改|更新|改一下|改写|改成|改为|改\s*(?:技能|skill\b)|调整|补充|\b(?:edit|modify|update|revise)\b/iu],
    ['install', /安装|下载|导入|(?:希望|想|请|帮我|给我|就|可以)\s*装(?:一下|上|到|进|个|\s+)|\b(?:install|download|import)\b/iu],
    ['remove', /卸载|删除|删掉|移除|\b(?:uninstall|delete|remove)\b/iu],
    ['enable', /开启|打开|启用|\benable\b/iu],
    ['disable', /关闭|停用|禁用|\bdisable\b/iu],
    ['list', /列出|有哪些|查看|查一下|找一下|查找|查询|搜索|几个|多少个|数量|总数|how many\b|\bcount\b|\b(?:list|show|inspect|read|search)\b/iu],
  ]);
  const matches = [...commands].filter(([, pattern]) => clauses.some(clause => pattern.test(clause)))
    .map(([action]) => action);
  return matches.length ? ['list', 'read', ...matches.filter(action => action !== 'list')] : [];
}

function skillInstallNames(request: string) {
  return request.normalize('NFKC').split(/[。！？!?；;，,\n]/u)
    .filter(clause => !/(?:不要|不用|先别|先不|只讨论|暂不|\bdo not\b|\bdon't\b)/iu.test(clause))
    .flatMap(clause => clause.match(/\b[a-z0-9]+(?:-[a-z0-9]+)*\b|[\p{Script=Han}]+/giu) ?? []);
}

export function hasSkillInstallTarget(request: string, target?: string) {
  const value = target?.normalize('NFKC').trim();
  if (!value || !/^(?:[a-z0-9][a-z0-9-]{1,79}|[\p{Script=Han}]{2,40})$/iu.test(value)
    || /^(?:skill|skills|workpai|codex|claude|这个技能|技能|插件|技能库|官方技能|设计技能|前端技能)$/iu.test(value)) return false;
  const names = skillInstallNames(request);
  return names.some(name => /^[a-z0-9-]+$/iu.test(value) ? name.toLowerCase() === value.toLowerCase() : name.includes(value));
}

export function forwardedSkillRequest({ source, content }: {
  source?: { kind: string; principal?: unknown; rpcId?: string };
  content: readonly { type: string; text?: string }[];
}) {
  if (source?.kind !== 'user' || source.principal !== undefined || !source.rpcId
      || (source.rpcId.startsWith('screen-voice-') && !source.rpcId.startsWith('screen-voice-committed-'))) return '';
  const request = content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  return requestedSkillActions(request).length ? request : '';
}

const portableId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export function validNewSkillId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 64 && portableId.test(id)
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|anysearch|aihot)$/u.test(id);
}

export async function editPersonalSkill(configDir: string, { id, markdown }: { id?: string; markdown?: string }, signal?: AbortSignal) {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown) > maxSkillBytes || !markdown.trim()) {
    throw new WorkerError('请提供完整的技能 Markdown，最多 64 KB。');
  }
  if (!/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u.test(markdown)) throw new WorkerError('请保留技能的 Markdown 文件头。');
  const target = await skillFile(configDir, id);
  if (!target || !id) throw new WorkerError('该技能尚未安装。', 404);
  const staging = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    await writeFile(staging, markdown, { flag: 'wx', mode: 0o600 });
    signal?.throwIfAborted();
    await rename(staging, target);
  } finally {
    await rm(staging, { force: true });
  }
  return { id };
}

export async function publishPersonalSkill(
  configDir: string, { id, description, body }: { id?: string; description?: string; body?: string }, signal?: AbortSignal,
): Promise<{ id: string; description: string; existing?: true }> {
  if (!validNewSkillId(id)) {
    throw new WorkerError('技能 ID 须使用小写字母、数字和短横线，且不能占用系统保留名称。');
  }
  if (typeof description !== 'string' || !description.trim() || description.trim().length > 500 || /[\p{Cc}]/u.test(description.trim())) {
    throw new WorkerError('请填写一行技能简介，最多 500 字。');
  }
  if (typeof body !== 'string' || !body.trim()) throw new WorkerError('请填写技能正文。');
  const summary = description.trim();
  const markdown = `---\nname: ${id}\ndescription: ${JSON.stringify(summary)}\n---\n\n${body.trim()}\n`;
  if (Buffer.byteLength(markdown) > maxSkillBytes) throw new WorkerError('技能文件不能超过 64 KB。');

  const root = join(configDir, 'skills');
  const folder = join(root, id);
  const staging = join(root, `.${randomUUID()}.tmp`);
  const receipt = { id, description: summary };
  signal?.throwIfAborted();
  if (!(await lstat(root)).isDirectory()) throw new WorkerError('个人技能库不可用。');
  try {
    await mkdir(folder).catch(error => { if (!hasSkillFileError(error, 'EEXIST')) throw error; });
    if (!(await lstat(folder)).isDirectory()) throw new WorkerError('该技能 ID 已被占用，请换一个。', 409);
    await writeFile(staging, markdown, { flag: 'wx', mode: 0o600 });
    signal?.throwIfAborted();
    try {
      await link(staging, join(folder, 'SKILL.md'));
    } catch (error) {
      if (!hasSkillFileError(error, 'EEXIST')) throw error;
      const current = await skillFile(configDir, id);
      if (current && await readSkillMarkdown(current) === markdown) return { ...receipt, existing: true };
      throw new WorkerError('已有同 ID 的技能，请使用其他 ID。', 409);
    }
    return receipt;
  } finally {
    await rm(staging, { force: true, maxRetries: 3, retryDelay: 30 });
  }
}
