import type { ToolPolicy } from '../../typed/worker/claude-permissions.js';
import { bindActivityTarget, fileApprovalTarget, skillNamespace, toolInput } from '../../typed/worker/claude-tool-access.js';

declare const workspace: string;
const resources = new Map<string, string>([['/skills/search/SKILL.md', 'search']]);
const hasSkill = (id: string) => id === 'search';
const decide: ToolPolicy['decide'] = (name, input) => toolInput(workspace, hasSkill, resources, 'read-only', name, input);
const targetFor: NonNullable<ToolPolicy['files']>['targetFor'] = (name, input) => fileApprovalTarget(workspace, name, input);
const activityTarget = bindActivityTarget({
  playwrightTool: 'site', windowScreenshotTool: 'screenshot', windowCheckTool: 'check', operateWindowTool: 'operate',
});
const approved = await decide('Skill', { skill: skillNamespace + ':search' });
const target = await targetFor('Write', { file_path: 'output.txt' });
const inode: bigint | undefined = target?.workspaceEntry.ino;
const modified: bigint | undefined = target?.entry?.mtimeNs;
const field: 'file_path' | 'notebook_path' | undefined = target?.field;
const label: string | undefined = activityTarget(workspace, 'check', { title: 'Test' });
const beforeTool: ToolPolicy['beforeTool'] = async (name, input) => {
  activityTarget(workspace, name, input);
  return undefined;
};
void [approved, inode, modified, field, label, beforeTool];

// @ts-expect-error Only Worker access modes determine local file permissions.
void toolInput(workspace, hasSkill, resources, 'write', 'Write', {});
// @ts-expect-error A resource must be associated with a specific skill ID.
void toolInput(workspace, hasSkill, new Map<string, boolean>(), 'read-only', 'Read', {});
// @ts-expect-error Tool inputs are objects, even for one file.
void fileApprovalTarget(workspace, 'Write', 'output.txt');
// @ts-expect-error New output files have no existing inode.
if (target) void target.entry.ino;
// @ts-expect-error All visual tool names are supplied by the plugin.
bindActivityTarget({ playwrightTool: 'site', windowCheckTool: 'check' });
// @ts-expect-error A validated window title is a string.
activityTarget(workspace, 'check', { title: 42 });
