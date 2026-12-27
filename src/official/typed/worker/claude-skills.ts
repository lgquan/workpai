import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import { aihotServer, aihotTool } from './aihot.js';
import { anySearchServer, anySearchTool } from './anysearch.js';
import { skillNamespace } from './claude-tool-access.js';
import { ClaudeWorkerError } from './errors.js';
import { isExternalSkillId } from './external-skills.js';
import type { WorkerSkillSummary } from './worker-skill-catalog.js';

export interface SkillFiles {
  skillFile(configDir: string, name: string): Promise<string | undefined>;
  readSkillMarkdown(path: string): Promise<string>;
  parseSkillMarkdown(markdown: string): { description?: string; body: string };
  stageSkillResources(source: string, target: string, signal: AbortSignal, external?: boolean): Promise<string[]>;
}

export interface MountedSkill {
  id: string;
  description: string;
  markdown: string;
  directory: string;
  files: string[];
}

export interface ProjectSkills {
  // null means discovery failed. An empty array is a successfully read, empty catalog.
  catalog: readonly WorkerSkillSummary[] | null;
  requested?: readonly string[];
  enabled(id: string): boolean;
  mount(id: string | undefined, prepare: (id: string) => Promise<MountedSkill>): Promise<MountedSkill>;
}

export interface ClaudeSkillsOptions {
  configRoot: string;
  resolveExternalSkill?(id: string): Promise<{ path: string; markdown: string } | undefined>;
  skills: readonly string[];
  projectSkills?: ProjectSkills;
  reviewPlan?: boolean;
  signal: AbortSignal;
  reloadSkills(): ReturnType<Query['reloadSkills']> | undefined;
}

export function bindClaudeSkills({ skillFile, readSkillMarkdown, parseSkillMarkdown, stageSkillResources }: SkillFiles) {
  async function listClaudeWorkerSkills(configDir: string, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await readdir(join(configDir, 'skills'), { withFileTypes: true });
    } catch (error) {
      signal?.throwIfAborted();
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
    const folders = entries.filter(entry => entry.isDirectory());
    const ids: string[] = [];
    const batchSize = 16;
    for (let start = 0; start < folders.length; start += batchSize) {
      signal?.throwIfAborted();
      const checked = await Promise.all(folders.slice(start, start + batchSize).map(async ({ name }) => {
        const path = await skillFile(configDir, name).catch(() => undefined);
        return path && name;
      }));
      for (const id of checked) if (id) ids.push(id);
    }
    signal?.throwIfAborted();
    return ids.sort();
  }

  async function copySkill(configDir: string, plugin: string, name: string, signal: AbortSignal,
    resolveExternalSkill: ClaudeSkillsOptions['resolveExternalSkill']): Promise<MountedSkill> {
    const external = isExternalSkillId(name);
    const reference = external ? await resolveExternalSkill?.(name) : undefined;
    const file = external ? undefined : await skillFile(configDir, name);
    const source = reference?.path ?? (file && dirname(file));
    const text = reference?.markdown ?? (file && await readSkillMarkdown(file));
    if (!source || text === undefined) throw new ClaudeWorkerError('所选技能不可用，请检查技能来源和启用状态。');
    const markdown = text.replace(/^\uFEFF/, '');

    // Retain only the skill name and description in the runtime frontmatter.
    const { description: declaredDescription, body } = parseSkillMarkdown(markdown);
    const description = declaredDescription || name;
    const directory = join(plugin, 'skills', name);
    const staging = await mkdtemp(join(plugin, '.skill-'));
    try {
      const files = await stageSkillResources(source, staging, signal, external);
      await writeFile(join(staging, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${body}`);
      signal.throwIfAborted();
      await rename(staging, directory);
      return { id: name, description, markdown, directory, files };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  function createClaudeSkills({ configRoot, skills, projectSkills, resolveExternalSkill, reviewPlan, signal, reloadSkills }: ClaudeSkillsOptions) {
    const selectedSkills = new Set<string>();
    const skillResources = new Map<string, string>();
    const skillLoads = new Map<string, Promise<MountedSkill>>();
    const hasSkill = (id: string) => selectedSkills.has(id) && (!projectSkills || projectSkills.enabled(id));
    const useAnySearch = !reviewPlan && (Boolean(projectSkills) || skills.includes(anySearchServer));
    const useAihot = !reviewPlan && (Boolean(projectSkills) || skills.includes(aihotServer));
    let plugin: string | undefined;

    function prepareSkill(id: string) {
      if (!plugin) throw new ClaudeWorkerError('所选技能不可用，请检查技能安装和启用状态。');
      let load = skillLoads.get(id);
      if (!load) {
        load = copySkill(configRoot, plugin, id, signal, resolveExternalSkill).then(skill => {
          for (const file of ['SKILL.md', ...skill.files]) skillResources.set(join(skill.directory, file), id);
          return skill;
        }).catch(error => {
          skillLoads.delete(id);
          throw error;
        });
        skillLoads.set(id, load);
      }
      return load;
    }

    async function useSkill(id: string | undefined) {
      if (!projectSkills) throw new ClaudeWorkerError('所选技能不可用，请检查技能安装和启用状态。');
      const skill = await projectSkills.mount(id, prepareSkill);
      const selectedId = id ?? skill.id;
      const added = !selectedSkills.has(selectedId);
      selectedSkills.add(selectedId);
      if (added) await reloadSkills()?.catch(() => {});
      const tools = id === anySearchServer && useAnySearch ? [anySearchTool] : id === aihotServer && useAihot ? [aihotTool] : [];
      return { ...skill, tools };
    }

    async function mount() {
      const mountedCatalog: string[] = [];
      const requestedSkills = new Set(projectSkills?.requested);
      if (skills.length || projectSkills) {
        plugin = await mkdtemp(join(configRoot, 'worker-skills-'));
        const manifestDir = join(plugin, '.claude-plugin');
        await mkdir(manifestDir);
        await writeFile(join(manifestDir, 'plugin.json'), JSON.stringify({ name: skillNamespace }));
        await mkdir(join(plugin, 'skills'));
        for (const id of new Set([...skills, ...requestedSkills])) {
          try {
            if (projectSkills && requestedSkills.has(id)) await projectSkills.mount(id, prepareSkill);
            else await prepareSkill(id);
            selectedSkills.add(id);
            if (projectSkills && hasSkill(id)) mountedCatalog.push(`${skillNamespace}:${id}`);
          } catch (error) {
            if (!projectSkills || requestedSkills.has(id)) throw error;
            signal.throwIfAborted();
          }
        }
      }
      const sdkSkills: NonNullable<Options['skills']> = projectSkills ? 'all' : [...selectedSkills].map(id => `${skillNamespace}:${id}`);
      return { plugin, mountedCatalog, requestedSkills, sdkSkills };
    }

    async function close() {
      await Promise.allSettled(skillLoads.values());
      if (plugin) await rm(plugin, { recursive: true, force: true }).catch(() => {});
    }

    return { hasSkill, skillResources, useAnySearch, useAihot, useSkill, mount, close };
  }

  return { listClaudeWorkerSkills, createClaudeSkills };
}
