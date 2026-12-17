import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunHealth, reviewInterval } from './run-health.mjs';
import { createEditPreflight, toolAttempt } from './delivery-evidence.mjs';

test('only serial failures with the same operation, target and error trigger one incident per agent', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const events = [];
  const watch = createRunHealth(code => events.push(code));
  const edit = { file_path: 'index.html', content: 'private body' };
  let count = 0;
  function fail(agentId, input = edit, code = 'EPERM') {
    const id = String(++count);
    watch.beginTool(id, agentId);
    const attempt = toolAttempt('Write', input, undefined, 'failed',
      code + ' ' + input.file_path + '.tmp.5104.' + id.padStart(12, '0') + ' at ' + new Date().toISOString());
    watch.finishTool(id, { agentId, attempt });
    t.mock.timers.tick(1000);
  }
  fail('first');
  fail('first', { ...edit, file_path: 'next.html' });
  fail('first', { ...edit, content: 'new' });
  fail('first', edit, 'ENOENT');
  fail('first');
  fail('second');
  fail('first');
  assert.equal(watch.alert, undefined);
  fail('first');
  const incident = watch.alert;
  assert.equal(incident.code, 'repeat');
  assert.equal(incident.kind, 'write');
  assert.doesNotMatch(JSON.stringify(incident), /private|index\.html|EPERM|tmp\./u);
  watch.activity();
  fail('first');
  assert.equal(watch.review({}, 'model'), incident);
  assert.deepEqual(events, ['repeat']);
  watch.finishTool('success', { agentId: 'first', attempt: toolAttempt('Write', edit, {}, 'completed') });
  assert.equal(watch.alert, undefined);
  assert.deepEqual(events, ['repeat', undefined]);
  for (const id of ['1', '2', '3']) watch.beginTool(id, 'third');
  for (const id of ['1', '2', '3']) watch.finishTool(id, { agentId: 'third', attempt: { failure: 'same', kind: 'test' } });
  assert.equal(watch.alert, undefined);
  fail('first');
  fail('first');
  t.mock.timers.tick(6 * 60_000);
  fail('first');
  assert.equal(watch.alert, undefined);
  fail('first');
  watch.review({}, 'question');
  fail('first');
  assert.equal(watch.alert, undefined);
});

test('polls, pagination and read-only checks stay quiet while a reported nonzero test exit counts', () => {
  for (const [name, input] of [['Read', { offset: 42 }], ['Glob', { pattern: '*' }], ['TaskGet', {}],
    ['Bash', { command: 'curl http://localhost:8080' }], ['PowerShell', { command: 'Get-Process' }],
    ['Bash', { command: 'npm test --watch' }], ['Bash', { command: 'git status' }]]) {
    assert.equal(toolAttempt(name, input, undefined, 'failed', 'temporary'), undefined);
  }
  const failed = { content: [{ type: 'text', text: JSON.stringify({ exitCode: 2, stdout: 'FAIL' }) }] };
  const attempt = toolAttempt('mcp__workpai_workspace__pwsh', { command: 'npm test' }, failed, 'completed');
  assert.equal(attempt.kind, 'test');
  assert.ok(attempt.failure);
});

test('SDK edit failures before tool hooks are correlated once, including when a hook arrived first', async () => {
  const preflight = createEditPreflight();
  const received = [];
  const emit = event => received.push(event);
  const assistant = id => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', id,
    input: { file_path: 'config.json', old_string: 'private' } }] } });
  const rejection = id => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true,
    content: '<tool_use_error>String to replace not found in file</tool_use_error>' }] } });
  preflight.handled('before');
  for (const id of ['before', 'after', 'missing']) {
    await preflight.observe(assistant(id), emit);
    if (id === 'after') preflight.handled(id);
    await preflight.observe(rejection(id), emit);
    await preflight.observe(rejection(id), emit);
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].id, 'missing');
  assert.ok(received[0].attempt.failure);
  assert.doesNotMatch(JSON.stringify(received), /private|config|String to replace/u);
});

test('sleep, interactive waits, lock contention and model backoff do not trigger idle incidents', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const watch = createRunHealth();
  const task = {};
  function check(phase, execution) {
    t.mock.timers.tick(reviewInterval);
    return watch.review(task, phase, execution);
  }
  t.mock.timers.tick(3_600_000);
  assert.equal(check('model'), undefined);
  for (const phase of ['question', 'approval', 'queued', 'waiting-workspace-write', 'stopping']) {
    for (let index = 0; index < 50; index++) assert.equal(check(phase), undefined);
  }
  const retryAt = new Date(Date.now() + 900_000).toISOString();
  for (let index = 0; index < 50; index++) assert.equal(check('model', { retryAt }), undefined);
  for (let index = 0; index < 50; index++) {
    watch.activity();
    assert.equal(check('model', { stage: 'compacting' }), undefined);
  }
});

test('active parallel tools and subagents cannot mask a stalled sibling', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const watch = createRunHealth();
  const at = new Date().toISOString();
  const task = { activity: [{ id: 'one', state: 'running', updatedAt: at }, { id: 'two', state: 'running', updatedAt: at }] };
  function check() {
    t.mock.timers.tick(reviewInterval);
    watch.activity('one');
    return watch.review(task, 'tool');
  }
  for (let index = 0; index < 40; index++) assert.equal(check(), undefined);
  const first = check();
  assert.equal(first.code, 'tool');
  assert.equal(check().alertId, first.alertId);
  watch.finishTool('two');
  task.activity.pop();
  assert.equal(check(), undefined);
  task.subagents = [{ id: 'child', at, state: 'running' }];
  assert.equal(check(), undefined);
  assert.equal(check().code, 'child');
  task.subagents[0].lastActivityAt = new Date().toISOString();
  assert.equal(check(), undefined);
});
