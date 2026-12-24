import type { Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import {
  canonicalPath, childEnvironment, localEnvironment, nativeClaudeExecutable, windowsClaudeCache,
} from '../../typed/worker/claude-runtime.js';

const env: SpawnOptions['env'] = localEnvironment();
const client: NonNullable<Options['env']> = childEnvironment('config', 'test-key');
const routed: NonNullable<Options['env']> = childEnvironment('config', 'test-key', 'http://127.0.0.1', true, true);
const cache = windowsClaudeCache();
const executable: Options['pathToClaudeCodeExecutable'] = await nativeClaudeExecutable(cache);
if (cache) {
  const path: string = await canonicalPath(cache);
  void path;
}
void [env, client, routed, executable];

// @ts-expect-error SDK child processes require an explicit API key.
childEnvironment('config');
// @ts-expect-error The gateway URL must arrive as a string for validation.
childEnvironment('config', 'key', new URL('http://localhost'));
// @ts-expect-error Background execution is a boolean flag.
childEnvironment('config', 'key', undefined, false, '1');
// @ts-expect-error Cache selection may return no path on this platform.
void canonicalPath(cache);
// @ts-expect-error The SDK may resolve its own executable when no copy is needed.
const required: string = await nativeClaudeExecutable(cache);
// @ts-expect-error Environment values must be strings when defined.
localEnvironment().PATH = 123;
