import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, parse, relative } from 'node:path';
import type { Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeWorkerError } from './errors.js';
import { workerSearchPath } from './worker-search-path.js';

const require = createRequire(import.meta.url);
const childEnvKeys = new Set([
  'appdata', 'comspec', 'home', 'homedrive', 'homepath', 'lang', 'lc_all', 'lc_ctype',
  'localappdata', 'path', 'pathext', 'programdata', 'programfiles', 'programfiles(x86)',
  'programw6432', 'systemdrive', 'systemroot', 'temp', 'tmp', 'userprofile', 'windir',
]);

export function localEnvironment(): SpawnOptions['env'] {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => childEnvKeys.has(key.toLowerCase())));
  if (process.platform === 'win32') {
    // Node forwards just the first case-insensitive match when spawning on Windows.
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
    env.PATH = workerSearchPath();
  }
  return env;
}

export function childEnvironment(
  configDir: string, apiKey: string, baseUrl?: string, gatewayMode?: boolean, background = false,
): NonNullable<Options['env']> {
  const env = localEnvironment();
  env.CLAUDE_CONFIG_DIR = configDir;
  env.ANTHROPIC_API_KEY = apiKey;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  if (!background) env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1';
  if (baseUrl) {
    const endpoint = new URL(baseUrl);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (!['http:', 'https:'].includes(endpoint.protocol) || !loopback ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new ClaudeWorkerError('执行服务的自定义地址须指向本机网关。');
    }
    env.ANTHROPIC_BASE_URL = endpoint.href;
  }
  if (gatewayMode) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  return env;
}

export function windowsClaudeCache(): string | undefined {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local || !isAbsolute(local)) return undefined;
  return join(local, 'workpai', 'dev-claude');
}

export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT' || parent === path) throw error;
    return join(await canonicalPath(parent), relative(parent, path));
  }
}

export async function nativeClaudeExecutable(cacheRoot: string | undefined): Promise<string | undefined> {
  if (!cacheRoot) return undefined;
  const platform = `win32-${process.arch}`;
  const packageFile = require.resolve(`@anthropic-ai/claude-agent-sdk-${platform}/package.json`);
  const source = join(dirname(packageFile), 'claude.exe');
  if (parse(source).root.toLowerCase() === parse(cacheRoot).root.toLowerCase()) return undefined;

  // A native executable launched from another drive can read files yet fail to write them.
  // Prepare the same pinned payload before dispatch so file operations are never replayed.
  const manifest: unknown = JSON.parse(await readFile(packageFile, 'utf8'));
  const version = manifest && typeof manifest === 'object' && 'version' in manifest ? manifest.version : undefined;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Invalid Claude Code runtime package version.');
  }
  const sourceSize = (await stat(source)).size;
  const directory = join(cacheRoot, `${platform}-${version}`);
  const executable = join(directory, 'claude.exe');
  const ready = async () => {
    const entry = await lstat(executable).catch(() => undefined);
    return entry?.isFile() && entry.size === sourceSize;
  };
  if (await ready()) return executable;

  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, 'staging-'));
  try {
    const candidate = join(staging, 'claude.exe');
    await copyFile(source, candidate);
    await rename(candidate, executable).catch(async error => {
      if (!(await ready())) throw error;
    });
    return executable;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
