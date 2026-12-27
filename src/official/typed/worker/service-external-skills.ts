import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { WorkerError } from './errors.js';
import { discoverExternalSkills, readExternalSkill, type ExternalSkill } from './external-skills.js';

type Reference = Pick<ExternalSkill, 'id' | 'source' | 'name' | 'entry' | 'path'>;
interface Grant extends Reference { digest: string }
export interface ExternalSettings {
  // Keep directories for older builds. Never use saved paths as discovery roots.
  externalSkills?: { enabled: Record<string, Grant>; directories: string[]; detached: Reference[] };
}

function settingsForWrite(draft: ExternalSettings) {
  return draft.externalSkills ??= { enabled: {}, directories: [], detached: [] };
}

function grant({ id, name, source, entry, path, markdown, openaiYaml }: ExternalSkill): Grant {
  const digest = createHash('sha256').update(JSON.stringify([path, markdown, openaiYaml])).digest('hex');
  return { id, name, source, entry, path, digest };
}

function matches(skill: ExternalSkill, allowed: Grant | undefined, revision = grant(skill).digest) {
  return allowed?.id === skill.id && allowed.path === skill.path && allowed.digest === revision;
}

function summary({ id, name, description }: ExternalSkill) {
  return { id, name, description, category: '外部技能', installed: true, marketplace: false };
}

export interface ExternalOptions {
  externalSkillDirectory?: string;
}

export function createExternalSkills({ externalSkillDirectory, getState }: ExternalOptions & { getState(): ExternalSettings }) {
  // Check the logical entry, not the real path: a shared skill may be a junction into an app directory.
  function fromDefault({ source, entry }: Reference) {
    return source === externalSkillDirectory && (entry === source || dirname(entry) === source);
  }

  function enabledGrant(id: string, draft: ExternalSettings) {
    const allowed = draft.externalSkills?.enabled[id];
    return allowed && fromDefault(allowed) ? allowed : undefined;
  }

  function externalSources() {
    const detached = getState().externalSkills?.detached ?? [];
    return { defaultDirectory: externalSkillDirectory,
      detached: detached.filter(fromDefault).map(({ id, name, path }) => ({ id, name, path })) };
  }

  async function discover(draft: ExternalSettings) {
    if (!externalSkillDirectory) return [];
    const detached = new Set(draft.externalSkills?.detached.filter(fromDefault).map(item => item.id));
    return (await discoverExternalSkills(externalSkillDirectory)).filter(item => !detached.has(item.id));
  }

  async function rows(draft: ExternalSettings) {
    const skills = await discover(draft);
    const enabled = new Map(Object.entries(draft.externalSkills?.enabled ?? {}).filter(([, grant]) => fromDefault(grant)));
    const rows = [];
    for (const skill of skills) {
      const revision = grant(skill).digest;
      const active = matches(skill, enabled.get(skill.id), revision);
      rows.push({ ...summary(skill), enabled: active,
        external: { source: skill.source, path: skill.path, status: 'ready', revision, changed: enabled.has(skill.id) && !active } });
      enabled.delete(skill.id);
    }
    for (const { id, name, source, path } of enabled.values()) {
      rows.push({ id, name, description: '', category: '外部技能', installed: true, marketplace: false,
        enabled: true, external: { source, path, status: 'unavailable' } });
    }
    return rows;
  }

  async function lookup(id: string, draft: ExternalSettings) {
    return (await discover(draft)).find(item => item.id === id);
  }

  async function find(id: string, draft = getState()) {
    const skill = await lookup(id, draft);
    if (!skill) throw new WorkerError('未找到外部技能，请重新打开「已安装」。', 404);
    return skill;
  }

  // Viewing a discovered file does not grant the Worker permission to use it.
  async function reviewedFile(id: string, revision?: string) {
    if (!revision) return;
    const skill = await lookup(id, getState());
    if (skill && grant(skill).digest === revision) return join(skill.path, 'SKILL.md');
  }

  async function toggle(draft: ExternalSettings, id: string, enabled: boolean, revision?: string) {
    const settings = settingsForWrite(draft);
    if (!enabled && enabledGrant(id, draft)) {
      delete settings.enabled[id];
      return;
    }
    const skill = await find(id, draft);
    if (!enabled) return;
    const current = grant(skill);
    if (revision !== undefined && revision !== current.digest) {
      throw new WorkerError('技能来源或内容已更改，请重新打开「已安装」并核对。', 409);
    }
    settings.enabled[id] = current;
  }

  async function detach(draft: ExternalSettings, id: string) {
    const settings = settingsForWrite(draft);
    const { name, entry, path, source } = enabledGrant(id, draft) ?? await find(id, draft);
    settings.detached.push({ id, name, entry, path, source });
    delete settings.enabled[id];
  }

  function restore(draft: ExternalSettings, id: string) {
    const settings = settingsForWrite(draft);
    const index = settings.detached.findIndex(item => item.id === id && fromDefault(item));
    if (index < 0) throw new WorkerError('未找到已解除的外部技能。', 404);
    settings.detached.splice(index, 1);
  }

  // Re-read only opted-in entries. Never infer a filesystem path from a model-supplied id.
  async function resolveEnabled(id: string, draft = getState()) {
    const allowed = enabledGrant(id, draft);
    if (!allowed) return;
    const skill = await readExternalSkill(allowed.entry);
    if (skill && matches(skill, allowed)) return skill;
  }

  async function available(draft: ExternalSettings, ids?: readonly string[], signal?: AbortSignal) {
    const rows = [];
    for (const id of Object.keys(draft.externalSkills?.enabled ?? {})) {
      signal?.throwIfAborted();
      if (ids && !ids.includes(id)) continue;
      const skill = await resolveEnabled(id, draft);
      if (skill) rows.push({ ...summary(skill), enabled: true });
    }
    return rows;
  }

  return { externalSources, rows, find, reviewedFile, toggle, detach, restore, enabledGrant, available, resolveEnabled };
}
