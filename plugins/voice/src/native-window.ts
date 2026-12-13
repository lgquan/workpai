import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveNativeElectron } from './binaries.js';

interface WindowProcess {
  child: ChildProcess;
  socket: Socket;
  sessionId?: string;
}
type WindowCommand = { action: 'open'; url: string } | { action: 'close' };
interface WindowReply {
  id?: number;
  ok?: boolean;
  reason?: string;
  event?: string;
  nonce?: string;
}

const COMMAND_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 3_000;
const MAX_READY_LINE_LENGTH = 256;

export class NativeWindow {
  private window?: WindowProcess;
  private sequence = 0;
  private queued = Promise.resolve();
  private disposed = false;
  private startup?: AbortController;
  private pending?: { window: WindowProcess; id: number; finish(error?: Error): void };

  constructor(
    private readonly pluginRoot: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  open(sessionId: string, url: string) {
    return this.enqueue(async () => {
      if (this.disposed) throw new Error('通话窗口服务已停止');
      const window = this.window ?? await this.start();
      try {
        await this.send(window, { action: 'open', url });
        window.sessionId = sessionId;
      } catch (error) {
        this.stop(window);
        throw error;
      }
    });
  }

  close(sessionId?: string) {
    return this.enqueue(async () => {
      const window = this.window;
      if (!window || (sessionId && window.sessionId !== sessionId)) return;
      try {
        await this.send(window, { action: 'close' });
      } finally {
        this.stop(window);
      }
    });
  }

  dispose() {
    this.disposed = true;
    this.startup?.abort(new Error('通话窗口服务已停止'));
    if (this.window) this.stop(this.window);
  }

  private enqueue(operation: () => Promise<void>) {
    const result = this.queued.then(operation);
    this.queued = result.catch(() => {});
    return result;
  }

  private async start(): Promise<WindowProcess> {
    const executable = await resolveNativeElectron({ env: this.env, pluginRoot: this.pluginRoot });
    if (this.disposed) throw new Error('通话窗口服务已停止');
    const name = 'workpai-screen-voice-' + randomUUID();
    const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name + '.sock');
    const nonce = randomUUID();
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      WORKPAI_SCREEN_VOICE_REALTIME_PIPE: path,
      WORKPAI_SCREEN_VOICE_REALTIME_NONCE: nonce,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const server = createServer();
    const startup = new AbortController();
    this.startup = startup;
    const fail = (error: Error) => startup.abort(error);
    const exit = (code: number | null) => fail(windowExitError(code));
    const timer = setTimeout(() => fail(new Error('Electron 通话窗口未能连接')), COMMAND_TIMEOUT_MS);
    let child: ChildProcess | undefined;
    try {
      server.listen({ path, signal: startup.signal });
      await once(server, 'listening', { signal: startup.signal });
      startup.signal.throwIfAborted();
      child = spawn(executable, [join(this.pluginRoot, 'desktop')], {
        cwd: this.pluginRoot,
        env,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.once('error', fail);
      child.once('exit', exit);
      const socket = await acceptWindowSocket(server, nonce, startup.signal);
      child.off('error', fail);
      child.off('exit', exit);
      const window: WindowProcess = { child, socket };
      this.attach(window);
      return window;
    } catch (error) {
      child?.kill();
      throw startup.signal.reason ?? error;
    } finally {
      clearTimeout(timer);
      server.close();
      this.startup = undefined;
    }
  }

  private attach(window: WindowProcess) {
    this.window = window;
    const { child, socket } = window;
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const fail = (error: Error) => {
      if (this.pending?.window === window) this.pending.finish(error);
      this.stop(window);
    };
    child.once('error', fail);
    child.once('exit', (code) => {
      if (this.window === window) this.window = undefined;
      if (this.pending?.window === window) this.pending.finish(windowExitError(code));
      socket.destroy();
    });
    lines.on('error', fail);
    lines.on('line', (line) => this.receive(window, line));
    socket.on('close', () => fail(new Error('Electron 通话窗口连接已断开')));
  }

  private send(window: WindowProcess, command: WindowCommand) {
    const id = ++this.sequence;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending?.finish(new Error('Electron 通话窗口无响应'));
        this.stop(window);
      }, COMMAND_TIMEOUT_MS);
      this.pending = {
        window,
        id,
        finish: (error) => {
          clearTimeout(timer);
          this.pending = undefined;
          if (error) reject(error);
          else resolve();
        },
      };
      window.socket.write(JSON.stringify({ id, ...command }) + '\n');
    });
  }

  private receive(window: WindowProcess, line: string) {
    if (this.window !== window) return;
    const reply = parseWindowReply(line);
    if (reply?.event === 'window-closed' && !this.pending) {
      this.stop(window);
      return;
    }
    const pending = this.pending;
    if (!pending || pending.window !== window || pending.id !== reply?.id) return;
    if (reply.ok === true) pending.finish();
    else pending.finish(new Error(reply.reason || 'Electron 通话窗口操作失败'));
  }

  private stop(window: WindowProcess) {
    if (this.window !== window) return;
    this.window = undefined;
    this.pending?.finish(new Error('Electron 通话窗口连接已关闭'));
    window.socket.end();
    const timer = setTimeout(() => {
      window.socket.destroy();
      window.child.kill();
    }, EXIT_TIMEOUT_MS);
    timer.unref();
    window.child.once('exit', () => clearTimeout(timer));
    window.child.once('error', () => clearTimeout(timer));
  }
}

function acceptWindowSocket(server: Server, nonce: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<Socket>((resolve, reject) => {
    const candidates = new Set<Socket>();
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      server.off('error', onError);
      server.off('connection', onConnection);
      for (const candidate of candidates) candidate.destroy();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => onError(signal.reason);
    const onConnection = (socket: Socket) => {
      candidates.add(socket);
      socket.once('close', () => candidates.delete(socket));
      socket.on('error', () => socket.destroy());
      let buffer = '';
      const readReady = (chunk: Buffer) => {
        buffer += chunk.toString();
        if (buffer.length > MAX_READY_LINE_LENGTH) {
          socket.destroy();
          return;
        }
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        const ready = parseWindowReply(buffer.slice(0, newline));
        if (ready?.event !== 'ready' || ready.nonce !== nonce) {
          socket.destroy();
          return;
        }
        candidates.delete(socket);
        socket.off('data', readReady);
        cleanup();
        resolve(socket);
      };
      socket.on('data', readReady);
    };
    server.on('error', onError);
    server.on('connection', onConnection);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseWindowReply(line: string): WindowReply | null {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function windowExitError(code: number | null) {
  return new Error('Electron 通话窗口已退出（' + (code ?? 'signal') + '）');
}
