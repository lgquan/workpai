import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { sdkPermissions } from './claude-permissions.js';
import type { ToolPolicy } from './claude-permissions.js';

type Runtime = Required<Pick<Options, 'cwd' | 'model' | 'abortController' | 'env' | 'mcpServers'>>
  & Pick<Options, 'pathToClaudeCodeExecutable' | 'resume'>;

type MemoryRequest = Runtime & { allowedTools: string[]; systemPrompt: string; persistSession: boolean };
type WorkerRequest = Runtime & Required<Pick<Options, 'tools' | 'disallowedTools' | 'skills'>>
  & Pick<Options, 'spawnClaudeCodeProcess'> & {
    reasoning?: Pick<Options, 'thinking' | 'effort'>;
    guidance: string;
    projectWorker: boolean;
    reviewPlan: boolean;
    planInstructions: string;
    fullAccess: boolean;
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

export function sdkWorkerOptions(request: WorkerRequest, policy: Omit<ToolPolicy, 'signal'>): Options {
  const { reasoning, guidance, projectWorker, reviewPlan, planInstructions, fullAccess, plugin, spawnClaudeCodeProcess,
    tools, disallowedTools, skills, includePartialMessages } = request;
  return {
    ...runtimeOptions(request),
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
    // Filesystem settings can install hooks and change tool policies.
    settingSources: [],
    settings: { disableSkillShellExecution: !fullAccess, crossSessionInbound: 'refuse' },
    strictMcpConfig: true,
    tools, disallowedTools, skills,
    plugins: plugin ? [{ type: 'local', path: plugin, skipMcpDiscovery: true }] : [],
    ...sdkPermissions({ ...policy, signal: request.abortController.signal }),
  };
}
