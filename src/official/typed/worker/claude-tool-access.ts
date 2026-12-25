import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { WorkerAccess } from './access.js';
import { aihotInput, aihotTool } from './aihot.js';
import { anySearchInput, anySearchTool } from './anysearch.js';
import { writeTools, type ToolPolicy } from './claude-permissions.js';
import { browserToolName } from './claude-task-tools.js';
import { clockToolName } from './clock.js';
import { helpInput, helpTool } from './claude-help.js';
import { contains, usablePath, workspacePath } from './workspace-path.js';

export const readTools = ['Read', 'Glob', 'Grep'];
export const sharedTools = [
  'Agent', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskStop', 'TaskUpdate', 'TodoWrite', 'ToolSearch',
  'WebFetch', 'WebSearch',
];
export const toolsOutsideTask = ['ListAgents', 'SendMessage'];
export const backgroundTools = ['Monitor', 'Workflow'];
export const unrestrictedExecutionTools = ['Bash', 'PowerShell', 'EnterWorktree', 'ExitWorktree'];
export const projectDirectoryTools = ['EnterWorktree', 'ExitWorktree'];
export const skillNamespace = 'worker-skills';

type ToolInput = Parameters<ToolPolicy['decide']>[1];
type ApprovalTarget = NonNullable<ToolPolicy['files']>['targetFor'];
type ActivityInput = ToolInput & { query?: string; path?: string; url?: string; title?: string };
interface VisualTools {
  playwrightTool: string;
  windowScreenshotTool: string;
  windowCheckTool: string;
  operateWindowTool: string;
}

function safeGlob(pattern: unknown) {
  return typeof pattern === 'string' && !pattern.includes('\0') &&
    !/^[\\/]|^[a-z]:|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(pattern);
}

export async function toolInput(
  workspace: string, hasSkill: (id: string) => boolean, skillResources: ReadonlyMap<string, string>,
  access: WorkerAccess, name: string, input: ToolInput,
): Promise<ToolInput | undefined> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  if (toolsOutsideTask.includes(name)) return undefined;
  if (name === clockToolName) return Object.keys(input).length === 0 ? input : undefined;
  if (name === helpTool) return helpInput(input);
  if (name === anySearchTool) return hasSkill('anysearch') ? anySearchInput(input) : undefined;
  if (name === aihotTool) return hasSkill('aihot') ? aihotInput(input) : undefined;
  if (name === 'Skill') {
    const prefix = skillNamespace + ':';
    return typeof input.skill === 'string' && input.skill.startsWith(prefix) && hasSkill(input.skill.slice(prefix.length)) ? input : undefined;
  }
  if (name === 'Agent' || name === 'Task') {
    return input.isolation === 'remote' || (input.isolation && access !== 'full-access') ? undefined : input;
  }
  if (access === 'full-access' || sharedTools.includes(name)) return input;
  const writing = writeTools.includes(name);
  if (writing ? access === 'read-only' : !readTools.includes(name)) return undefined;
  if (name === 'Read' && usablePath(input.file_path) && isAbsolute(input.file_path)) {
    const path = resolve(input.file_path);
    const skill = skillResources.get(path);
    if (skill !== undefined && hasSkill(skill)) return { ...input, file_path: path };
  }
  if (name === 'Glob' || name === 'Grep') {
    if (name === 'Glob' && !safeGlob(input.pattern)) return undefined;
    if (name === 'Grep' && input.glob !== undefined && !safeGlob(input.glob)) return undefined;
    const path = await workspacePath(workspace, input.path === undefined ? '.' : input.path, {
      directory: name === 'Glob' ? true : undefined,
    });
    return path ? { ...input, path } : undefined;
  }
  const field = name === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  const path = await workspacePath(workspace, input[field], {
    directory: false,
    create: name === 'Write',
    writing,
  });
  return path ? { ...input, [field]: path } : undefined;
}

export function bindActivityTarget({ playwrightTool, windowScreenshotTool, windowCheckTool, operateWindowTool }: VisualTools) {
  return function activityTarget(workspace: string, name: string, input: ActivityInput): string | undefined {
    if (name === anySearchTool) return input.query;
    if (name === aihotTool) return input.path;
    if (name === browserToolName) return input.path;
    if (name === playwrightTool) return input.url;
    if (name === windowScreenshotTool || name === windowCheckTool || name === operateWindowTool) return input.title;
    if (name === 'Skill') return undefined;
    const path = name === 'Glob' || name === 'Grep' ? input.path : input.file_path ?? input.notebook_path;
    if (typeof path !== 'string' || !isAbsolute(path) || !contains(workspace, path)) return undefined;
    const target = relative(workspace, path).split(sep).join('/');
    return target && target.length <= 240 && !/[\p{Cc}\p{Cf}]/u.test(target) ? target : undefined;
  };
}

export async function fileApprovalTarget(workspace: string, name: string, input: ToolInput): ReturnType<ApprovalTarget> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  if (await realpath(workspace) !== workspace) return undefined;
  const field = name === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  const path = await workspacePath(workspace, input[field], {
    directory: false, create: name === 'Write', writing: true,
  });
  if (!path) return undefined;
  const relativePath = relative(workspace, path).split(sep).join('/');
  if (/[\p{Cc}\p{Cf}]/u.test(relativePath)) return undefined;
  const entry = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT' || name !== 'Write') throw error;
    return undefined;
  });
  if (entry && (!entry.isFile() || entry.nlink > 1n)) return undefined;
  const workspaceEntry = await lstat(workspace, { bigint: true });
  if (!workspaceEntry.isDirectory()) return undefined;
  return { field, path, relativePath, entry, workspaceEntry };
}
