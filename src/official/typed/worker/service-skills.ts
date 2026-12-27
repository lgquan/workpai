import { unlink } from 'node:fs/promises';
import type { ClaudeWorkerOptions } from './claude-worker.js';
import type { bindClaudeSkills } from './claude-skills.js';
import { WorkerError } from './errors.js';
import { isExternalSkillId } from './external-skills.js';
import { createExternalSkills, type ExternalOptions, type ExternalSettings } from './service-external-skills.js';
import { assertSkillImportAuthorized, editPersonalSkill, publishPersonalSkill, requestedSkillActions } from './skill-authoring.js';
import { readSkillMarkdown, skillFile } from './skill-files.js';
import { collectSkillImport, installPersonalSkill, removeImportedSkill } from './skill-import.js';
import {
  installedSkillInfo, installCatalogSkill, installMarketSkill, marketEntries, marketSkill,
  rankWorkerSkills, uninstallMarketSkill, type SkillRanking,
} from './skill-market.js';
import { installMarketTargets, listMarketSkills, readMarketState } from './service-market.js';
import { pendingStatuses } from './worker-session.js';
import type { WorkerSkillSummary } from './worker-skill-catalog.js';
import type { TaskScope } from './worker-state.js';

type SkillInput = Parameters<NonNullable<ClaudeWorkerOptions['skillManager']>>[0];
interface SkillOptions {
  request: string | false | undefined;
  workspace?: string;
  executionDirectory?: string;
  signal: AbortSignal;
  skillTarget?: string;
}
interface SkillSettings extends ExternalSettings { anySearchEnabled?: boolean; disabledSkills?: string[] }
export interface ServiceSkillState extends SkillSettings {
  workers: { skills: string[] }[];
  projectSkills?: Record<string, string[]>;
  tasks: { select(scope: TaskScope): { config?: { skills?: string[] } }[] };
}
interface ServiceSkillDependencies extends ExternalOptions {
  configDir: string;
  getState(): ServiceSkillState;
  requireOpen(): void;
  usableWorkspace(path: string): Promise<string>;
  transaction<T>(change: (draft: ServiceSkillState) => Promise<T>): Promise<T>;
  listClaudeWorkerSkills: ReturnType<typeof bindClaudeSkills>['listClaudeWorkerSkills'];
}

