import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authorizeComputerUseAction,
  decideComputerUseAction,
  isComputerUseHighRisk,
  isComputerUseMutation,
  isComputerUseSensitive,
} from '../generated/worker/computer-use-policy.js';

test('computer use policy allows ordinary local UIA actions automatically in full access', () => {
  for (const action of ['inspect', 'invoke', 'setValue', 'select', 'scroll']) {
    assert.equal(decideComputerUseAction({ access: 'full-access', controlled: true, action, target: 'query', value: action === 'setValue' ? 'sample' : undefined }), 'auto');
  }
  assert.deepEqual(authorizeComputerUseAction({ access: 'full-access', controlled: true, action: 'invoke', target: 'Calculate' }),
    { allowed: true, decision: 'auto' });
});

test('computer use policy confirms high-risk actions in full access', () => {
  for (const target of ['Delete file', 'Send message', 'Submit order', 'Save file', 'Install extension', 'Security settings']) {
    assert.equal(isComputerUseHighRisk({ target }), true, target);
    assert.equal(decideComputerUseAction({ access: 'full-access', controlled: true, action: 'invoke', target }), 'confirm', target);
  }
  assert.deepEqual(authorizeComputerUseAction({ access: 'full-access', controlled: true, action: 'invoke', target: 'Delete' }, false),
    { allowed: false, decision: 'confirm' });
});

test('computer use policy denies mutations in read-only and keeps confirmation for workspace write', () => {
  for (const action of ['invoke', 'setValue', 'select']) {
    assert.equal(isComputerUseMutation(action), true);
    assert.equal(decideComputerUseAction({ access: 'read-only', action, target: 'field', value: 'sample' }), 'deny');
    assert.equal(decideComputerUseAction({ access: 'workspace-write', action, target: 'field', value: 'sample' }), 'confirm');
  }
  assert.equal(decideComputerUseAction({ access: 'read-only', action: 'inspect' }), 'confirm');
  assert.equal(decideComputerUseAction({ access: 'read-only', action: 'scroll', target: 'list', direction: 'down' }), 'confirm');
});

test('computer use policy hands credentials and verification prompts to the user', () => {
  for (const target of ['Password', 'OTPInput', 'CAPTCHA', '登录']) {
    assert.equal(isComputerUseSensitive({ target }), true, target);
    assert.equal(decideComputerUseAction({ access: 'full-access', action: 'setValue', target, value: 'secret' }), 'handoff', target);
  }
  assert.equal(decideComputerUseAction({ access: 'full-access', action: 'setValue', target: 'query', value: '密码：secret' }), 'handoff');
  assert.equal(decideComputerUseAction({ access: 'full-access', action: 'handoff', target: 'Fixture' }), 'handoff');
});
