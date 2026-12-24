import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executorSessionId,
  isExecutorChild,
  isStandardExecutor,
  standardExecutorSessionId,
} from './executor-identity.mjs';

const parentSession = 'parent-session';
const executorId = executorSessionId(parentSession);
const standardId = standardExecutorSessionId(parentSession);

test('executor session IDs are deterministic, bounded and distinct by role', () => {
  assert.equal(executorId, 'workpai-executor-a1bdc27ac7582a7459555e9188412366');
  assert.equal(standardId, 'workpai-standard-executor-a1bdc27ac7582a7459555e9188412366');
  assert.notEqual(executorId, standardId);
  assert.equal(executorSessionId(parentSession), executorId);
  assert.notEqual(executorSessionId(parentSession), executorSessionId('another-parent'));
});

test('standard executor validation binds the parent, role, seed state and derived ID', () => {
  const valid = {
    id: standardId,
    parentSession,
    isSeeded: false,
    agentPreset: 'standard',
  };
  assert.equal(isStandardExecutor(valid), true);
  assert.equal(isStandardExecutor(valid, parentSession), true);
  for (const invalid of [
    { ...valid, id: executorId },
    { ...valid, parentSession: 'another-parent' },
    { ...valid, isSeeded: true },
    { ...valid, agentPreset: 'wrong' },
    { ...valid, origin: 'subagent' },
    null,
    undefined,
  ]) assert.equal(isStandardExecutor(invalid), false);
  assert.equal(isStandardExecutor(valid, 'another-parent'), false);
});

test('executor-child validation accepts standard and subagent children only', () => {
  const standard = {
    id: standardId,
    parentSession,
    isSeeded: false,
    agentPreset: 'standard',
  };
  const subagent = {
    id: executorId,
    parentSession,
    origin: 'subagent',
    isSeeded: false,
  };
  assert.equal(isExecutorChild(standard), true);
  assert.equal(isExecutorChild(subagent), true);
  for (const invalid of [
    { ...subagent, id: standardId },
    { ...subagent, parentSession: 'another-parent' },
    { ...subagent, isSeeded: true },
    { ...subagent, origin: 'standard' },
    { ...standard, agentPreset: 'wrong' },
    null,
    undefined,
  ]) assert.equal(isExecutorChild(invalid), false);
  assert.equal(isExecutorChild(subagent, 'another-parent'), false);
});
