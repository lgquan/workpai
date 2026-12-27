import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { WorkerError } from './errors.js';
import { marketAliases } from './skill-market-aliases.js';
import { maxSkillBytes, readSkillMarkdown, skillFile } from './skill-files.js';
import { installPersonalSkill } from './skill-import.js';
import { checkedSkillPackage, collectCreatedSkill, validNewSkillId, verifyCreatedSkill, writeSkillEdit } from './skill-package.js';

export const skillAuthorId = 'builtin-skill-author';
export const skillAuthoringGuide = '用 list 查看个人技能，scope=market 查市场。read 检查原文。只按本轮明确交办写入，修改保留无关内容。安装用市场 id 或用户指定的 source。目标不清楚先询问，以真实回执报告结果。';
export const projectSkillGuidance = '询问系统内置技能时直接按已加载的说明回答。查个人技能和可用外部技能清单时，list 可用 query 筛选，查全部时省略 query，系统内置技能单独列出。total 是清单总数，统计已安装数量按 installed 筛选。若 hasMore 为 true，使用 nextOffset 继续读取。'
  + '从挂载目录读取引用资料和模板。用工作区已授权的终端运行必要的配套脚本，用返回的工具名调用 WorkPai 已接入的服务。只检查技能内容时用 read。';
export const skillActions = ['list', 'read', 'create', 'edit', 'install', 'remove', 'enable', 'disable'] as const;
export type SkillAction = typeof skillActions[number];
export const skillToolName = 'manage_skills';
// Preserve historical search arguments when reading earlier tool activity.
export const maxSkillSearchFieldLength = 640;

export const marketNames = new Map<string, string>();
for (const [id, aliases] of Object.entries(marketAliases)) {
  for (const name of [id, ...aliases]) {
    const key = name.normalize('NFKC').toLowerCase();
    marketNames.set(key, marketNames.has(key) && marketNames.get(key) !== id ? '' : id);
  }
}

const exactNames = [...marketNames.keys()].sort((a, b) => b.length - a.length);

