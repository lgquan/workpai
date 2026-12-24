import { fork } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import type { DeepSeekHarness, RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { AssistantMessage } from '@deepseek-ai/dsh-llm';
import { workerReply, workerRequest } from './contract.js';
import type {
  LaunchSettings, OnChunk, Runtime, RuntimeResult, SettingsInput, Usage, WorkerReply, WorkerRequest,
} from './contract.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const sdkPatch = fileURLToPath(new URL('../../config/harness/sdk.patch.yml', import.meta.url));
const workerFlag = '--harness-runtime-worker';
export const defaultModel = 'deepseek-flash';

type RuntimeOptions = { dataRoot: string };
type SessionRuntime = { harness: DeepSeekHarness; sessions: Set<string>; options: LaunchSettings };
type Pending = {
  resolve(result: RuntimeResult): void;
  reject(error: unknown): void;
  onChunk?: OnChunk;
  chunkError?: unknown;
};
type WorkerExit = { code: number | null; signal: NodeJS.Signals | null };

function isOfficialEndpoint(endpoint: string | undefined) {
  if (!endpoint) return true;
  const url = URL.parse(endpoint);
  return url?.origin === 'https://api.deepseek.com' && !url.username && !url.password;
}

function launchSettings(settings: Partial<SettingsInput> = {}, dataRoot: string): LaunchSettings {
  const apiKey = (settings.apiKey ?? process.env.DEEPSEEK_API_KEY)?.trim();
  const endpoint = settings.endpoint || process.env.DEEPSEEK_BASE_URL;
  const searchEndpoint = process.env.DEEPSEEK_SEARCH_BASE_URL;
  const shareOfficialKey = isOfficialEndpoint(endpoint) && isOfficialEndpoint(searchEndpoint);
  return {
    apiKey,
    model: settings.model || defaultModel,
    endpoint,
    searchApiKey: process.env.DEEPSEEK_SEARCH_API_KEY?.trim() || (shareOfficialKey ? apiKey : undefined),
    searchEndpoint,
    workspace: settings.workspace || join(dataRoot, 'workspace'),
  };
}

function baseEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => {
    const normalized = name.toUpperCase();
    return !/key|password|secret|token/i.test(name) && !normalized.startsWith('DSH_')
      && normalized !== 'DEEPSEEK_BASE_URL' && normalized !== 'DEEPSEEK_SEARCH_BASE_URL'
      && normalized !== 'ELECTRON_RUN_AS_NODE';
  }));
}

function runtimeEnvironment(settings: LaunchSettings, dataRoot: string) {
  return {
    ...baseEnvironment(),
    ...(settings.apiKey ? { DEEPSEEK_API_KEY: settings.apiKey } : {}),
    ...(settings.endpoint ? { DEEPSEEK_BASE_URL: settings.endpoint } : {}),
    ...(settings.searchApiKey ? { DEEPSEEK_SEARCH_API_KEY: settings.searchApiKey } : {}),
    ...(settings.searchEndpoint ? { DEEPSEEK_SEARCH_BASE_URL: settings.searchEndpoint } : {}),
    DSH_AGENTS_HOME: join(dataRoot, 'agents'),
    DSH_TELEMETRY_DISABLED: '1',
  };
}

function redactCredentials(message: string, { apiKey, searchApiKey }: LaunchSettings) {
  const credentials = [apiKey, searchApiKey].filter((key): key is string => Boolean(key)).sort((left, right) => right.length - left.length);
  return credentials.reduce((safe, credential) => safe.replaceAll(credential, '[已隐藏]'), message);
}

function committedText(message: AssistantMessage) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('');
}

