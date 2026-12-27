import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import {
  bindClaudeSkills, type ClaudeSkillsOptions, type MountedSkill, type ProjectSkills, type SkillFiles,
} from '../../typed/worker/claude-skills.js';

declare const files: SkillFiles;
declare const run: Query | undefined;
const { createClaudeSkills, listClaudeWorkerSkills } = bindClaudeSkills(files);
const available: string[] = await listClaudeWorkerSkills('config');
const projectSkills: ProjectSkills = {
  catalog: [{ id: 'layout', name: 'layout', source: 'personal', description: 'Check the layout' }],
  requested: ['layout'],
  enabled: id => available.includes(id),
  async mount(id, prepare) {
    if (!id || !this.enabled(id)) throw new Error('Unavailable');
    return prepare(id);
  },
};
const options: ClaudeSkillsOptions = {
  configRoot: 'config', skills: available, projectSkills, reviewPlan: false,
  signal: new AbortController().signal, reloadSkills: () => run?.reloadSkills(),
};
const mounted = createClaudeSkills(options);
const { plugin, mountedCatalog, requestedSkills, sdkSkills } = await mounted.mount();
const sdk: Pick<Options, 'skills'> = { skills: sdkSkills };
const resource: string | undefined = mounted.skillResources.get('file');
const active: boolean = mounted.hasSkill('layout');
const skill: MountedSkill & { tools: string[] } = await mounted.useSkill('layout');
const closing: Promise<void> = mounted.close();
void [plugin, mountedCatalog, requestedSkills, sdk, resource, active, skill, closing];

// @ts-expect-error Every staged file must have a relative path.
bindClaudeSkills({ ...files, stageSkillResources: async () => [true] });
// @ts-expect-error The markdown parser must return the skill body.
bindClaudeSkills({ ...files, parseSkillMarkdown: () => ({ description: 'demo' }) });
// @ts-expect-error Project mounting must return the prepared skill and its resources.
createClaudeSkills({ ...options, projectSkills: { ...projectSkills, mount: async () => true } });
// @ts-expect-error The SDK reload operation returns an asynchronous response.
createClaudeSkills({ ...options, reloadSkills: () => false });
// @ts-expect-error A skill ID is a string.
void mounted.useSkill(42);
// @ts-expect-error Skill loading receives the signal owned by the run.
createClaudeSkills({ ...options, signal: new AbortController() });
