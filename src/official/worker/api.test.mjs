import assert from 'node:assert/strict';
import test from 'node:test';
import { handleWorkerRequest } from './api.mjs';
import { WorkerError } from './errors.mjs';

const request = (path, body, headers = {}) => new Request('http://localhost/api/worker' + path,
  body === undefined ? {} : { method: 'POST', headers: { 'x-workpai-worker': '1', 'content-type': 'application/json', ...headers }, body });

test('worker API rejects foreign, oversized and malformed requests before cancelling or deciding', async () => {
  const calls = [];
  const service = { cancel: id => calls.push(id), decideFileApproval: input => calls.push(input) };
  const path = '/approvals/266b4067-4a2d-430d-8a3c-c91c911d3010';
  for (const [req, status] of [
    [request('/tasks/id/cancel', '{}', { 'sec-fetch-site': 'cross-site' }), 403],
    [request('/tasks/id/cancel', '{}', { 'x-workpai-worker': '' }), 403],
    [request('/tasks/ID/cancel', '{}'), 404],
    [request(path, '{}', { 'content-type': 'text/html' }), 415],
    [request(path, '中'.repeat(22000)), 413],
    [request(path, '{'), 400], [request(path, '[]'), 400],
    [request(path, JSON.stringify({ conversationId: 'session', cwd: 'other', decision: 'allow' })), 400],
  ]) {
    const reply = await handleWorkerRequest(service, req, {});
    assert.equal(reply.status, status);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
  }
  assert.deepEqual(calls, []);
});

test('plan actions keep their original types and bind only to a disposable project observation', async () => {
  const plans = [];
  let disposed = 0;
  const service = { changeProjectPlan: input => plans.push(input) };
  const sessions = { async observeSession(id, { projectionMode }) {
    assert.equal(id, 'current');
    assert.equal(projectionMode, 'none');
    return { header: { cwd: 'bound' }, events: [{ type: 'plugin:workpai/project-chat', data: { version: 2 } }],
      [Symbol.dispose]() { disposed++; } };
  } };
  for (const [action, expected] of [[['enter'], 400], ['approve', 400], ['enter', 200]]) {
    const response = await handleWorkerRequest(service, request('/conversations/current/plan', JSON.stringify({ action })), sessions);
    assert.equal(response.status, expected);
  }
  assert.equal(disposed, 3);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].cwd, 'bound');
  assert.equal(plans[0].conversationId, 'current');
});

test('task query and cancellation keep WorkerError identity and hide unexpected errors', async () => {
  const errors = [];
  const service = { getTask: id => ({ id }), cancel(id) {
    if (id === 'gone') throw new WorkerError('已停止', 409);
    throw new Error('test-internal');
  } };
  const call = req => handleWorkerRequest(service, req, undefined, undefined, undefined, error => errors.push(error));
  assert.deepEqual(await (await call(request('/tasks/task-id'))).json(), { task: { id: 'task-id' } });
  const denied = await call(request('/tasks/gone/cancel', '{}'));
  assert.equal(denied.status, 409);
  assert.deepEqual(await denied.json(), { error: '已停止' });
  const failed = await call(request('/tasks/other/cancel', '{}'));
  assert.equal(failed.status, 500);
  assert.equal(errors.length, 1);
  assert.doesNotMatch(await failed.text(), /test-internal/);
});
