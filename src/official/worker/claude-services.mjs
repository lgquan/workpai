import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { jsonToolResult } from './claude-project-tools.mjs';
import { ClaudeWorkerError } from './errors.mjs';

export const serviceServer = 'workpai_services';
export const serviceTool = `mcp__${serviceServer}__manage_local_service`;
const serviceShape = {
  action: z.enum(['start', 'list', 'stop']),
  command: z.string().trim().min(1).max(8000).optional().describe('启动服务的 PowerShell 前台命令，服务须监听 127.0.0.1。'),
  port: z.number().int().min(1).max(65535).optional().describe('启动时指定要验证的 TCP 端口。'),
  serviceId: z.uuid().optional().describe('停止时指定本会话的服务 ID。'),
};
const serviceInput = z.strictObject(serviceShape).refine(input => {
  if (input.action === 'start') return input.command && !input.command.includes('\0') && input.port && !input.serviceId;
  return !input.command && !input.port && (input.action === 'stop' ? input.serviceId : !input.serviceId);
});

export function createServiceTool(scope, options) {
  return createSdkMcpServer({ name: serviceServer, alwaysLoad: true, tools: [
    tool('manage_local_service', '仅用户要求启动并保留本机服务时使用 start。按本会话 list 或 stop。服务在 WorkPai 退出时关闭。',
      serviceShape, jsonToolResult(input => scope.manage(input, options), options.signal)),
  ] });
}

function launchJob(script, cwd, env) {
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...env, WORKPAI_SERVICE_PARENT: String(process.pid) },
  });
}

export function createClaudeProcessGuard(env) {
  let cli;
  let ready;

  async function attach() {
    const script = await readFile(new URL('./claude-service.ps1', import.meta.url), 'utf8');
    if (!cli?.pid || cli.exitCode !== null || cli.signalCode !== null) return false;
    const guard = launchJob(script, undefined, { ...env, WORKPAI_CLAUDE_PROCESS: String(cli.pid) });
    const result = Promise.withResolvers();
    guard.once('error', () => result.resolve(false));
    guard.once('close', () => result.resolve(false));
    let response = '';
    guard.stdout.setEncoding('utf8').on('data', text => {
      response += text;
      if (response.includes('\n')) result.resolve(response.trim() === 'ready');
    });
    const timeout = setTimeout(() => guard.kill(), 10_000);
    try { return await result.promise; }
    finally { clearTimeout(timeout); }
  }

  return {
    spawn({ command, args, cwd, env, signal }) {
      cli = spawn(command, args, { cwd, env, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      return cli;
    },
    ready() { return ready ??= attach().catch(() => false); },
  };
}

// The Job Object belongs to one launcher, not to the transient Claude process.
// Its handle closes on launcher exit, so cleanup never targets a reused PID.
export function createLocalServices(emit = () => {}) {
  const services = new Map();
  let closed = false;

  async function start(conversationId, runId, input, { cwd, env, signal, beforeMutation }) {
    const launcher = await readFile(new URL('./claude-service.ps1', import.meta.url), 'utf8');
    await beforeMutation();
    signal.throwIfAborted();
    if (closed || process.platform !== 'win32' || process.arch !== 'x64') throw new ClaudeWorkerError('本机服务启动器不可用。');
    const serviceId = randomUUID();
    const port = input.port;
    const event = { type: 'background', taskId: serviceId, runId, taskType: 'local_service', description: `127.0.0.1:${port}` };
    const report = status => emit(runId, { ...event, status });
    const entry = { serviceId, port, status: 'running' };
    const ready = Promise.withResolvers();
    const child = launchJob(launcher, cwd, {
      ...env, WORKPAI_SERVICE_PORT: String(port), WORKPAI_SERVICE_COMMAND: input.command,
    });
    const record = { conversationId, runId, entry };
    services.set(serviceId, record);
    const exited = Promise.withResolvers();
    child.on('error', () => ready.resolve(false));
    child.once('close', () => {
      ready.resolve(false);
      exited.resolve();
    });
    let result = '';
    child.stdout.setEncoding('utf8').on('data', text => {
      result += text;
      if (result.includes('\n')) ready.resolve(result.trim() === 'ready');
    });
    const finished = exited.promise.then(async () => {
      services.delete(serviceId);
      await report(record.stopped ? 'stopped' : 'failed');
    });
    // A ready service can outlive the original execution and its listeners.
    void finished.catch(() => {});
    record.stop = (stopped = true) => {
      record.stopped = stopped;
      if (child.exitCode === null && !child.killed) child.kill();
      return finished;
    };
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

  function stop(conversationId, runId) {
    const owned = [...services.values()].filter(record => (conversationId === undefined || record.conversationId === conversationId)
      && (runId === undefined || record.runId === runId));
    return Promise.all(owned.map(record => record.stop()));
  }

  function scope(conversationId, runId) {
    if (!conversationId || !runId) return;
    return {
      cancel: () => stop(conversationId, runId),
      async manage(input, options) {
        options.signal.throwIfAborted();
        const parsed = serviceInput.safeParse(input);
        if (!parsed.success) throw new ClaudeWorkerError('请核对本机服务操作、命令、端口或服务 ID。');
        if (input.action === 'start') return start(conversationId, runId, parsed.data, options);
        if (input.action === 'list') {
          return [...services.values()].filter(record => record.conversationId === conversationId).map(record => ({ ...record.entry }));
        }
        const record = services.get(input.serviceId);
        if (record?.conversationId !== conversationId) throw new ClaudeWorkerError('未找到本会话的服务。');
        await record.stop();
        return { serviceId: input.serviceId, status: 'stopped' };
      },
    };
  }

  return { scope, stop, close() { closed = true; return stop(); } };
}
