import type { WorkerRequestService } from '../../typed/worker/api.js';
import { bindSkillTools } from '../../typed/worker/claude-skill-tools.js';
import { bindClaudeSkills } from '../../typed/worker/claude-skills.js';
import { escapeRegExp } from '../../typed/worker/regexp.js';
import { createServiceSkills } from '../../typed/worker/service-skills.js';
import * as authoring from '../../typed/worker/skill-authoring.js';
import * as files from '../../typed/worker/skill-files.js';
import { collectSkillImport, installPersonalSkill } from '../../typed/worker/skill-import.js';
import { marketEntries, rankWorkerSkills } from '../../typed/worker/skill-market.js';

declare const deps: Parameters<typeof createServiceSkills>[0];
declare const signal: AbortSignal;
declare const nativeSkills: Parameters<typeof bindSkillTools>[1];
const { listClaudeWorkerSkills } = bindClaudeSkills(files);
bindSkillTools(authoring, nativeSkills);
const skills = createServiceSkills({ ...deps, listClaudeWorkerSkills });
const market: Pick<WorkerRequestService,
  'marketSkills' | 'marketSkillDetails' | 'setMarketSkill' | 'removeMarketSkill' | 'repairMarketSkill'> = skills;
void market;
const options = { request: 'Install the demo skill', workspace: 'project', configDir: 'config', signal };
void skills.manageSkills({ action: 'install', source: 'demo.zip' }, options);
void skills.listSkills({ offset: 0, limit: 5 }, { enabledOnly: true });
void skills.availableWorkerSkills(signal).then(entries => {
  for (const { id, name, source, description } of entries) {
    const row: [string, string, 'personal' | 'external', string] = [id, name, source, description];
    void row;
  }
  // @ts-expect-error the model-facing catalog must not include skill bodies
  void entries[0]?.markdown;
});
void skills.findWorkerSkills('test', { rankCategory: false, ids: ['demo'] });
void collectSkillImport('demo.zip', options, signal).then(skill => installPersonalSkill(options.configDir, skill, signal));
void authoring.publishPersonalSkill('config', { id: 'demo', description: 'Sample', body: 'Test' }, signal);
void authoring.publishPersonalSkill('config', { id: 'demo', source: 'draft', resources: ['assets/data.csv'] }, signal, 'workspace');
// @ts-expect-error draft resources are relative file names, never file contents
void authoring.publishPersonalSkill('config', { id: 'demo', source: 'draft', resources: [Buffer.alloc(1)] }, signal, 'workspace');
void files.stageSkillResources('from', 'to', signal);
rankWorkerSkills(marketEntries, 'demo', { limit: 5 });
escapeRegExp('demo.name');

// @ts-expect-error a caller must pass the request that authorizes a skill operation
void skills.manageSkills({ action: 'remove', id: 'demo' }, { signal });
// @ts-expect-error creation uses plain Markdown
void authoring.publishPersonalSkill('config', { id: 'demo', body: Buffer.alloc(1) });
// @ts-expect-error resource collection needs a signal rather than the controller
void files.stageSkillResources('from', 'to', new AbortController());
// @ts-expect-error a package preserves bytes and cannot replace a binary resource with text
void installPersonalSkill('config', { id: 'demo', files: [['SKILL.md', 'content']] });
// @ts-expect-error the install request cannot omit the directory used for isolation
void collectSkillImport('demo.zip', { request: 'Install the demo skill' }, signal);
// @ts-expect-error ranking cannot guess a category or description from an ID
rankWorkerSkills([{ id: 'demo' }], 'demo');
// @ts-expect-error the enabled state is a boolean
void skills.setMarketSkill('false');
// @ts-expect-error the ranking result limit is numeric
void skills.findWorkerSkills('demo', { limit: '1' });
// @ts-expect-error regexp escaping takes a literal string
escapeRegExp(/demo/);
