import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  errorMessage, toHost, type BrowserApproval, type DesktopMessage, type Failure,
  type HostMessage, type HostOptions, type HostRuntime, type SystemPaths,
} from './host-protocol.js';

interface RequestBody {
  controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  waiting?: PromiseWithResolvers<void>;
}
interface BrowserCheck {
  result: PromiseWithResolvers<unknown>;
  requestApproval?: BrowserApproval;
  signal: AbortSignal;
}
interface Operation {
  abort: AbortController;
  kind: 'fetch' | 'stream';
  input?: { values: ReadableStream<unknown>; controller: ReadableStreamDefaultController<unknown> };
  requestBody?: RequestBody;
  iterator?: AsyncIterator<unknown>;
  uplinkEnded?: boolean;
  pulling?: boolean;
}

function systemPaths(raw?: string): SystemPaths {
  return z.record(z.string(), z.string()).parse(JSON.parse(raw || '{}'));
}
function encodeChunk(value: unknown) {
  if (!(value instanceof Uint8Array)) throw new Error('Invalid fetch response chunk.');
  return Buffer.from(value).toString('base64');
}
function send(message: DesktopMessage, done?: (error: Error | null) => void) {
  if (!process.send) throw new Error('Harness IPC channel unavailable.');
  if (done) process.send(message, done);
  else process.send(message);
}

