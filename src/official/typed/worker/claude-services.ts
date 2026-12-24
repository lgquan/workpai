/// <reference lib="es2024.promise" />
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSdkMcpServer, tool, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { jsonToolResult } from './claude-tool-result.js';
import { ClaudeWorkerError } from './errors.js';

export const serviceServer = 'workpai_services';
export const serviceTool = `mcp__${serviceServer}__manage_local_service`;
const serviceShape = {
  action: z.enum(['start', 'list', 'stop']),
  command: z.string().trim().min(1).max(8000).optional().describe('启动服务的 PowerShell 前台命令，服务须监听 127.0.0.1。'),
  port: z.number().int().min(1).max(65535).optional().describe('启动时指定要验证的 TCP 端口。'),
  serviceId: z.uuid().optional().describe('停止时指定本会话的服务 ID。'),
};
type StartInput = { action: 'start'; command: string; port: number };
type ServiceAction = StartInput | { action: 'list' } | { action: 'stop'; serviceId: string };
const serviceInput = z.strictObject(serviceShape).refine((input): input is ServiceAction => {
  if (input.action === 'start') return !!input.command && !input.command.includes('\0') && !!input.port && !input.serviceId;
  return !input.command && !input.port && (input.action === 'stop' ? !!input.serviceId : !input.serviceId);
});

export interface LocalServiceEvent {
  type: 'background';
  taskId: string;
  runId: string;
  taskType: 'local_service';
  description: string;
  status: 'running' | 'ready' | 'failed' | 'stopped';
}
export interface LocalServiceOptions {
  cwd: string;
  env: SpawnOptions['env'];
  signal: AbortSignal;
  beforeMutation(): unknown;
}
interface ServiceEntry {
  serviceId: string;
  port: number;
  status: 'running' | 'ready';
}
interface ServiceRecord {
  conversationId: string;
  runId: string;
  entry: ServiceEntry;
  stopped?: boolean;
  stop(stopped?: boolean): Promise<void>;
}
export interface LocalServiceScope {
  cancel(): Promise<void[]>;
  manage(input: unknown, options: LocalServiceOptions): Promise<ServiceEntry | ServiceEntry[] | { serviceId: string; status: 'stopped' }>;
}

export function createServiceTool(scope: Pick<LocalServiceScope, 'manage'>, options: LocalServiceOptions) {
  return createSdkMcpServer({ name: serviceServer, alwaysLoad: true, tools: [
    tool('manage_local_service', '仅用户要求启动并保留本机服务时使用 start。按本会话 list 或 stop。服务在 WorkPai 退出时关闭。',
      serviceShape, jsonToolResult(input => scope.manage(input, options), options.signal)),
  ] });
}

// The launcher stays in the original worker directory alongside the JS entry point.
const launcherPath = new URL('../../worker/claude-service.ps1', import.meta.url);
function launchJob(script: string, cwd: string | undefined, env: SpawnOptions['env']) {
  const root = process.env.SystemRoot;
  if (!root) throw new ClaudeWorkerError('本机服务启动器不可用。');
  const shell = join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...env, WORKPAI_SERVICE_PARENT: String(process.pid) },
  });
}

