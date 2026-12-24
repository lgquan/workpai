import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeWorkerError, outputLimitMessage, WorkerError, WorkerMatchError } from './errors.mjs';

test('worker errors preserve status and subclass identity', () => {
  const worker = new WorkerError('bad request');
  assert.equal(worker.status, 400);
  assert.equal(worker.message, 'bad request');
  assert.equal(worker instanceof Error, true);
  assert.equal(worker instanceof WorkerError, true);

  const match = new WorkerMatchError();
  assert.equal(match.status, 404);
  assert.equal(match instanceof WorkerError, true);

  const claude = new ClaudeWorkerError('model failed');
  assert.equal(claude instanceof Error, true);
  assert.equal(claude instanceof ClaudeWorkerError, true);
  assert.equal(outputLimitMessage, '模型已达到单次输出长度上限。请点击继续，或将任务拆成几步。');
});
