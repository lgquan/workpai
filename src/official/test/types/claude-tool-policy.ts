import type { Options } from '@anthropic-ai/claude-agent-sdk';
import type { ToolPolicy } from '../../typed/worker/claude-permissions.js';
import { bindActivityTarget } from '../../typed/worker/claude-tool-access.js';
import { bindToolPolicy, type ToolPolicyBindings, type ToolPolicyOptions } from '../../typed/worker/claude-tool-policy.js';

declare const plugins: ToolPolicyBindings;
const createToolPolicy = bindToolPolicy(plugins);
const activityTarget = bindActivityTarget(plugins);
const options: ToolPolicyOptions = {
  workspace: 'work', signal: new AbortController().signal, access: 'read-only',
  projectWorker: true, reviewPlan: false, canAskQuestions: true, askFileApproval: true, canCheckBrowser: false,
  skills: [], hasSkill: () => false, skillResources: new Map<string, string>(),
  nativeTools: { inputFor: () => undefined }, projectTools: { access: new Map([['lookup', 'read']]) },
  handoffOpen: () => false, currentScreenshots: () => undefined, officeNames: ['present'],
};
const { tools, disallowedTools, decisionFor } = createToolPolicy(options);
const lists: Required<Pick<Options, 'tools' | 'disallowedTools'>> = { tools, disallowedTools };
const decide: ToolPolicy['decide'] = decisionFor;
const updated = await decide('Read', { file_path: 'notes.md' });
if (updated) activityTarget(options.workspace, 'Read', updated);
void lists;
createToolPolicy({
  ...options, access: 'workspace-write', officeNames: ['office_render', 'office_convert'],
  projectSkills: { enabled: id => id === 'search' }, skillManager: input => input.action,
  connectors: { tools: new Set(['lookup']) }, currentScreenshots: () => ({ revoke() {} }),
  windowOperation: async input => input.title, windowCheck: false,
});

// @ts-expect-error Authorization must observe the live handoff state.
createToolPolicy({ ...options, handoffOpen: true });
// @ts-expect-error An SDK permission mode is not a Worker access level.
createToolPolicy({ ...options, access: 'default' });
// @ts-expect-error Project tool permissions distinguish reads from writes.
createToolPolicy({ ...options, projectTools: { access: new Map([['unsafe', 'allow']]) } });
// @ts-expect-error Only actual Office tool names can be enabled.
createToolPolicy({ ...options, officeNames: ['office_delete'] });
// @ts-expect-error A bare true cannot authorize a native skill input.
createToolPolicy({ ...options, nativeTools: { inputFor: () => true } });
// @ts-expect-error A window check cannot authorize a handoff operation.
bindToolPolicy({ ...plugins, windowCheckInput: () => ({ title: 'Test', action: 'handoff' }) });
// @ts-expect-error Normalized screenshot selection includes the selected layout.
bindToolPolicy({ ...plugins, screenshotSelection: () => ({ images: [{ id: 'shot' }] }) });