export function createClaudeProcessGuard(env: SpawnOptions['env']) {
  let cli: ChildProcess | undefined;
  let ready: Promise<boolean> | undefined;

  async function attach() {
    const script = await readFile(launcherPath, 'utf8');
    if (!cli?.pid || cli.exitCode !== null || cli.signalCode !== null) return false;
    const guard = launchJob(script, undefined, { ...env, WORKPAI_CLAUDE_PROCESS: String(cli.pid) });
    const result = Promise.withResolvers<boolean>();
    guard.once('error', () => result.resolve(false));
    guard.once('close', () => result.resolve(false));
    let response = '';
    guard.stdout.setEncoding('utf8').on('data', (text: string) => {
      response += text;
      if (response.includes('\n')) result.resolve(response.trim() === 'ready');
    });
    const timeout = setTimeout(() => guard.kill(), 10_000);
    try { return await result.promise; }
    finally { clearTimeout(timeout); }
  }

  return {
    spawn({ command, args, cwd, env, signal }: SpawnOptions) {
      const child = spawn(command, args, { cwd, env, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      cli = child;
      return child;
    },
    ready() { return ready ??= attach().catch(() => false); },
  };
}

// The Job Object belongs to one launcher, not to the transient Claude process.
// Its handle closes on launcher exit, so cleanup never targets a reused PID.
export function createLocalServices(emit: (runId: string, event: LocalServiceEvent) => unknown = () => {}) {
  const services = new Map<string, ServiceRecord>();
  let closed = false;

  async function start(conversationId: string, runId: string, input: StartInput, { cwd, env, signal, beforeMutation }: LocalServiceOptions) {
    const launcher = await readFile(launcherPath, 'utf8');
    await beforeMutation();
    signal.throwIfAborted();
    if (closed || process.platform !== 'win32' || process.arch !== 'x64') throw new ClaudeWorkerError('本机服务启动器不可用。');
    const serviceId = randomUUID();
    const port = input.port;
    const event = { type: 'background', taskId: serviceId, runId, taskType: 'local_service', description: `127.0.0.1:${port}` } as const;
    const report = (status: LocalServiceEvent['status']) => emit(runId, { ...event, status });
    const entry: ServiceEntry = { serviceId, port, status: 'running' };
    const ready = Promise.withResolvers<boolean>();
    const child = launchJob(launcher, cwd, {
      ...env, WORKPAI_SERVICE_PORT: String(port), WORKPAI_SERVICE_COMMAND: input.command,
    });
    const record: ServiceRecord = {
      conversationId, runId, entry,
      stop(stopped = true) {
        record.stopped = stopped;
        if (child.exitCode === null && !child.killed) child.kill();
        return finished;
      },
    };
    services.set(serviceId, record);
    const exited = Promise.withResolvers<void>();
    child.on('error', () => ready.resolve(false));
    child.once('close', () => {
      ready.resolve(false);
      exited.resolve();
    });
    let result = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      result += text;
      if (result.includes('\n')) ready.resolve(result.trim() === 'ready');
    });
    const finished = exited.promise.then(async () => {
      services.delete(serviceId);
      await report(record.stopped ? 'stopped' : 'failed');
    });
    // A ready service can outlive the original execution and its listeners.
    void finished.catch(() => {});
    using listener = addAbortListener(signal, () => { void record.stop(); });
    const timer = setTimeout(() => ready.resolve(false), 45_000);
    try {
      await report('running');
      if (!await ready.promise || record.stopped || child.exitCode !== null) {
        throw new ClaudeWorkerError(result.trim() === 'occupied' ? '端口已被占用，未启动新服务。'
          : '未能核实服务进程在指定回环端口监听，请检查启动命令和端口。');
      }
      signal.throwIfAborted();
      entry.status = 'ready';
      await report('ready');
      return { ...entry };
    } catch (error) {
      await record.stop(signal.aborted || record.stopped === true);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function stop(conversationId?: string, runId?: string) {
    const owned = [...services.values()].filter(record => (conversationId === undefined || record.conversationId === conversationId)
      && (runId === undefined || record.runId === runId));
    return Promise.all(owned.map(record => record.stop()));
  }

  function scope(conversationId: string, runId: string): LocalServiceScope | undefined {
    if (!conversationId || !runId) return;
    return {
      cancel: () => stop(conversationId, runId),
      async manage(input, options) {
        options.signal.throwIfAborted();
        const parsed = serviceInput.safeParse(input);
        if (!parsed.success) throw new ClaudeWorkerError('请核对本机服务操作、命令、端口或服务 ID。');
        const { data } = parsed;
        if (data.action === 'start') return start(conversationId, runId, data, options);
        if (data.action === 'list') {
          return [...services.values()].filter(record => record.conversationId === conversationId).map(record => ({ ...record.entry }));
        }
        const record = services.get(data.serviceId);
        if (record?.conversationId !== conversationId) throw new ClaudeWorkerError('未找到本会话的服务。');
        await record.stop();
        return { serviceId: data.serviceId, status: 'stopped' };
      },
    };
  }

  return { scope, stop, close() { closed = true; return stop(); } };
}
