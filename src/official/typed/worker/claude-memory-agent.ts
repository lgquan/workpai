import { addAbortListener } from 'node:events';
import { query, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { sdkExecutionError } from './claude-failures.js';
import { sdkInputs } from './claude-inputs.js';
import { sdkMemoryUsage, sdkSucceeded } from './claude-messages.js';
import { sdkMemoryOptions } from './claude-options.js';
import { createMemoryAgentTools } from './claude-project-tools.js';
import { childEnvironment, nativeClaudeExecutable, windowsClaudeCache } from './claude-runtime.js';
import { sampleClaudeContext } from './context-usage.js';
import { providerReportedPrice } from './gateway-chat.js';

type MemoryTools = Parameters<typeof createMemoryAgentTools>;
type MemoryUsage = ReturnType<typeof sdkMemoryUsage> & { model: string; modelProvider?: string };

export interface ClaudeMemoryOptions {
  cwd: string;
  configDir: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  resume?: string;
  persist: boolean;
  contextWindow?: number;
  prompt: string;
  systemPrompt: string;
  lookupMemory?: MemoryTools[0];
  lookupTask?: MemoryTools[1];
  signal: AbortSignal;
  gatewayMode?: boolean;
  onUsage?: (sample: MemoryUsage) => void;
  modelProvider?: string;
}

export async function runClaudeMemoryAgent({
  cwd, configDir, model, apiKey, baseUrl, resume, persist, contextWindow, prompt, systemPrompt,
  lookupMemory, lookupTask, signal, gatewayMode, onUsage, modelProvider,
}: ClaudeMemoryOptions) {
  const { allowedTools, mcpServers } = createMemoryAgentTools(lookupMemory, lookupTask, signal);
  const pathToClaudeCodeExecutable = await nativeClaudeExecutable(windowsClaudeCache());
  const abortController = new AbortController();
  using listener = addAbortListener(signal, () => abortController.abort(signal.reason));
  signal.throwIfAborted();
  const run = query({
    prompt: sdkInputs(prompt, undefined, undefined, signal),
    options: sdkMemoryOptions({
      cwd, pathToClaudeCodeExecutable, model, resume, abortController, persistSession: persist, systemPrompt,
      env: { ...childEnvironment(configDir, apiKey, baseUrl, gatewayMode), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      allowedTools, mcpServers,
    }),
  });
  try {
    let result: SDKResultMessage | undefined;
    let usedTokens: number | undefined;
    for await (const message of run) {
      if (message.type !== 'result') continue;
      result = message;
      // The gateway already reports usage for routed requests.
      if (!gatewayMode) onUsage?.({ ...sdkMemoryUsage(message, providerReportedPrice), modelProvider, model });
      if (sdkSucceeded(message) && persist) {
        usedTokens = (await sampleClaudeContext(run, contextWindow, signal))?.usedTokens;
      }
    }
    signal.throwIfAborted();
    if (!result || !sdkSucceeded(result)) throw sdkExecutionError(undefined, result);
    return { sessionId: result.session_id, text: result.result, usedTokens };
  } finally { run.close(); }
}