export function usageFor(
  events: RunResult['events'],
  lastAssistantStreamChunk: typeof import('@deepseek-ai/dsh-llm/assistant-stream').lastAssistantStreamChunk,
): Usage | undefined {
  const attempts = events
    .filter(event => event.type === 'assistant/message' || event.type === 'assistant/attempt')
    .map(event => ('usage' in event.data ? event.data.usage : undefined) ?? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage);
  if (attempts.length === 0) return undefined;

  const usage: Usage = {};
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    const counts = attempts.map(attempt => attempt?.[field]);
    if (counts.every((count): count is number => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)) {
      const total = counts.reduce((sum, count) => sum + count, 0);
      if (Number.isSafeInteger(total)) usage[field] = total;
    }
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function createNodeRuntime({ dataRoot }: RuntimeOptions): Runtime {
  let active: SessionRuntime | undefined;
  let sending = false;
  let closed = false;

  async function releaseRuntime() {
    const runtime = active;
    if (runtime) {
      try {
        await runtime.harness.close();
      } catch (error) {
        throw new Error(redactCredentials(error instanceof Error ? error.message : String(error), runtime.options));
      }
      if (active === runtime) active = undefined;
    }
  }

  return {
    async send({ text, sessionId, settings: options }, onChunk) {
      if (closed) throw new Error('DeepSeek Harness 已关闭。');
      if (sending) throw new Error('上一条消息仍在处理中。');
      sending = true;
      let sdk: typeof import('@deepseek-ai/dsh-sdk-client') | undefined;
      try {
        const [sdkModule, stream] = await Promise.all([
          import('@deepseek-ai/dsh-sdk-client'),
          import('@deepseek-ai/dsh-llm/assistant-stream'),
        ]);
        sdk = sdkModule;
        if (closed) throw new Error('DeepSeek Harness 已关闭。');
        if (!active || !isDeepStrictEqual(active.options, options)) {
          await releaseRuntime();
          await mkdir(options.workspace, { recursive: true });
          if (closed) throw new Error('DeepSeek Harness 已关闭。');

          active = {
            options,
            sessions: new Set(),
            harness: new sdk.DeepSeekHarness({
              profile: 'sdk',
              patches: [sdkPatch],
              dshHome: join(dataRoot, 'harness'),
              cwd: options.workspace,
              processCwd: options.workspace,
              provider: 'deepseek-official',
              model: options.model,
              env: runtimeEnvironment(options, dataRoot),
              initializeTimeoutMs: 30_000,
            }),
          };
        }

        const { harness, sessions } = active;
        const session = sessionId && !sessions.has(sessionId)
          ? await harness.resumeSession(sessionId)
          : harness.session(sessionId);
        sessions.add(session.id);

        const replies: string[] = [];
        const result = await session.run(text, {
          onNotification({ method, params }) {
            if (method !== 'session.event' || params.sessionId !== session.id) return;
            const event = sdkModule.validatedSessionEvent(params.event);
            if (event.type !== 'assistant/message') return;

            const reply = committedText(event.data.message);
            if (reply) {
              const chunk = replies.length === 0 ? reply : `\n\n${reply}`;
              replies.push(chunk);
              onChunk?.(chunk);
            }
          },
        });

        const reason = result.events.findLast(event => event.type === 'turn/end')?.data.reason;
        if (reason?.kind === 'error') throw new Error(reason.error.message);
        if (result.finishReason === 'error') throw new Error(result.finalResponse || '请求处理失败。');

        const reply = replies.join('') || result.finalResponse;
        if (!reply) throw new Error('本轮没有可显示的回复。');
        return { sessionId: result.sessionId, text: reply, usage: usageFor(result.events, stream.lastAssistantStreamChunk) };
      } catch (error) {
        let message = error instanceof Error ? error.message : String(error);
        if (sdk && error instanceof sdk.TransportClosedError && !closed) {
          try {
            await releaseRuntime();
          } catch (cleanupError) {
            message += `\n关闭运行时失败。${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
          }
        }
        throw new Error(redactCredentials(message, options));
      } finally {
        sending = false;
      }
    },

    async close() {
      closed = true;
      await releaseRuntime();
    },
  };
}

function createRuntimeProxy(dataRoot: string): Runtime {
  let active: ReturnType<typeof startWorker> | undefined;
  let pending: Pending | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;

  function startWorker() {
    const node = process.env.WORKPAI_NODE_PATH || 'node';
    // The SDK spawns process.execPath. Running it in plain Node keeps the Harness
    // native loader independent of Electron's embedded Node and V8 versions.
    const child = fork(fileURLToPath(import.meta.url), [workerFlag, dataRoot], {
      execPath: node,
      execArgv: [],
      env: baseEnvironment(),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    const ended = new Promise<WorkerExit>(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    const worker = { child, ended };

    function rejectPending(error: Error) {
      if (active !== worker) return;
      active = undefined;
      pending?.reject(error);
      pending = undefined;
    }

    child.on('error', error => {
      const message = 'code' in error && error.code === 'ENOENT'
        ? '无法启动 Node.js。请安装兼容的 Node.js 24.22.3 或 26.13.1 及以上版本，或用 WORKPAI_NODE_PATH 指定可执行文件。'
        : `无法启动 Harness 的 Node.js 进程。${error.message}`;
      rejectPending(new Error(message));
    });
    child.once('close', (code, signal) => {
      rejectPending(new Error(`Harness 的 Node.js 进程已退出（${signal || code}）。`));
    });
    child.on('message', (value: unknown) => {
      if (active !== worker || !pending) return;
      const parsed = workerReply.safeParse(value);
      if (!parsed.success) {
        rejectPending(new Error('Harness 进程返回了无效的消息。'));
        child.kill();
        return;
      }
      const message = parsed.data;
      if (message.type === 'chunk') {
        try {
          if (!pending.chunkError) pending.onChunk?.(message.text);
        } catch (error) {
          pending.chunkError = error;
        }
        return;
      }

      const request = pending;
      pending = undefined;
      if (message.type === 'error') request.reject(new Error(message.message));
      else if (request.chunkError) request.reject(request.chunkError);
      else request.resolve(message.result);
    });
    return worker;
  }

  return {
    async send({ text, sessionId, settings }, onChunk) {
      if (closed) throw new Error('DeepSeek Harness 已关闭。');
      if (pending) throw new Error('上一条消息仍在处理中。');

      const worker = active ??= startWorker();
      return new Promise<RuntimeResult>((resolve, reject) => {
        const request = { resolve, reject, onChunk };
        pending = request;
        worker.child.send({ type: 'send', text, sessionId, settings } satisfies WorkerRequest, error => {
          if (error && pending === request) {
            pending = undefined;
            reject(error);
          }
        });
      });
    },

    close() {
      closed = true;
      if (closing) return closing;

      const worker = active;
      closing = (async () => {
        if (!worker) return;
        if (worker.child.connected) worker.child.send({ type: 'close' } satisfies WorkerRequest, () => {});

        const timeout = new AbortController();
        try {
          let result = await Promise.race([worker.ended, sleep(15_000, null, { signal: timeout.signal })]);
          if (!result) {
            worker.child.kill();
            result = await Promise.race([worker.ended, sleep(3_000, null, { signal: timeout.signal })]);
          }
          if (!result || result.code !== 0) {
            throw new Error(`Harness 的 Node.js 进程未能正常退出（${result?.signal || result?.code || '超时'}）。`);
          }
        } finally {
          timeout.abort();
        }
      })();
      return closing;
    },
  };
}

export function createRuntime({ dataRoot }: RuntimeOptions): Runtime<Partial<SettingsInput> | undefined> {
  const runtime = process.versions.electron ? createRuntimeProxy(dataRoot) : createNodeRuntime({ dataRoot });
  return {
    async send({ text, sessionId, settings }, onChunk) {
      return runtime.send({ text, sessionId, settings: launchSettings(settings, dataRoot) }, onChunk);
    },
    close: runtime.close,
  };
}

if (process.argv[2] === workerFlag && process.send) {
  const runtime = createNodeRuntime({ dataRoot: process.argv[3] });
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  const versionSupported = major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
    || (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)));

  function send(message: WorkerReply) {
    if (process.connected) process.send?.(message, () => {});
  }

  let stopping: Promise<void> | undefined;
  function stop() {
    stopping ??= runtime.close().catch(() => { process.exitCode = 1; });
    return stopping;
  }

  process.on('message', async (value: unknown) => {
    const parsed = workerRequest.safeParse(value);
    if (!parsed.success) {
      send({ type: 'error', message: '无效的 Harness 请求。' });
      return;
    }
    const request = parsed.data;
    if (request.type === 'close') {
      await stop();
      if (process.connected) process.disconnect();
      return;
    }

    try {
      if (!versionSupported) throw new Error(`当前 Node.js 版本为 ${process.versions.node}，需要 ^24.22.3 或 >=26.13.1。`);
      const result = await runtime.send(request, text => send({ type: 'chunk', text }));
      send({ type: 'result', result });
    } catch (error) {
      send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  });
  process.once('disconnect', stop);
}
