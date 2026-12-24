import assert from 'node:assert/strict';
import test from 'node:test';
import { limitWorkerAccess, permitsWorkerAccess, workerAccessModes } from './access.mjs';

test('worker access modes preserve the ordered permission lattice', () => {
  assert.deepEqual(workerAccessModes, ['read-only', 'workspace-write', 'full-access']);
  assert.equal(permitsWorkerAccess('full-access', 'read-only'), true);
  assert.equal(permitsWorkerAccess('workspace-write', 'workspace-write'), true);
  assert.equal(permitsWorkerAccess('read-only', 'workspace-write'), false);
  assert.equal(permitsWorkerAccess('other', 'read-only'), false);
  assert.equal(permitsWorkerAccess('full-access', 'other'), false);
});

test('worker access limits choose the strongest mode accepted by every bound', () => {
  assert.equal(limitWorkerAccess('full-access'), 'full-access');
  assert.equal(limitWorkerAccess('full-access', 'workspace-write'), 'workspace-write');
  assert.equal(limitWorkerAccess('full-access', undefined, 'read-only'), 'read-only');
  assert.equal(limitWorkerAccess('workspace-write', 'full-access'), 'workspace-write');
  assert.equal(limitWorkerAccess('invalid', undefined), 'read-only');
});