// Match a complete catalog name before parsing separators like 与 that can occur inside aliases.
function namedTargets(list: string) {
  const targets: string[] = [];
  // Strip only a sentence-final period and a known market source, never a
  // filename extension or an arbitrary "from ..." qualifier.
  let rest = list.trim().replace(/\.$/u, '').trimEnd()
    .replace(/\s+from (?:the )?(?:workpai )?(?:skill )?market(?:place)?$/u, '').trimEnd();
  while (rest && targets.length < 100) {
    rest = rest.replace(/^["'“「`]/u, '');
    const key = exactNames.find(name => rest.startsWith(name));
    const id = key && marketNames.get(key);
    if (!key || !id) break;
    rest = rest.slice(key.length).replace(/^["'”」`]/u, '');
    if (/^[a-z0-9_-]/u.test(rest)) break; // "tddand" and "tdd-tools" are not "tdd".
    rest = rest.trim();
    rest = rest.replace(/^(?:这几个|这两个|这两项|这个)?(?:技能|skills?\b)/u, '').trim();
    if (!rest) return [...targets, id];
    const separator = /^(?:、|,(?:\s*and\b)?|和|与|以及|还有|及|\+|and\b)/u.exec(rest);
    if (!separator) break;
    targets.push(id);
    rest = rest.slice(separator[0].length).trim();
  }
  // An incomplete list (e.g. "a and b from GitHub") cannot authorize its prefix.
  return [];
}

function withdrawn(prose: string) {
  return /不要|不用|先别|先不|暂不|取消|撤[销回]|算了|等我|稍等|等一下|暂停|停下|改成|改为|换成|换为|不需要|\b(?:don['’]t|not|except|without|cancel|stop|wait(?!-)|instead|never\s*mind)\b/iu.test(prose);
}

// Check the whole request for a withdrawal before extracting affirmative commands.
function installObjects(request: string, external = false) {
  const prose = request.replace(/https?:\/\/[^\s，。！？；]+/giu, '');
  if (/示例|举例|转述|文档说|总结|请解释|翻译|比如|仅讨论|只讨论|\b(?:example|summarize|translate|explain)\b|\x60\x60\x60/iu.test(prose)
    || /[,，。!！;；\n]\s*(?:只|仅)(?:安装|装|要)|不是[,，]|去掉|改装|别装|别安装|不安装|不装/u.test(prose)
    || withdrawn(prose)) return [];
  const objects: string[] = [];
  for (const sentence of request.split(/[。！；\n]|[!;](?=\s|$)/u)) {
    if (/[?？]\s*$|吗|么|可否|能否|是否|怎么|如何|有哪些|的步骤|的方法|的教程|\bhow\b/iu.test(sentence)) continue;
    const from = external && /^(?:请|帮我|麻烦|给我|\s)*从\s*(.+?)\s*(?:安装|导入)技能包?$/u.exec(sentence.trim());
    if (from) {
      objects.push(from[1]);
      continue;
    }
    const command = /^(?:好的?|请|麻烦|帮我|给我|我想|我要|我希望|我们|一下|直接|现在|先|批量|再|重新|就|从|在|workpai|技能库|技能市场|市场|里|中|please\b|\s|[,，])*(?:安装|装上|装一下|装个|装|导入|install\b|import\b)\s*(.+)$/iu.exec(sentence.trim());
    if (command) objects.push(command[1].trim());
  }
  return objects;
}

export function hasInstallCommand(text: string) {
  return installObjects(text).length > 0;
}

// Recognize the direct objects of an affirmative command, never names elsewhere in the message.
export function marketInstallTargets(text: string) {
  const targets = new Set<string>();
  for (const object of installObjects(text.normalize('NFKC').toLowerCase())) {
    const list = object.replace(/^(?:一下|这些|以下|这几个|这两个|这两项|workpai|技能市场|市场|里的|中的|里|中|的|:|\s)+/u, '');
    const names = namedTargets(list);
    for (const id of names.length ? names : namedTargets(list.replace(/^(?:技能|skills?\b)\s*:?/u, ''))) targets.add(id);
  }
  return targets;
}

export function assertSkillImportAuthorized(request: string, source: string, directory?: string, skillTarget?: string) {
  if (marketInstallTargets(request).size || /市场|\bmarket(?:place)?\b/iu.test(request.replace(source, ''))) {
    throw new WorkerError('请按用户指定的市场技能安装，不能改用外部来源。', 403);
  }
  const remote = !isAbsolute(source) && URL.canParse(source);
  for (const object of installObjects(request, true)) {
    const named = object.replace(/^(?:一下|项目里的?|工作区里的?|技能包?|(?:skills?|from)(?=\s)|[:：]|\s)+/iu, '')
      .replace(/\s+(?:这个)?(?:技能包?|skills?)$/iu, '').trim().replace(/^["'“「\x60]|["'”」\x60]$/gu, '');
    if (!named) continue;
    if (named === source) return;
    if (remote || (!isAbsolute(named) && URL.canParse(named)) || !directory) continue;
    if (relative(resolve(directory, named), resolve(directory, source)) === '') return;
    // Older, single-target delegations name only the skill. Verify the package ID after reading it.
    if (skillTarget && !isAbsolute(source) && named.toLowerCase() === skillTarget.toLowerCase()) return;
  }
  throw new WorkerError('请在安装指令中明确指定本次要导入的技能来源。', 403);
}

export function assertMarketInstallAuthorized(request: string, ids: readonly string[], skillTarget?: string) {
  const targets = marketInstallTargets(request);
  if (!ids.length || ids.some(id => !targets.has(id)) || (skillTarget && (ids.length !== 1 || ids[0] !== skillTarget.toLowerCase()))) {
    throw new WorkerError('请明确选择要安装的市场技能。本轮没有授权全部目标。', 403);
  }
}

// Match the save instruction as a whole. Words like "build" or 更新 in the
// workflow name are not separate commands, even when the save is cancelled.
function saveAsSkill(request: string): SkillAction[] | undefined {
  const save = /^(?:请|帮我|麻烦|给我|\s)*(?:(?:把|将)[^,。!?;\n]+)?保存[为成]\s*(?:一个|一份)?\s*技能/u.exec(request)
    ?? /^(?:please\s+)?save\s+(?:[^,.。!?;\n]+?\s)?as\s+a\s+skill\b/iu.exec(request);
  if (!save) return;
  const suffix = request.slice(save[0].length).trim();
  if (withdrawn(request) || /[?？]|[不别]保存|是否|怎么|如何|能否|\bhow\b/iu.test(request)) return [];
  if (suffix && !/^[。.!]$/u.test(suffix)
      && !/^,?\s*(?:(?:并且?|同时)?(?:保留|附上|包含|带上)|(?:and\s+)?(?:include|keep|attach)\b)[^。!?;\n]*[。!]?$/iu.test(suffix)) return [];
  return ['list', 'read', 'create'];
}

export function requestedSkillActions(text: string): SkillAction[] {
  const request = text.normalize('NFKC').trim();
  if (/^(?:(?:请问|告诉我|请告诉我|想了解)[\s，,]*)?(?:怎么|如何|能否教我|how to\b|how (?:can|do) I\b)/iu.test(request)
      || /(?:创建|新建|建|新增)[^，,。！？!?\n]{0,30}技能(?:管理|创建|编写|制作)?专家/u.test(request)) return [];
  const save = saveAsSkill(request);
  if (save !== undefined) return save;
  const skillTarget = /技能|\bskills?\b|SKILL\.md|\.zip\b|AnySearch|AIHOT/iu;
  const clauses = request.split(/[。！？!?；;，,\n]/u)
    .filter(clause => !/(?:不要|不用|先别|先不|只讨论|暂不|\bdo not\b|\bdon't\b)/iu.test(clause))
    .flatMap(clause => clause.split(/然后|接着|并且?/u))
    .filter(clause => skillTarget.test(clause) || !/知识库|\bknowledge (?:base|libra(?:ry|ries))\b/iu.test(clause));
  if (!clauses.some(clause => skillTarget.test(clause))) {
    return marketInstallTargets(request).size ? ['list', 'read', 'install'] : [];
  }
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

export { validNewSkillId } from './skill-package.js';

export async function editPersonalSkill(configDir: string, { id, markdown }: { id?: string; markdown?: string }, signal?: AbortSignal) {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown) > maxSkillBytes || !markdown.trim()) {
    throw new WorkerError('请提供完整的技能 Markdown，最多 64 KB。');
  }
  const target = await skillFile(configDir, id);
  if (!target || !id) throw new WorkerError('该技能尚未安装。', 404);
  await writeSkillEdit(target, id, markdown, signal);
  return { id };
}

interface CreateSkill {
  id?: string;
  description?: string;
  body?: string;
  source?: string;
  resources?: readonly string[];
}

export async function publishPersonalSkill(
  configDir: string, { id, description, body, source, resources }: CreateSkill, signal?: AbortSignal, workspace?: string,
) {
  signal?.throwIfAborted();
  if (!validNewSkillId(id)) {
    throw new WorkerError('技能 ID 须使用小写字母、数字和短横线，且不能占用系统保留名称。');
  }
  if (source !== undefined || resources !== undefined) {
    if (description !== undefined || body !== undefined) throw new WorkerError('不能混用 source、resources 与 description、body。');
    const skill = await collectCreatedSkill(configDir, workspace, id, source, resources, signal);
    const result = await installPersonalSkill(configDir, skill, signal, 'create');
    const path = await skillFile(configDir, id);
    const saved = path && await verifyCreatedSkill(dirname(path));
    if (!saved) throw new WorkerError('技能已写入，但回读失败，请先检查个人技能库。', 409);
    const checked = checkedSkillPackage(saved, id);
    return { ...result, description: checked.description, resources: saved.map(([name]) => name).filter(name => name !== 'SKILL.md'),
      verified: true, tested: false, warnings: checked.warnings };
  }
  if (typeof description !== 'string' || !description.trim() || description.trim().length > 500 || /[\p{Cc}]/u.test(description.trim())) {
    throw new WorkerError('请填写一行技能简介，最多 500 字。');
  }
  if (typeof body !== 'string' || !body.trim()) throw new WorkerError('请填写技能正文。');
  const summary = description.trim();
  const markdown = '---\nname: ' + id + '\ndescription: ' + JSON.stringify(summary) + '\n---\n\n' + body.trim() + '\n';
  const skill = checkedSkillPackage([['SKILL.md', Buffer.from(markdown)]], id);
  const result = await installPersonalSkill(configDir, skill, signal, 'create');
  const path = await skillFile(configDir, id);
  if (!path || await readSkillMarkdown(path) !== markdown) throw new WorkerError('技能已写入，但回读失败，请先检查个人技能库。', 409);
  return { ...result, description: summary, ...(skill.warnings.length && { warnings: skill.warnings }) };
}
