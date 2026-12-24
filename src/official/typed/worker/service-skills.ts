import { unlink } from 'node:fs/promises';
import type { ClaudeWorkerOptions } from './claude-worker.js';
import type { bindClaudeSkills } from './claude-skills.js';
import { WorkerError } from './errors.js';
import { editPersonalSkill, publishPersonalSkill, requestedSkillActions } from './skill-authoring.js';
import { readSkillMarkdown, skillFile } from './skill-files.js';
import { collectSkillImport, installPersonalSkill, removeImportedSkill } from './skill-import.js';
import {
  installedSkillInfo, installCatalogSkill, installMarketSkill, marketEntries, marketSkill, marketSkillComplete,
  rankWorkerSkills, uninstallMarketSkill, type SkillRanking,
} from './skill-market.js';
import { pendingStatuses } from './worker-session.js';
import type { TaskScope } from './worker-state.js';

type SkillInput = Parameters<NonNullable<ClaudeWorkerOptions['skillManager']>>[0];
interface SkillOptions { request: string | false | undefined; workspace?: string; signal: AbortSignal; skillTarget?: string }
interface SkillSettings { anySearchEnabled?: boolean; disabledSkills?: string[] }
export interface ServiceSkillState extends SkillSettings {
  workers: { skills: string[] }[];
  projectSkills?: Record<string, string[]>;
  tasks: { select(scope: TaskScope): { config?: { skills?: string[] } }[] };
}
interface ServiceSkillDependencies {
  configDir: string;
  getState(): ServiceSkillState;
  requireOpen(): void;
  usableWorkspace(path: string): Promise<string>;
  transaction<T>(change: (draft: ServiceSkillState) => Promise<T>): Promise<T>;
  listClaudeWorkerSkills: ReturnType<typeof bindClaudeSkills>['listClaudeWorkerSkills'];
}

