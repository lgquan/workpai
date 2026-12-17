import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { watchHost } from './host-health.mjs';
import { createDesktopIdleWatch } from './desktop-idle.mjs';

export function startHostProcess(dataRoot, credentialCrypto, execPath = process.env.WORKPAI_NODE_PATH || 'node', checkBrowser, notifyProject, systemPaths, health) {
  const child = fork(fileURLToPath(new URL('./host-process.mjs', import.meta.url)), [dataRoot, JSON.stringify(systemPaths ?? {})], {
    execPath,
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    // Standalone Node and Electron can use different V8 serialization versions.
    serialization: 'json',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
  });
  const operations = new Map();
  const browserChecks = new Map();
  let failure;
  let closing;
  const closed = new Promise(resolve => child.once('close', resolve));
  const monitor = health && watchHost({ ...health, probe: id => send({ type: 'host-ping', id }) });
  const idleWatch = createDesktopIdleWatch(health?.powerMonitor, (id, idle) => {
    if (!failure && child.connected) send({ type: 'desktop-idle-result', id, idle });
  });

  function fail(error) {
    failure ??= error;
    idleWatch.close();
    monitor?.disconnect();
    for (const { controller } of browserChecks.values()) controller.abort();
    for (const [id, operation] of operations) {
      operations.delete(id);
      operation.dispose?.();
      operation.reject(error);
    }
  }

  child.on('error', error => fail(new Error(`无法启动 Harness 的 Node.js 进程。${error.message}`)));
  child.on('disconnect', () => fail(new Error('Harness 本地进程已断开。')));
  child.on('message', message => {
    if (message.type === 'host-pong') return monitor?.acknowledge(message.id);
    if (message.type === 'desktop-idle-watch') {
      if (message.enabled) idleWatch.start(message.id);
      else idleWatch.cancel(message.id);
      return;
    }
    if (message.type === 'project-followup') {
      notifyProject?.(message.text);
      return;
    }
    if (message.type === 'crypto-request') {
      void handleCredentialRequest(message);
      return;
    }
    if (message.type === 'browser-check-request') {
      void handleBrowserCheck(message);
      return;
    }
    if (message.type === 'browser-check-cancel') {
      browserChecks.get(message.id)?.controller.abort();
      return;
    }
    if (message.type === 'browser-check-decision') {
      const pending = browserChecks.get(message.id)?.approval;
      if (pending && pending.id === message.approvalId) pending.result.resolve(message.allowed === true);
      return;
    }
    const operation = operations.get(message.id);
    operation?.receive(message);
  });

  async function handleCredentialRequest({ cryptoId, operation, value }) {
    const response = { type: 'crypto-response', cryptoId };
    try {
      if (typeof value !== 'string' || !['encrypt', 'decrypt'].includes(operation)) throw new Error();
      response.value = await credentialCrypto[operation](value);
    } catch {
      response.error = '系统凭据存储未能处理此请求。';
      if (operation === 'decrypt') response.code = 'STORAGE_DECRYPT_FAILED';
    }
    if (child.connected && !failure) send(response);
  }

  async function handleBrowserCheck({ id, request }) {
    if (browserChecks.has(id) || failure) return;
    const controller = new AbortController();
    const check = { controller, approval: undefined };
    browserChecks.set(id, check);
    controller.signal.addEventListener('abort', () => check.approval?.result.resolve(false), { once: true });
    const response = { type: 'browser-check-response', id };
    try {
      response.result = await checkBrowser(request, controller.signal, async details => {
        controller.signal.throwIfAborted();
        const approval = { id: randomUUID(), result: Promise.withResolvers() };
        check.approval = approval;
        try {
          send({ type: 'browser-check-approval', id, approvalId: approval.id, details });
          return await approval.result.promise;
        } finally {
          check.approval = undefined;
        }
      });
    } catch (error) {
      response.error = error instanceof Error ? error.message : '浏览器检查失败。';
    } finally {
      browserChecks.delete(id);
    }
    if (child.connected && !failure && !controller.signal.aborted) {
      child.send(response, error => { if (error) fail(error); });
    }
  }

  function send(message) {
    if (failure) throw failure;
    if (!child.connected) throw new Error('Harness 本地进程已断开。');
    child.send(message, error => { if (error) fail(error); });
  }

  function run(type, fields, receive, signal) {
    const id = randomUUID();
    const result = Promise.withResolvers();
    const abort = () => {
      cancel();
      receive({ type: 'error', failure: { kind: 'carrier', message: signal.reason?.message ?? '请求已取消。' } }, result, finish, cancel, () => {});
    };
    const finish = () => {
      signal?.removeEventListener('abort', abort);
      operations.delete(id);
    };
    const cancel = () => {
      if (!operations.has(id)) return;
      finish();
      if (child.connected && !failure) send({ id, type: 'cancel' });
    };
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    operations.set(id, {
      dispose: finish,
      reject: error => receive({ type: 'error', failure: { kind: 'carrier', message: error.message } }, result, finish, cancel, () => {}),
      receive: message => receive(message, result, finish, cancel, message => send({ id, ...message })),
    });
    try {
      send({ id, type, ...fields });
    } catch (error) {
      finish();
      result.reject(error);
    }
    return { promise: result.promise, cancel, reject: result.reject, send: message => send({ id, ...message }) };
  }

  function boot() {
    return run('boot', {}, (message, result, finish) => {
      finish();
      if (message.type === 'boot') result.resolve({ injections: message.injections });
      else result.reject(new Error(message.failure.message));
    }).promise;
  }

  async function fetch(request) {
    request.signal.throwIfAborted();
    const reader = request.body?.getReader();
    let requestDone = false;
    let controller;
    let waiting;
    function cancelRequest() {
      if (!reader || requestDone) return;
      requestDone = true;
      void reader.cancel().catch(() => {});
    }
    return run('fetch', { request: { url: request.url, method: request.method, headers: [...request.headers], hasBody: Boolean(reader) } },
      (message, result, finish, cancel, send) => {
        if (message.type === 'request-pull') {
          void reader.read().then(chunk => {
            if (requestDone) return;
            requestDone = chunk.done;
            if (chunk.done) send({ type: 'request-end' });
            else send({ type: 'request-chunk', bytes: Buffer.from(chunk.value).toString('base64') });
          }, error => {
            if (requestDone) return;
            requestDone = true;
            send({ type: 'request-error', message: error.message });
          }).catch(() => {});
        } else if (message.type === 'response') {
          cancelRequest();
          const { body, ...head } = message.response;
          const contents = body ? new ReadableStream({
            start: value => { controller = value; },
            pull() {
              waiting = Promise.withResolvers();
              send({ type: 'pull' });
              return waiting.promise;
            },
            cancel,
          }, { highWaterMark: 0 }) : null;
          if (!body) finish();
          result.resolve(new Response(contents, head));
        } else if (message.type === 'item') {
          controller.enqueue(Buffer.from(message.value, 'base64'));
          waiting?.resolve();
        } else {
          cancelRequest();
          finish();
          if (message.type === 'end') controller.close();
          else {
            const error = new Error(message.failure.message);
            if (controller) controller.error(error);
            else result.reject(error);
          }
          waiting?.resolve();
        }
      }, request.signal).promise;
  }

  function openStream(endpoint, payload, hasUplink, emit) {
    let ready = false;
    let pulling = false;
    let ended = false;
    const operation = run('stream', { endpoint, payload, hasUplink }, (message, result, finish, _cancel, send) => {
      if (message.type === 'opened') result.resolve();
      else if (message.type === 'ready') {
        ready = true;
        if (pulling) send({ type: 'pull' });
      } else {
        pulling = false;
        if (message.type !== 'item') {
          ended = true;
          finish();
          // Reject a call that failed before the child could acknowledge it.
          result.reject(new Error(message.failure?.message ?? 'Harness 事件流结束。'));
        }
        emit({ type: message.type, value: message.value, failure: message.failure });
      }
    });
    return {
      opened: operation.promise,
      pull() {
        if (pulling || ended) return;
        pulling = true;
        if (ready) operation.send({ type: 'pull' });
      },
      uplink(value) { if (!ended && hasUplink) operation.send({ type: 'uplink', value }); },
      endUplink() { if (!ended && hasUplink) operation.send({ type: 'uplink-end' }); },
      close() {
        ended = true;
        operation.cancel();
        operation.reject(new Error('Harness 事件流已关闭。'));
      },
    };
  }

  return {
    boot, fetch, openStream, closed,
    close() {
      idleWatch.close();
      monitor?.close();
      closing ??= (async () => {
        for (const { controller } of browserChecks.values()) controller.abort();
        if (child.connected) child.send({ type: 'shutdown' }, () => {});
        const timeout = new AbortController();
        try {
          if (await Promise.race([closed.then(() => false), delay(8000, true, { signal: timeout.signal })])) {
            child.kill();
            await closed;
          }
        } finally {
          timeout.abort();
        }
      })();
      return closing;
    },
  };
}
