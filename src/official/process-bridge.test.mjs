import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDesktopIdleWatch } from './desktop-idle.mjs';
import { superviseHost } from './host-health.mjs';
import { toDesktop, toHost } from './generated/host-protocol.js';
import { connectHostProcess } from './generated/process-bridge.js';

const input = path => new Request('http://127.0.0.1' + path);
const options = { timeout: 15000 };
function launch(t, { notify, onChange, notifyCompletion } = {}) {
  const child = fork(new URL('./test/host-channel.mjs', import.meta.url), [
    process.cwd(), JSON.stringify({ desktop: '测试目录' }),
  ], {
    serialization: 'json', windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const bridge = connectHostProcess(child, createDesktopIdleWatch, {
    async encrypt(value) { return 'test:' + value; },
    async decrypt(value) {
      assert.equal(value, 'test:test-value');
      return value.slice(5);
    },
  }, async (request, signal, confirm) => {
    assert.deepEqual(request, { sample: true });
    signal.throwIfAborted();
    return [await confirm({ token: 'unrelated' }), await confirm({ token: 'match' })];
  }, { notifyProject: notify, notifyCompletion }, onChange && { onChange });
  t.after(() => bridge.close());
  return { child, bridge };
}

test('a desktop completion sends the title and preview without the raw prompt or full answer', options, async t => {
  const notices = [];
  const { bridge } = launch(t, { notifyCompletion: notice => notices.push(notice) });
  const response = await bridge.fetch(input('/completed'));
  assert.equal(response.status, 204);
  assert.deepEqual(notices, [{ conversationId: 'session-chat', title: '核对报价', preview: '已核对。\n数据一致。' }]);
});

test('invalid IPC shapes cannot impersonate health probes, browser decisions or binary frames', () => {
  assert.equal(toHost.safeParse({ type: 'host-ping', id: '3' }).success, false);
  assert.equal(toHost.safeParse({ type: 'request-chunk', id: '3', bytes: [1, 2] }).success, false);
  assert.equal(toDesktop.safeParse({ type: 'browser-check-decision', id: '1', approvalId: '2', allowed: 'true' }).success, false);
  assert.equal(toDesktop.safeParse({ type: 'error', id: '3', failure: { kind: 'remote', message: 'failed' } }).success, false);
});

test('forked host preserves boot, upload and response bytes, empty bodies and reverse RPC', options, async t => {
  const { bridge } = launch(t);
  assert.deepEqual(await bridge.boot(), { injections: [{ kind: 'global', name: 'example', value: '测试目录' }] });
  const body = new Uint8Array([0, 128, 255, 1, 2, 3]);
  const request = new Request('http://127.0.0.1/echo', {
    method: 'POST', duplex: 'half', headers: { 'x-token': 'test-header' },
    body: new ReadableStream({ start(controller) {
      controller.enqueue(body.subarray(0, 1));
      controller.enqueue(body.subarray(1));
      controller.close();
    } }),
  });
  const response = await bridge.fetch(request);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('x-token'), 'test-header');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body);
  const empty = await bridge.fetch(input('/empty'));
  assert.equal(empty.status, 204);
  assert.equal(empty.body, null);
  assert.equal(await (await bridge.fetch(input('/crypto'))).text(), 'test-value');
  assert.deepEqual(await (await bridge.fetch(input('/browser'))).json(), [false, true]);
  const close = bridge.close();
  assert.equal(bridge.close(), close);
  await close;
  assert.equal(await bridge.closed, 0);
});

test('streams acknowledge before consuming uplink, coalesce pulls and report terminal frames once', options, async t => {
  const { bridge } = launch(t);
  for (const endpoint of ['echo', 'fail-after-item', 'error']) {
    const item = Promise.withResolvers();
    const terminal = Promise.withResolvers();
    const frames = [];
    const stream = bridge.openStream(endpoint, { label: '示例' }, true, frame => {
      frames.push(frame);
      if (frame.type === 'item') item.resolve(frame.value);
      else terminal.resolve(frame);
    });
    stream.pull();
    stream.pull();
    await stream.opened;
    if (endpoint !== 'error') {
      stream.uplink('first');
      stream.uplink({ next: 2 });
      stream.endUplink();
      assert.deepEqual(await item.promise, { input: { label: '示例' }, values: ['first', { next: 2 }] });
      await setImmediate();
      assert.equal(frames.length, 1);
      stream.pull();
    }
    const end = await terminal.promise;
    if (endpoint === 'echo') assert.equal(end.type, 'end');
    else assert.deepEqual(end.failure, {
      code: 'test/error', kind: 'remote', details: { source: 'test' },
      message: endpoint === 'error' ? 'invalid endpoint' : 'broken stream',
    });
    stream.pull();
    stream.close();
    assert.equal(frames.length, endpoint === 'error' ? 1 : 2);
  }
});

test('abort, body cancellation and early close release the host operations without stale events', options, async t => {
  const waiting = Promise.withResolvers();
  const { bridge } = launch(t, { notify: waiting.resolve });
  const controller = new AbortController();
  const request = bridge.fetch(new Request(input('/wait'), { signal: controller.signal }));
  assert.equal(await waiting.promise, 'waiting');
  controller.abort(new Error('stop upload'));
  await assert.rejects(request, /stop upload/);
  const result = await bridge.fetch(input('/cancel'));
  await result.body.cancel();
  const stream = bridge.openStream('hang', null, false, () => assert.fail('late frame'));
  await stream.opened;
  stream.close();
  stream.close();
  const status = await bridge.fetch(input('/status'));
  assert.deepEqual(await status.json(), { cancelled: 3 });
});

test('an unexpected disconnect fails outstanding requests and boots one new process without replay', options, async t => {
  const children = [];
  const changes = [];
  const restarted = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const host = superviseHost({
    start(onChange) {
      const { child, bridge } = launch(t, { notify: waiting.resolve, onChange });
      children.push(child);
      return bridge;
    },
    canRestart: () => true,
    onChange: state => changes.push(state),
    onRestart: restarted.resolve,
  });
  const issue = host.fetch(input('/wait'));
  await waiting.promise;
  const terminal = Promise.withResolvers();
  const stream = host.openStream('hang', null, false, terminal.resolve);
  await stream.opened;
  children[0].kill();
  await assert.rejects(issue, /断开/);
  assert.equal((await terminal.promise).failure.kind, 'carrier');
  await restarted.promise;
  assert.deepEqual(changes, ['recovering', 'connected']);
  assert.equal(children.length, 2);
  assert.deepEqual(await (await host.fetch(input('/status'))).json(), { cancelled: 0 });
  await host.close();
});