export function createServiceSkills(deps: ServiceSkillDependencies) {
  const { configDir, getState, requireOpen, usableWorkspace, transaction, listClaudeWorkerSkills } = deps;

  async function marketSnapshot(draft: SkillSettings = getState()) {
    const installed = Boolean(await skillFile(configDir, marketSkill.id));
    return { ...marketSkill, marketplace: true, installed, complete: installed && await marketSkillComplete(configDir),
      enabled: installed && draft.anySearchEnabled !== false };
  }

  function skillEnabled(id: string, draft: SkillSettings = getState()) {
    return id === marketSkill.id ? draft.anySearchEnabled !== false : !draft.disabledSkills?.includes(id);
  }

  async function skillCatalog(ids: readonly string[], draft: SkillSettings = getState()) {
    const rows = await Promise.all(ids.map(async id => {
      const info = await installedSkillInfo(configDir, id);
      return info && { ...info, installed: true, complete: true, enabled: skillEnabled(id, draft) };
    }));
    return rows.filter(row => row !== undefined);
  }

  async function findWorkerSkills(query: string, {
    ids, draft = getState(), ...ranking
  }: SkillRanking & { ids?: readonly string[]; draft?: SkillSettings } = {}) {
    const installed = ids ?? await listClaudeWorkerSkills(configDir);
    const available = await Promise.all(installed.filter(id => skillEnabled(id, draft))
      .map(id => installedSkillInfo(configDir, id).catch(() => undefined)));
    return rankWorkerSkills(available.filter(row => row !== undefined), query, ranking);
  }

  async function installedSkillRows(draft: SkillSettings = getState()) {
    const local = (await listClaudeWorkerSkills(configDir)).filter(id => id !== marketSkill.id);
    return [await marketSnapshot(draft), ...await skillCatalog(local, draft)];
  }

  async function marketSkills(draft: SkillSettings = getState()) {
    const installed = await installedSkillRows(draft);
    const installedIds = new Set(installed.map(skill => skill.id));
    return [...installed,
      ...marketEntries.filter(skill => !installedIds.has(skill.id)).map(skill =>
        ({ ...skill, installed: false, complete: false, enabled: false }))];
  }

  async function listSkills(
    { query, offset = 0, limit = 50 }: Pick<SkillInput, 'query' | 'offset' | 'limit'> = {}, { enabledOnly = false } = {},
  ) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000
        || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new WorkerError('技能列表分页参数无效。');
    }
    const term = query?.trim().toLowerCase();
    const matches = (await installedSkillRows()).filter(skill => (!enabledOnly || (skill.installed && skill.enabled))
      && (!term || [skill.id, skill.name, skill.description, skill.category].some(value => value?.toLowerCase().includes(term))));
    const skills = matches.slice(offset, offset + limit).map(({ id, name, description = '', installed, enabled }) => ({
      id, name, description: description.slice(0, 1000), ...(description.length > 1000 && { descriptionTruncated: true }),
      installed, enabled,
    }));
    const nextOffset = offset + skills.length;
    return { skills, total: matches.length, offset, limit, hasMore: nextOffset < matches.length,
      ...(nextOffset < matches.length && { nextOffset }) };
  }

  async function skillDetails(id: string) {
    const path = await skillFile(configDir, id);
    if (!path) throw new WorkerError('该技能尚未安装。', 404);
    return { id, markdown: await readSkillMarkdown(path) };
  }

  async function removeSkill(draft: ServiceSkillState, id: string) {
    if (id === marketSkill.id) {
      await uninstallMarketSkill(configDir);
      draft.anySearchEnabled = false;
    } else {
      const path = await skillFile(configDir, id);
      if (!path) throw new WorkerError('该技能尚未安装。', 404);
      if (!await removeImportedSkill(path)) await unlink(path);
      draft.disabledSkills = [...new Set([...(draft.disabledSkills ?? []), id])];
    }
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
    if (id === marketSkill.id) {
      if (enabled) await installMarketSkill(configDir);
      draft.anySearchEnabled = enabled;
      return;
    }
    if (!await skillFile(configDir, id)) throw new WorkerError('该技能尚未安装。', 404);
    const disabled = new Set(draft.disabledSkills ?? []);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    draft.disabledSkills = [...disabled];
  }

  async function manageSkills(input: SkillInput, { request, workspace, signal, skillTarget }: SkillOptions) {
    requireOpen();
    signal.throwIfAborted();
    const { action, id } = input;
    if (!request || action === 'search' || action === 'use' || !requestedSkillActions(request).includes(action)) {
      throw new WorkerError('本轮用户请求未授权该技能操作。', 403);
    }
    if (action === 'list') {
      return listSkills(input);
    }
    if (action === 'read') {
      if (!id) throw new WorkerError('请选择技能 ID。');
      return skillDetails(id);
    }
    const official = action === 'install' && id === marketSkill.id && !input.source;
    const source = action === 'install' && !official
      ? await collectSkillImport(input.source, { request, configDir, workspace: workspace && await usableWorkspace(workspace) }, signal)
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
          if (official) {
            await toggleSkill(draft, true, id);
            return { id, action, enabled: true };
          }
          if (action === 'install' && !source) throw new WorkerError('请提供技能下载链接或本地路径。');
          const skill = source ? await installPersonalSkill(configDir, source, signal)
            : await publishPersonalSkill(configDir, input, signal);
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

  async function marketSkillDetails(id = marketSkill.id) {
    const { markdown } = await skillDetails(id);
    return { markdown };
  }

  async function repairMarketSkill() {
    return transaction(async draft => {
      requireOpen();
      await installMarketSkill(configDir);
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

  async function setMarketSkill(enabled: boolean, id = marketSkill.id) {
    return transaction(async draft => {
      requireOpen();
      if (enabled && id !== marketSkill.id && !await skillFile(configDir, id)) {
        await installCatalogSkill(configDir, id);
        draft.disabledSkills = draft.disabledSkills?.filter(name => name !== id);
      } else await toggleSkill(draft, enabled, id);
      return marketSkills(draft);
    });
  }

  return {
    skillEnabled, skillCatalog, findWorkerSkills, marketSkills, listSkills, skillDetails, manageSkills,
    marketSkillDetails, repairMarketSkill, removeMarketSkill, setMarketSkill,
  };
}

export type ServiceSkills = ReturnType<typeof createServiceSkills>;