export function runHostProcess(createHost: (options: HostOptions) => Promise<HostRuntime>) {
  const active = new Map<string, Operation>();
  const cryptoOperations = new Map<string, PromiseWithResolvers<string>>();
  const browserChecks = new Map<string, BrowserCheck>();
  const host = createHost({
    dataRoot: process.argv[2],
    systemPaths: systemPaths(process.argv[3]),
    notifyProject: text => send({ type: 'project-followup', text }),
    notifyCompletion: ({ conversationId, title, preview }) =>
      send({ type: 'worker-completed', notice: { conversationId, title, preview } }),
    watchIdle: (id, enabled) => reply({ id, type: 'desktop-idle-watch', enabled }),
    checkBrowser,
    controlBrowser: (control, signal, requestApproval) => checkBrowser({ control }, signal, requestApproval),
    captureTestWindow: process.platform === 'win32' ? (input, signal, requestApproval) => checkBrowser({ windowScreenshot: input }, signal, requestApproval) : undefined,
    credentialCrypto: {
      encrypt: value => credentialCrypto('encrypt', value),
      decrypt: value => credentialCrypto('decrypt', value),
    },
  });
  void host.catch(() => {});
  let stopping: Promise<void> | undefined;

  function credentialCrypto(operation: 'encrypt' | 'decrypt', value: string) {
    if (!process.connected) return Promise.reject(new Error('Electron credential service disconnected.'));
    const cryptoId = randomUUID();
    const result = Promise.withResolvers<string>();
    cryptoOperations.set(cryptoId, result);
    send({ type: 'crypto-request', cryptoId, operation, value }, error => {
      if (error && cryptoOperations.delete(cryptoId)) result.reject(error);
    });
    return result.promise;
  }

  function reply(message: DesktopMessage) {
    if (process.connected) send(message, () => {});
  }

  async function checkBrowser(request: unknown, signal: AbortSignal, requestApproval?: BrowserApproval) {
    if (!process.connected || stopping) throw new Error('桌面浏览器服务不可用。');
    signal.throwIfAborted();
    const id = randomUUID();
    const result = Promise.withResolvers<unknown>();
    const lifetime = new AbortController();
    const cancelCheck = () => {
      if (browserChecks.delete(id)) reply({ id, type: 'browser-check-cancel' });
      result.reject(signal.reason);
    };
    signal.addEventListener('abort', cancelCheck, { once: true });
    browserChecks.set(id, { result, requestApproval, signal: AbortSignal.any([signal, lifetime.signal]) });
    try {
      send({ type: 'browser-check-request', id, request }, error => {
        if (error) result.reject(error);
      });
      return await result.promise;
    } finally {
      lifetime.abort();
      signal.removeEventListener('abort', cancelCheck);
      browserChecks.delete(id);
    }
  }

  function streamInput() {
    let controller!: ReadableStreamDefaultController<unknown>;
    const values = new ReadableStream<unknown>({ start: value => { controller = value; } });
    return { values, controller };
  }

  function cleanup(operation: Operation) {
    operation.abort.abort();
    operation.input?.controller.error(operation.abort.signal.reason);
    operation.requestBody?.controller.error(operation.abort.signal.reason);
    operation.requestBody?.waiting?.resolve();
    void Promise.resolve(operation.iterator?.return?.()).catch(() => {});
  }

  function cancel(id: string) {
    const operation = active.get(id);
    if (!operation) return;
    active.delete(id);
    cleanup(operation);
  }

  function stop() {
    stopping ??= (async () => {
      for (const id of active.keys()) cancel(id);
      try {
        await (await host).close();
      } catch (error) {
        if (process.connected) console.error(errorMessage(error));
        process.exitCode = 1;
      }
      if (process.connected) process.disconnect();
    })();
    return stopping;
  }

  async function handle(message: HostMessage) {
    if (message.type === 'browser-check-response') {
      const result = browserChecks.get(message.id)?.result;
      if (message.error) result?.reject(new Error(message.error));
      else result?.resolve(message.result);
      return;
    }
    if (message.type === 'browser-check-approval') {
      const { id, approvalId, details } = message;
      const check = browserChecks.get(id);
      if (!check || check.signal.aborted) return;
      let allowed = false;
      try {
        allowed = await check.requestApproval?.(details, check.signal) === true;
      } finally {
        if (!check.signal.aborted) reply({ id, type: 'browser-check-decision', approvalId, allowed });
      }
      return;
    }
    if (message.type === 'crypto-response') {
      const result = cryptoOperations.get(message.cryptoId);
      if (!result) return;
      cryptoOperations.delete(message.cryptoId);
      if (typeof message.value === 'string') result.resolve(message.value);
      else result.reject(Object.assign(new Error(message.error ?? 'Electron credential operation failed.'), { code: message.code }));
      return;
    }
    if (message.type === 'shutdown') return stop();
    const { id, type } = message;
    if (stopping) return;
    if (type === 'host-ping') return reply({ id, type: 'host-pong' });
    if (type === 'desktop-idle-result') return (await host).idleResult(id, message.idle === true);

    const operation = active.get(id);
    if (type === 'cancel') return cancel(id);
    if (type === 'request-chunk' || type === 'request-end' || type === 'request-error') {
      const input = operation?.requestBody;
      if (!input?.waiting) return;
      if (type === 'request-chunk') input.controller.enqueue(Buffer.from(message.bytes, 'base64'));
      else if (type === 'request-end') input.controller.close();
      else if (type === 'request-error') input.controller.error(new Error(message.message));
      input.waiting.resolve();
      input.waiting = undefined;
      return;
    }
    if (type === 'uplink' || type === 'uplink-end') {
      if (!operation?.input || operation.uplinkEnded) return;
      if (type === 'uplink') operation.input.controller.enqueue(message.value);
      else {
        operation.uplinkEnded = true;
        operation.input.controller.close();
      }
      return;
    }

    if (type === 'pull') {
      if (!operation?.iterator || operation.pulling) return;
      operation.pulling = true;
      try {
        const result = await operation.iterator.next();
        if (!active.has(id)) return;
        if (result.done) {
          active.delete(id);
          reply({ id, type: 'end' });
        } else {
          const value: unknown = operation.kind === 'fetch' ? encodeChunk(result.value) : result.value;
          reply({ id, type: 'item', value });
        }
      } catch (error) {
        if (active.delete(id)) await reportFailure(id, error, operation.kind);
      } finally {
        operation.pulling = false;
      }
      return;
    }

    if (type === 'boot') {
      try {
        reply({ id, type: 'boot', injections: await (await host).boot() });
      } catch (error) {
        reply({ id, type: 'error', failure: { kind: 'carrier', message: errorMessage(error) } });
      }
      return;
    }

    if ((type !== 'fetch' && type !== 'stream') || operation) return;
    const abort = new AbortController();
    const current: Operation = { abort, kind: type };
    if (type === 'stream' && message.hasUplink) current.input = streamInput();
    active.set(id, current);

    try {
      const runtime = await host;
      abort.signal.throwIfAborted();
      if (type === 'fetch') {
        const { url, method, headers, hasBody } = message.request;
        let input: RequestBody;
        const body = hasBody ? new ReadableStream<Uint8Array<ArrayBuffer>>({
          start: controller => { current.requestBody = input = { controller }; },
          pull() {
            input.waiting = Promise.withResolvers<void>();
            reply({ id, type: 'request-pull' });
            return input.waiting.promise;
          },
          cancel() { input.waiting?.resolve(); input.waiting = undefined; },
        }, { highWaterMark: 0 }) : undefined;
        const init = { method, headers, body, duplex: body ? 'half' : undefined, signal: abort.signal };
        const request = new Request(url, init);
        const response = await runtime.fetch(request);
        current.iterator = response.body?.[Symbol.asyncIterator]();
        if (!current.iterator) active.delete(id);
        reply({ id, type: 'response',
          response: { status: response.status, statusText: response.statusText, headers: [...response.headers], body: Boolean(current.iterator) },
        });
      } else {
        // A Gateway stream first consumes client uplink frames itself. Acknowledge
        // opening before awaiting the source so the sender can provide them.
        reply({ id, type: 'opened' });
        const source = await runtime.openStream(message.endpoint, message.payload, current.input?.values, abort.signal);
        current.iterator = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source;
        if (active.has(id)) reply({ id, type: 'ready' });
      }
      if (abort.signal.aborted) cleanup(current);
    } catch (error) {
      if (active.delete(id)) await reportFailure(id, error, type);
    }
  }

  async function reportFailure(id: string, error: unknown, kind: Operation['kind']) {
    let failure: Failure = { kind: 'carrier', message: error instanceof Error ? error.message : String(error) };
    if (kind === 'stream') {
      try {
        const remote = (await host).streamFailure(error);
        failure = { kind: 'remote', code: remote.code, message: remote.message, details: remote.details };
      } catch {
        // A startup failure has no Gateway instance to encode it.
      }
    }
    reply({ id, type: 'error', failure });
  }

  process.on('message', (raw: unknown) => {
    const parsed = toHost.safeParse(raw);
    if (parsed.success) void handle(parsed.data).catch(error => console.error(errorMessage(error)));
  });
  process.once('disconnect', () => {
    for (const operation of cryptoOperations.values()) {
      operation.reject(new Error('Electron credential service disconnected.'));
    }
    cryptoOperations.clear();
    void stop();
  });
}
