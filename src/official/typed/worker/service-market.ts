import { WorkerError } from './errors.js';
import { assertMarketInstallAuthorized, marketNames } from './skill-authoring.js';
import { marketAliases } from './skill-market-aliases.js';
import { inspectMarketSkill, marketEntries, marketSkill, marketSource, type MarketState } from './skill-market.js';

const catalog = [marketSkill, ...marketEntries];

export async function readMarketState(configDir: string, id: string, enabled: boolean): Promise<MarketState> {
  try {
    return await inspectMarketSkill(configDir, id, enabled);
  } catch (error) {
    return { status: 'failed', installed: false, enabled: false, verified: false,
      issue: error instanceof WorkerError ? error.message : '读取市场技能失败，请检查技能目录和读取权限。' };
  }
}

export async function listMarketSkills(
  configDir: string, enabled: (id: string) => boolean, query: string | undefined, offset: number, limit: number,
) {
  const term = query?.normalize('NFKC').trim().toLowerCase();
  const matches = catalog.flatMap(skill => {
    const aliases = marketAliases[skill.id] ?? [];
    const names = [skill.id, skill.name.toLowerCase(), ...aliases.map(name => name.toLowerCase())];
    const score = !term ? 1 : names.includes(term) ? 3 : names.some(name => name.includes(term)) ? 2
      : [skill.category, skill.description].some(text => text.toLowerCase().includes(term)) ? 1 : 0;
    return score ? [{ skill, aliases, score }] : [];
  }).sort((a, b) => b.score - a.score);
  const skills = await Promise.all(matches.slice(offset, offset + limit).map(async ({ skill, aliases }) => ({
    ...skill, aliases, ...marketSource(skill.id), ...await readMarketState(configDir, skill.id, enabled(skill.id)),
  })));
  const nextOffset = offset + skills.length;
  return { scope: 'market', skills, total: matches.length, offset, limit, hasMore: nextOffset < matches.length,
    ...(nextOffset < matches.length && { nextOffset }),
    ...(!matches.length && { hint: '请尝试代码审查、测试、调研等关键词，或省略 query 浏览市场。' }) };
}

type InstallResult = Omit<MarketState, 'status'> & { status: Exclude<MarketState['status'], 'available'> | 'installed' };

function installTargets(input: { id?: string; ids?: string[] }, request: string, skillTarget?: string) {
  if ((input.id === undefined) === (input.ids === undefined)) throw new WorkerError('请指定市场技能 id 或 ids，不能混用。');
  if (input.ids !== undefined && skillTarget) throw new WorkerError('委托一次仅支持安装一项，批量安装请在项目会话或临时聊天中进行。');
  const names = input.ids ?? [input.id];
  if (!Array.isArray(names) || !names.length || names.length > 100) throw new WorkerError('请指定 1～100 个市场技能。');
  const ids = [...new Set(names.map(name => {
    const id = typeof name === 'string' && marketNames.get(name.normalize('NFKC').trim().toLowerCase());
    if (!id || !catalog.some(skill => skill.id === id)) throw new WorkerError('市场中没有唯一匹配项，请先查询市场并确认技能 ID。');
    return id;
  }))];
  assertMarketInstallAuthorized(request, ids, skillTarget);
  return ids;
}

export async function installMarketTargets(
  input: { id?: string; ids?: string[] }, request: string, signal: AbortSignal, skillTarget: string | undefined,
  commit: (id: string) => Promise<InstallResult>,
) {
  const ids = installTargets(input, request, skillTarget);
  const results = [];
  for (const id of ids) {
    const source = marketSource(id);
    try {
      signal.throwIfAborted();
      const state = await commit(id);
      results.push({ ...source, ...state, nextStep: state.issue ?? (state.enabled
        ? '可在会话中选用。' : '已保留停用状态，需要时可明确启用。') });
    } catch (error) {
      // Only a cancelled, unpublished operation is counted as cancelled. Never retry a failed commit here.
      const cancelled = signal.aborted && error === signal.reason;
      const issue = cancelled ? '用户已取消。' : error instanceof WorkerError ? error.message : '写入或回读失败。';
      results.push({ ...source, status: cancelled ? 'cancelled' : 'failed', enabled: null, installed: null,
        verified: false, issue, nextStep: '请重新查询当前状态，确认后再试。' } as const);
    }
  }
  const receipt = { action: 'install', scope: 'market' } as const;
  if (input.ids) return { ...receipt, results };
  const result = results[0];
  if (skillTarget && !result.verified) throw new WorkerError(result.issue ?? '无法核实技能安装结果。', 409);
  return { ...receipt, ...result };
}
