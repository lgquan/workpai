import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { sdkPermissions } from './claude-permissions.js';
import type { ToolPolicy } from './claude-permissions.js';

type Runtime = Required<Pick<Options, 'cwd' | 'model' | 'abortController' | 'env' | 'mcpServers'>>
  & Pick<Options, 'pathToClaudeCodeExecutable' | 'resume'>;

type MemoryRequest = Runtime & { allowedTools: string[]; systemPrompt: string; persistSession: boolean };
type WorkerRequest = Runtime & Required<Pick<Options, 'tools' | 'disallowedTools' | 'skills'>>
  & Pick<Options, 'spawnClaudeCodeProcess'> & {
    reasoning?: Pick<Options, 'thinking' | 'effort'>;
    contextWindow?: number;
    guidance: string;
    projectWorker: boolean;
    background: boolean;
    reviewPlan: boolean;
    planInstructions: string;
    fullAccess: boolean;
    bundledSkills?: readonly string[];
    includePartialMessages: boolean;
    plugin?: string;
  };

function runtimeOptions({ cwd, pathToClaudeCodeExecutable, model, resume, abortController, env, mcpServers }: Runtime): Runtime {
  return { cwd, pathToClaudeCodeExecutable, model, resume, abortController, env, mcpServers };
}

export function sdkMemoryOptions(request: MemoryRequest): Options {
  const { allowedTools, systemPrompt, persistSession } = request;
  return {
    ...runtimeOptions(request),
    persistSession,
    systemPrompt: { type: 'custom', snapshot: false, prompt: systemPrompt },
    settingSources: [],
    settings: { autoMemoryEnabled: false, crossSessionInbound: 'refuse' },
    tools: [], strictMcpConfig: true, allowedTools, permissionMode: 'dontAsk', maxTurns: 6,
    hooks: { PreToolUse: [{ onFailure: 'block', hooks: [async input => ({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision:
        input.hook_event_name === 'PreToolUse' && allowedTools.includes(input.tool_name) ? 'allow' : 'deny' },
    })] }] },
  };
}

// A fixed Options.skills array would reject plugins mounted later by manage_skills/use.
// Check the model-facing listing against the catalog when updating SDK 0.3.332.
const bundledCommands = [
  'dataviz', 'update-config', 'keybindings-help', 'code-review', 'simplify', 'fewer-permission-prompts',
  'loop', 'claude-api', 'workflow-authoring', 'run', 'plugin-authoring', 'init', 'security-review',
  'deep-research', 'verify', 'debug', 'batch', 'doctor', 'run-skill-generator',
];

function bundledSkillSettings(enabled: readonly string[] = []) {
  // disableBundledSkills alone still advertises plugin-authoring in plan mode.
  const skillOverrides: Record<string, 'off'> = {};
  for (const name of bundledCommands) if (!enabled.includes(name)) skillOverrides[name] = 'off';
  return { disableBundledSkills: !enabled.length, skillOverrides };
}

// SDK 0.3.332 ignores windows below 100k. Scale its trigger on the minimum window
// so smaller models retain the SDK's output reserve and compact at about 80% or earlier.
const minimumCompactWindow = 100_000;

export function sdkWorkerOptions(request: WorkerRequest, policy: Omit<ToolPolicy, 'signal'>): Options {
  const { reasoning, guidance, projectWorker, reviewPlan, planInstructions, fullAccess, plugin, spawnClaudeCodeProcess,
    tools, disallowedTools, skills, includePartialMessages, contextWindow } = request;
  const capacity = contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : undefined;
  return {
    ...runtimeOptions(request),
    ...(capacity && capacity < minimumCompactWindow && {
      env: { ...request.env, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(capacity * 100 / minimumCompactWindow) },
    }),
    ...(spawnClaudeCodeProcess && { spawnClaudeCodeProcess }),
    ...(reasoning?.thinking !== undefined && { thinking: reasoning.thinking }),
    ...(reasoning?.effort !== undefined && { effort: reasoning.effort }),
    // Rebuild the prompt on resume so current project instructions and permission guidance take effect.
    systemPrompt: projectWorker
      ? { type: 'preset', preset: 'claude_code', snapshot: false, append: guidance }
      : { type: 'custom', snapshot: false, prompt: guidance },
    ...(reviewPlan ? { permissionMode: 'plan', planModeInstructions: planInstructions }
      : projectWorker && { permissionMode: 'default' }),
    persistSession: true,
    includePartialMessages,
    // A notification folded into a running turn only carries its run ID on the replay.
    ...(request.background && { extraArgs: { 'replay-user-messages': null } }),
    // Filesystem settings can install hooks and change tool policies.
    settingSources: [],
    settings: {
      ...bundledSkillSettings(request.bundledSkills), disableSkillShellExecution: !fullAccess, crossSessionInbound: 'refuse',
      ...(capacity && { autoCompactEnabled: true, autoCompactWindow: Math.max(minimumCompactWindow, capacity) }),
    },
    strictMcpConfig: true,
    tools, disallowedTools, skills,
    plugins: plugin ? [{ type: 'local', path: plugin, skipMcpDiscovery: true }] : [],
    ...sdkPermissions({ ...policy, signal: request.abortController.signal }),
  };
}
