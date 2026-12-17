import { randomUUID } from 'node:crypto';
import { createHost } from './host.mjs';

const active = new Map();
const cryptoOperations = new Map();
const browserChecks = new Map();
const host = createHost({
  dataRoot: process.argv[2],
  systemPaths: JSON.parse(process.argv[3] || '{}'),
  notifyProject: text => process.send({ type: 'project-followup', text }),
  watchIdle: (id, enabled) => reply(id, 'desktop-idle-watch', { enabled }),
  checkBrowser,
  controlBrowser: (control, signal, requestApproval) => checkBrowser({ control }, signal, requestApproval),
  captureTestWindow: process.platform === 'win32' ? (input, signal, requestApproval) => checkBrowser({ windowScreenshot: input }, signal, requestApproval) : undefined,
  credentialCrypto: {
    encrypt: value => credentialCrypto('encrypt', value),
    decrypt: value => credentialCrypto('decrypt', value),
  },
});
void host.catch(() => {});
let stopping;

function credentialCrypto(operation, value) {
  if (!process.connected) return Promise.reject(new Error('Electron credential service disconnected.'));
  const cryptoId = randomUUID();
  const result = Promise.withResolvers();
  cryptoOperations.set(cryptoId, result);
  process.send({ type: 'crypto-request', cryptoId, operation, value }, error => {
    if (error && cryptoOperations.delete(cryptoId)) result.reject(error);
  });
  return result.promise;
}

function reply(id, type, fields = {}) {
  if (process.connected) process.send({ id, type, ...fields }, () => {});
}

async function checkBrowser(request, signal, requestApproval) {
  if (!process.connected || stopping) throw new Error('桌面浏览器服务不可用。');
  signal.throwIfAborted();
  const id = randomUUID();
  const result = Promise.withResolvers();
  const lifetime = new AbortController();
  const cancelCheck = () => {
    if (browserChecks.delete(id)) reply(id, 'browser-check-cancel');
    result.reject(signal.reason);
  };
  signal.addEventListener('abort', cancelCheck, { once: true });
  browserChecks.set(id, { result, requestApproval, signal: AbortSignal.any([signal, lifetime.signal]) });
  try {
    process.send({ type: 'browser-check-request', id, request }, error => {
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
  let controller;
  const values = new ReadableStream({ start: value => { controller = value; } });
  return { values, controller };
}

function cleanup(operation) {
  operation.abort.abort();
  operation.input?.controller.error(operation.abort.signal.reason);
  operation.requestBody?.controller.error(operation.abort.signal.reason);
  operation.requestBody?.waiting?.resolve();
  void Promise.resolve(operation.iterator?.return?.()).catch(() => {});
}

function cancel(id) {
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
      if (process.connected) console.error(error.message);
      process.exitCode = 1;
    }
    if (process.connected) process.disconnect();
  })();
  return stopping;
}

async function handle(message) {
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
      if (!check.signal.aborted) reply(id, 'browser-check-decision', { approvalId, allowed });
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
  const { id, type } = message;
  if (type === 'shutdown') return stop();
  if (stopping) return;
  if (type === 'desktop-idle-result') return (await host).idleResult(id, message.idle === true);
  if (type === 'host-ping') return reply(id, 'host-pong');

  const operation = active.get(id);
  if (type === 'cancel') return cancel(id);
  if (type === 'request-chunk' || type === 'request-end' || type === 'request-error') {
    const input = operation?.requestBody;
    if (!input?.waiting) return;
    if (type === 'request-chunk') input.controller.enqueue(Buffer.from(message.bytes, 'base64'));
    else if (type === 'request-end') input.controller.close();
    else input.controller.error(new Error(message.message));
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
        reply(id, 'end');
      } else {
        const value = operation.kind === 'fetch' ? Buffer.from(result.value).toString('base64') : result.value;
        reply(id, 'item', { value });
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
      reply(id, 'boot', { injections: await (await host).boot() });
    } catch (error) {
      reply(id, 'error', { failure: { kind: 'carrier', message: error.message } });
    }
    return;
  }

  if (!['fetch', 'stream'].includes(type) || operation) return;
  const abort = new AbortController();
  const current = { abort, kind: type };
  if (type === 'stream' && message.hasUplink) current.input = streamInput();
  active.set(id, current);

  try {
    const runtime = await host;
    abort.signal.throwIfAborted();
    if (type === 'fetch') {
      const { url, method, headers, hasBody } = message.request;
      const input = {};
      const body = hasBody ? new ReadableStream({
        start: controller => { input.controller = controller; },
        pull() {
          input.waiting = Promise.withResolvers();
          reply(id, 'request-pull');
          return input.waiting.promise;
        },
        cancel() { input.waiting?.resolve(); input.waiting = undefined; },
      }, { highWaterMark: 0 }) : undefined;
      if (body) current.requestBody = input;
      const request = new Request(url, { method, headers, body, duplex: body ? 'half' : undefined, signal: abort.signal });
      const response = await runtime.fetch(request);
      current.iterator = response.body?.[Symbol.asyncIterator]();
      if (!current.iterator) active.delete(id);
      reply(id, 'response', {
        response: { status: response.status, statusText: response.statusText, headers: [...response.headers], body: Boolean(current.iterator) },
      });
    } else {
      // A Gateway stream first consumes client uplink frames itself. Acknowledge
      // opening before awaiting the source so the sender can provide them.
      reply(id, 'opened');
      const source = await runtime.openStream(message.endpoint, message.payload, current.input?.values, abort.signal);
      current.iterator = source[Symbol.asyncIterator]?.() ?? source;
      if (active.has(id)) reply(id, 'ready');
    }
    if (abort.signal.aborted) cleanup(current);
  } catch (error) {
    if (active.delete(id)) await reportFailure(id, error, type);
  }
}

async function reportFailure(id, error, kind) {
  let failure = { kind: 'carrier', message: error instanceof Error ? error.message : String(error) };
  if (kind === 'stream') {
    try {
      const remote = (await host).streamFailure(error);
      failure = { kind: 'remote', code: remote.code, message: remote.message, details: remote.details };
    } catch {
      // A startup failure has no Gateway instance to encode it.
    }
  }
  reply(id, 'error', { failure });
}

process.on('message', message => { void handle(message).catch(error => console.error(error.message)); });
process.once('disconnect', () => {
  for (const operation of cryptoOperations.values()) {
    operation.reject(new Error('Electron credential service disconnected.'));
  }
  cryptoOperations.clear();
  void stop();
});