export function createServiceSkills(deps: ServiceSkillDependencies) {
  const { configDir, getState, requireOpen, usableWorkspace, transaction, listClaudeWorkerSkills } = deps;
  const external = createExternalSkills(deps);

  async function marketSnapshot(draft: SkillSettings = getState()) {
    const state = await readMarketState(configDir, marketSkill.id, skillEnabled(marketSkill.id, draft));
    return { ...marketSkill, marketplace: true, ...state, complete: state.verified, repairable: state.status === 'needs_repair' };
  }

  function skillEnabled(id: string, draft: SkillSettings = getState()) {
    if (isExternalSkillId(id)) return Boolean(external.enabledGrant(id, draft));
    return id === marketSkill.id ? draft.anySearchEnabled !== false : !draft.disabledSkills?.includes(id);
  }

  async function skillCatalog(ids: readonly string[], draft: SkillSettings = getState()) {
    const rows = await Promise.all(ids.map(async id => {
      const info = await installedSkillInfo(configDir, id);
      return info && { ...info, installed: true, complete: true, enabled: skillEnabled(id, draft) };
    }));
    return rows.filter(row => row !== undefined);
  }

  async function availableSkillInfo(draft: SkillSettings, ids?: readonly string[], signal?: AbortSignal) {
    const installed = ids ?? await listClaudeWorkerSkills(configDir, signal);
    const enabled = installed.filter(id => !isExternalSkillId(id) && skillEnabled(id, draft));
    const available = [];
    const batchSize = 16;
    for (let start = 0; start < enabled.length; start += batchSize) {
      signal?.throwIfAborted();
      const batch = await Promise.all(enabled.slice(start, start + batchSize)
        .map(id => installedSkillInfo(configDir, id).catch(() => undefined)));
      for (const row of batch) if (row) available.push(row);
    }
    return [...available, ...await external.available(draft, ids, signal)];
  }

  async function availableWorkerSkills(signal: AbortSignal): Promise<readonly WorkerSkillSummary[]> {
    const skills = await availableSkillInfo(getState(), undefined, signal);
    signal.throwIfAborted();
    return skills.map(({ id, name, description }) => ({
      id, name, source: isExternalSkillId(id) ? 'external' : 'personal', description,
    }));
  }

  async function findWorkerSkills(query: string, {
    ids, draft = getState(), ...ranking
  }: SkillRanking & { ids?: readonly string[]; draft?: SkillSettings } = {}) {
    return rankWorkerSkills(await availableSkillInfo(draft, ids), query, ranking);
  }

  async function installedSkillRows(draft: SkillSettings = getState()) {
    const local = (await listClaudeWorkerSkills(configDir)).filter(id => id !== marketSkill.id);
    return [await marketSnapshot(draft), ...await skillCatalog(local, draft)];
  }

  async function marketSkills(draft: SkillSettings = getState()) {
    const installed = await installedSkillRows(draft);
    const installedIds = new Set(installed.map(skill => skill.id));
    const rows = [...installed, ...marketEntries.filter(skill => !installedIds.has(skill.id)), ...await external.rows(draft)];
    return Promise.all(rows.map(async row => {
      if (row.id === marketSkill.id || !('marketplace' in row) || !row.marketplace) return row;
      const state = await readMarketState(configDir, row.id, skillEnabled(row.id, draft));
      return { ...row, ...state, complete: state.verified };
    }));
  }

  async function listSkills(
    { query, scope, offset = 0, limit = scope === 'market' ? 10 : 50 }: Pick<SkillInput, 'query' | 'scope' | 'offset' | 'limit'> = {},
    { enabledOnly = false } = {},
  ) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000
        || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new WorkerError('技能列表分页参数无效。');
    }
    if (scope === 'market') return listMarketSkills(configDir, skillEnabled, query, offset, limit);
    const term = query?.trim().toLowerCase();
    const matches = [...await installedSkillRows(), ...await external.available(getState())].filter(skill => (!enabledOnly || (skill.installed && skill.enabled))
      && (!term || [skill.id, skill.name, skill.description, skill.category].some(value => value?.toLowerCase().includes(term))));
    const skills = matches.slice(offset, offset + limit).map(({ id, name, description = '', installed, enabled }) => ({
      id, name, description: description.slice(0, 1000), ...(description.length > 1000 && { descriptionTruncated: true }),
      installed, enabled, ...(isExternalSkillId(id) && { external: true }),
    }));
    const nextOffset = offset + skills.length;
    return { skills, total: matches.length, offset, limit, hasMore: nextOffset < matches.length,
      ...(nextOffset < matches.length && { nextOffset }) };
  }

  async function skillDetails(id: string) {
    if (isExternalSkillId(id)) {
      const skill = await external.resolveEnabled(id);
      if (!skill) throw new WorkerError('外部技能未启用或当前不可用。', 404);
      return { id, markdown: skill.markdown };
    }
    const path = await skillFile(configDir, id);
    if (!path) throw new WorkerError('该技能尚未安装。', 404);
    return { id, markdown: await readSkillMarkdown(path) };
  }

  async function removeSkill(draft: ServiceSkillState, id: string) {
    if (isExternalSkillId(id)) {
      await external.detach(draft, id);
    } else if (id === marketSkill.id) {
      await uninstallMarketSkill(configDir);
      draft.anySearchEnabled = false;
    } else {
      const path = await skillFile(configDir, id);
      if (!path) throw new WorkerError('该技能尚未安装。', 404);
      if (!await removeImportedSkill(path)) await unlink(path);
      draft.disabledSkills = [...new Set([...(draft.disabledSkills ?? []), id])];
    }
    unbindSkill(draft, id);
  }

  function unbindSkill(draft: ServiceSkillState, id: string) {
    for (const worker of draft.workers) worker.skills = worker.skills.filter(name => name !== id);
    const projectSkills = draft.projectSkills ?? {};
    for (const [conversationId, ids] of Object.entries(projectSkills)) {
      if (ids.includes(id)) projectSkills[conversationId] = ids.filter(name => name !== id);
    }
    for (const task of draft.tasks.select({ statuses: [...pendingStatuses] })) {
      if (task.config?.skills?.includes(id)) {
        task.config.skills = task.config.skills.filter(name => name !== id);
      }
    }
  }

  async function toggleSkill(draft: ServiceSkillState, enabled: boolean, id: string) {
    if (!await skillFile(configDir, id)) throw new WorkerError('该技能尚未安装。', 404);
    if (id === marketSkill.id) {
      draft.anySearchEnabled = enabled;
      return;
    }
    const disabled = new Set(draft.disabledSkills ?? []);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    draft.disabledSkills = [...disabled];
  }

  async function installOne(draft: ServiceSkillState, id: string, signal?: AbortSignal) {
    const state = await readMarketState(configDir, id, skillEnabled(id, draft));
    if (state.status !== 'available') return { ...state, status: state.status };
    signal?.throwIfAborted();
    if (id === marketSkill.id) await installMarketSkill(configDir, signal);
    else await installCatalogSkill(configDir, id, signal);
    const verified = await readMarketState(configDir, id, true);
    if (!verified.verified) throw new WorkerError(verified.issue ?? '安装后回读失败，请先重新核对当前状态。', 409);
    if (id === marketSkill.id) draft.anySearchEnabled = true;
    else draft.disabledSkills = draft.disabledSkills?.filter(name => name !== id);
    return { ...verified, status: 'installed' as const };
  }

  async function manageSkills(input: SkillInput, { request, workspace, executionDirectory, signal, skillTarget }: SkillOptions) {
    requireOpen();
    signal.throwIfAborted();
    const { action, id, ids, scope, source: path, resources } = input;
    if (id && isExternalSkillId(id) && action !== 'read') {
      throw new WorkerError('外部技能为只读引用，请在「已安装」中管理。', 403);
    }
    if ((scope !== undefined && scope !== 'library' && scope !== 'market')
      || (scope === 'market' && action !== 'install' && action !== 'list')
      || (ids !== undefined && (action !== 'install' || scope !== 'market'))
      || (resources !== undefined && action !== 'create')
      || (path !== undefined && (scope === 'market' || (action !== 'create' && action !== 'install') || (action === 'install' && id !== undefined)))
      || (action === 'list' && id !== undefined)
      || (action !== 'create' && (input.description !== undefined || input.body !== undefined))
      || (action !== 'edit' && input.markdown !== undefined)) {
      throw new WorkerError('技能操作参数冲突，请检查操作、来源、目标和资源清单。');
    }
    if (action === 'list' && scope === 'market') return listSkills(input);
    if (!request || action === 'use' || !requestedSkillActions(request).includes(action)) {
      throw new WorkerError('本轮用户请求未授权该技能操作。', 403);
    }
    if (action === 'list') {
      return listSkills(input);
    }
    if (action === 'read') {
      if (!id) throw new WorkerError('请选择技能 ID。');
      return skillDetails(id);
    }
    if (action === 'install' && (scope === 'market' || (scope === undefined && id === marketSkill.id))) {
      return installMarketTargets(input, request, signal, skillTarget, target => transaction(async draft => {
        requireOpen();
        signal.throwIfAborted();
        return installOne(draft, target, signal);
      }));
    }
    const directory = workspace && path !== undefined ? executionDirectory ?? await usableWorkspace(workspace) : undefined;
    if (action === 'install' && path !== undefined) assertSkillImportAuthorized(request, path, directory, skillTarget);
    const source = action === 'install'
      ? await collectSkillImport(input.source, { request, configDir, workspace: directory }, signal)
      : undefined;
    if (action === 'install' && skillTarget) {
      const selected = skillTarget.normalize('NFKC').trim().toLowerCase();
      const actual = source?.id ?? id;
      if (actual !== selected) throw new WorkerError(`来源技能 ID 为「${actual ?? '未知'}」，请用户确认要安装的技能 ID。`, 409);
    }
    return transaction(async draft => {
      requireOpen();
      signal.throwIfAborted();
      switch (action) {
        case 'create':
        case 'install': {
          if (action === 'install' && !source) throw new WorkerError('请提供技能下载链接或本地路径。');
          const skill = source ? await installPersonalSkill(configDir, source, signal)
            : await publishPersonalSkill(configDir, input, signal, directory);
          if (!skill.existing) draft.disabledSkills = draft.disabledSkills?.filter(name => name !== skill.id);
          return { ...skill, action, enabled: skillEnabled(skill.id, draft) };
        }
        case 'edit':
          return { ...await editPersonalSkill(configDir, input, signal), action };
        case 'remove':
          if (!id) throw new WorkerError('请选择技能 ID。');
          await removeSkill(draft, id);
          return { id, action };
        case 'enable':
        case 'disable':
          if (!id) throw new WorkerError('请选择技能 ID。');
          await toggleSkill(draft, action === 'enable', id);
          return { id, action, enabled: action === 'enable' };
      }
    });
  }

  function desktopSkillFile(id: string, revision?: string) {
    if (isExternalSkillId(id)) return external.reviewedFile(id, revision);
    return skillFile(configDir, id);
  }

  async function marketSkillDetails(id = marketSkill.id) {
    if (isExternalSkillId(id)) return { markdown: (await external.find(id)).markdown };
    const { markdown } = await skillDetails(id);
    return { markdown };
  }

  async function repairMarketSkill() {
    return transaction(async draft => {
      requireOpen();
      const state = await marketSnapshot(draft);
      if (!state.repairable) throw new WorkerError(state.issue ?? '当前没有可补齐的 AnySearch 文件。', 409);
      await installMarketSkill(configDir);
      const result = await marketSnapshot(draft);
      if (!result.complete) throw new WorkerError(result.issue ?? '补齐后核对失败。', 409);
      return marketSkills(draft);
    });
  }

  async function removeMarketSkill(id = marketSkill.id) {
    return transaction(async draft => {
      requireOpen();
      await removeSkill(draft, id);
      return marketSkills(draft);
    });
  }

  async function restoreExternalSkill(id: string) {
    return transaction(async draft => {
      requireOpen();
      external.restore(draft, id);
      return marketSkills(draft);
    });
  }

  async function setMarketSkill(enabled: boolean, id = marketSkill.id, revision?: string) {
    return transaction(async draft => {
      requireOpen();
      if (isExternalSkillId(id)) {
        await external.toggle(draft, id, enabled, revision);
        if (!enabled) unbindSkill(draft, id);
      } else if (enabled && !await skillFile(configDir, id)) {
        const result = await installOne(draft, id);
        if (!result.verified) throw new WorkerError(result.issue ?? '请检查市场安装状态。', 409);
      } else await toggleSkill(draft, enabled, id);
      return marketSkills(draft);
    });
  }

  return {
    skillEnabled, skillCatalog, availableWorkerSkills, findWorkerSkills, marketSkills, listSkills, skillDetails, manageSkills,
    marketSkillDetails, repairMarketSkill, removeMarketSkill, setMarketSkill, restoreExternalSkill, externalSources: external.externalSources,
    desktopSkillFile, resolveExternalSkill: external.resolveEnabled,
  };
}

export type ServiceSkills = ReturnType<typeof createServiceSkills>;
