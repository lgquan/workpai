import type { McpSdkServerConfigWithInstance, Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import {
  createClaudeProcessGuard, createLocalServices, createServiceTool, type LocalServiceEvent, type LocalServiceOptions,
} from '../../typed/worker/claude-services.js';

declare const launch: SpawnOptions;
const guard = createClaudeProcessGuard(launch.env);
const spawn: NonNullable<Options['spawnClaudeCodeProcess']> = guard.spawn;
const attached: Promise<boolean> = guard.ready();
void [spawn, attached];

const events: LocalServiceEvent[] = [];
const services = createLocalServices((runId, event) => {
  if (runId === event.runId) events.push(event);
});
const scope = services.scope('conversation', 'run');
const options: LocalServiceOptions = {
  cwd: 'workspace', env: launch.env, signal: launch.signal, beforeMutation: async () => {},
};
declare const input: unknown;
if (scope) {
  const server: McpSdkServerConfigWithInstance = createServiceTool(scope, options);
  const result = await scope.manage(input, options);
  if (!Array.isArray(result) && result.status !== 'stopped') {
    const port: number = result.port;
    void port;
  }
  void [server, scope.cancel()];
  // @ts-expect-error The host must reserve the workspace before starting a service.
  createServiceTool(scope, { cwd: 'workspace', signal: launch.signal, env: launch.env });
}
void services.stop('conversation', 'run');
void services.close();

// @ts-expect-error The SDK forwards an abort signal to the CLI, not a controller.
guard.spawn({ ...launch, signal: new AbortController() });
// @ts-expect-error Environment variables for the launcher must be strings when present.
createClaudeProcessGuard({ PATH: 123 });
// @ts-expect-error Service events do not use the terminal status of a completed SDK task.
events.push({ ...events[0], status: 'completed' });
// @ts-expect-error Service cancellation can be restricted only by a string run ID.
void services.stop('conversation', 42);
