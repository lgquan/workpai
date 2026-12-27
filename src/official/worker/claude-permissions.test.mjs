import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sdkMemoryOptions, sdkWorkerOptions } from '../generated/worker/claude-options.js';
import { sdkPermissions } from '../generated/worker/claude-permissions.js';
import { bindToolPolicy } from '../generated/worker/claude-tool-policy.js';
import { manageSkillTool } from './claude-skill-tools.mjs';
import { normalizeWorkerAnswers, normalizeWorkerQuestions } from './user-questions.mjs';

function policy(signal, overrides = {}) {
  return {
    signal, onProgress() {}, onStart() {}, async beforeTool() {}, async onSuccess() {}, async onFailure() {},
    async decide(name, input) { if (name === 'Read') return input; },
    ...overrides,
  };
}

const input = { file_path: 'out.txt', content: 'hello' };
const fileEvent = id => ({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: input, tool_use_id: id });
const targetFor = async () => ({ field: 'file_path', path: '/test/out.txt', relativePath: 'out.txt', workspaceEntry: { dev: 1n, ino: 2n } });

test('file hooks claim one decision per call, even during concurrent SDK retries', async t => {
  const calls = [];
  const writes = [];
  const answer = Promise.withResolvers();
  const { hooks, canUseTool } = sdkPermissions(policy(t.signal, {
    files: { targetFor, async request({ toolUseId }) {
      calls.push(toolUseId);
      return toolUseId === 'first' && await answer.promise;
    } },
    async beforeTool(_name, updated, id) { writes.push({ id, updated }); },
  }));
  const [handler] = hooks.PreToolUse;
  assert.equal(handler.timeout, 600);
  assert.equal(handler.onFailure, 'block');
  const pre = async event => (await handler.hooks[0](event, event.tool_use_id, { signal: t.signal })).hookSpecificOutput;
  const first = pre(fileEvent('first'));
  assert.equal((await pre(fileEvent('first'))).permissionDecision, 'deny');
  answer.resolve(true);
  assert.equal((await first).permissionDecision, 'allow');
  assert.equal((await pre(fileEvent('first'))).permissionDecision, 'deny');
  assert.equal((await pre(fileEvent('second'))).permissionDecision, 'deny');
  assert.equal((await pre(fileEvent('invalid id'))).permissionDecision, 'deny');
  assert.equal((await pre({ ...fileEvent('malformed'), tool_input: [] })).permissionDecision, 'deny');
  assert.equal((await canUseTool('Write', input, { signal: t.signal, toolUseID: 'first', requestId: 'again' })).behavior, 'deny');
  assert.deepEqual(calls, ['first', 'second']);
  assert.deepEqual(writes, [{ id: 'first', updated: { ...input, file_path: '/test/out.txt' } }]);
});

test('approval timeout and run cancellation ignore a late allow before reserving a write', async () => {
  for (const timeout of [true, false]) {
    const run = new AbortController();
    const hook = new AbortController();
    const started = Promise.withResolvers();
    const approval = Promise.withResolvers();
    const effects = [];
    const { hooks } = sdkPermissions(policy(run.signal, {
      files: { targetFor, async request({ signal }) {
        started.resolve(signal);
        return approval.promise;
      } },
      async reserveWrite() { effects.push('reserve'); },
      async beforeTool() { effects.push('write'); },
    }));
    const first = hooks.PreToolUse[0].hooks[0](fileEvent('first'), 'first', { signal: hook.signal });
    const combined = await started.promise;
    if (timeout) hook.abort(new DOMException('Approval expired', 'TimeoutError'));
    else run.abort();
    assert.equal(combined.aborted, true);
    approval.resolve(true);
    assert.equal((await first).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(effects, []);
  }
});

test('question callbacks discard model answers and reject repeated or cancelled requests', async t => {
  const rows = [{ header: 'Plan', question: 'Choose', multiSelect: false,
    options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }];
  const questions = { questions: rows, answers: { Choose: 'From model' } };
  const cancel = new AbortController();
  const requested = [];
  const { canUseTool, hooks } = sdkPermissions(policy(t.signal, {
    questions: { normalizeWorkerQuestions, normalizeWorkerAnswers, async request({ toolUseId }) {
      requested.push(toolUseId);
      if (toolUseId === 'cancel') cancel.abort();
      return [{ selected: ['Yes'] }];
    } },
  }));
  const ask = (toolUseID, signal = t.signal) => canUseTool('AskUserQuestion', questions, { signal, toolUseID, requestId: 'request' });
  const result = await hooks.PreToolUse[0].hooks[0]({ ...fileEvent('one'), tool_name: 'AskUserQuestion', tool_input: questions },
    'one', { signal: t.signal });
  assert.equal(result.hookSpecificOutput.permissionDecision, 'ask');
  assert.deepEqual(await ask('one'), { behavior: 'allow', updatedInput: { questions: rows, answers: { Choose: 'Yes' } } });
  assert.equal((await ask('one')).behavior, 'deny');
  assert.equal((await ask('cancel', cancel.signal)).behavior, 'deny');
  assert.deepEqual(requested, ['one', 'cancel']);
});

test('Worker queries apply the current model window on resume without overriding memory or unconfigured SDK defaults', t => {
  const runtime = { abortController: new AbortController(), cwd: '/test', model: 'custom', env: {}, mcpServers: {} };
  const options = contextWindow => sdkWorkerOptions({ ...runtime, contextWindow, resume: 'existing-session',
    guidance: 'test', skills: [], tools: [], disallowedTools: [], projectWorker: true }, policy(t.signal, {}));
  for (const capacity of [100_000, 272_000, 1_000_000]) {
    const { settings, resume, env } = options(capacity);
    assert.equal(settings.autoCompactWindow, capacity);
    assert.equal(settings.autoCompactEnabled, true);
    assert.equal(resume, 'existing-session');
    assert.equal(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
  }
  for (const capacity of [32_768, 65_536]) {
    const { settings, env } = options(capacity);
    assert.equal(settings.autoCompactWindow, 100_000);
    assert.equal(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, String(capacity / 1_000));
    assert.deepEqual(runtime.env, {});
  }
  for (const capacity of [undefined, NaN, -1, 0, 100_000.5, Infinity]) {
    assert.equal(options(capacity).settings.autoCompactWindow, undefined);
    assert.equal(options(capacity).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
  }
  const memory = sdkMemoryOptions({ ...runtime, contextWindow: 272_000, allowedTools: [], persistSession: false, systemPrompt: 'test' });
  assert.equal(memory.settings.autoCompactWindow, undefined);
});

test('SDK permissions reject retired skill searches and unknown actions in ordinary and plan turns', async t => {
  const createToolPolicy = bindToolPolicy({ manageSkillTool, isSidebarBrowserTool: () => false });
  for (const reviewPlan of [false, true]) {
    const { decisionFor } = createToolPolicy({
      signal: t.signal, access: 'full-access', projectWorker: true, reviewPlan, skills: [], officeNames: [],
      skillManager: () => {}, projectSkills: { enabled: () => true },
    });
    const { canUseTool } = sdkPermissions(policy(t.signal, { decide: decisionFor }));
    const check = async action => (await canUseTool(manageSkillTool, { action }, { signal: t.signal })).behavior;
    assert.equal(await check('search'), 'deny');
    assert.equal(await check('unrecognized'), 'deny');
    for (const action of ['list', 'read', 'use']) assert.equal(await check(action), 'allow');
    assert.equal(await check('install'), reviewPlan ? 'deny' : 'allow');
  }
});

test('query options isolate memory and plan tools, preserving the SDK interruption reason', async t => {
  const runtime = { abortController: new AbortController(), cwd: '/test', model: 'test', env: {}, mcpServers: {} };
  const memory = sdkMemoryOptions({ ...runtime, allowedTools: ['lookup'], systemPrompt: 'test', persistSession: false });
  assert.equal(memory.permissionMode, 'dontAsk');
  assert.equal(memory.hooks.PreToolUse[0].onFailure, 'block');
  const memoryPre = memory.hooks.PreToolUse[0].hooks[0];
  assert.equal((await memoryPre(fileEvent('write'))).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await memoryPre({ ...fileEvent('read'), tool_name: 'lookup' })).hookSpecificOutput.permissionDecision, 'allow');
  const states = [];
  const worker = sdkWorkerOptions({ ...runtime, reviewPlan: true, planInstructions: 'Plan only.', projectWorker: true,
    guidance: 'test', skills: [], tools: ['Read'], disallowedTools: ['Write'], fullAccess: false, includePartialMessages: true },
    policy(t.signal, { async onFailure(event, state) { states.push([event.tool_use_id, state]); } }));
  assert.equal(worker.permissionMode, 'plan');
  assert.equal(worker.planModeInstructions, 'Plan only.');
  assert.equal(worker.settings.disableSkillShellExecution, true);
  assert.deepEqual(worker.settingSources, []);
  const failure = worker.hooks.PostToolUseFailure[0].hooks[0];
  for (const interrupted of [false, true]) {
    await failure({ ...fileEvent('failed'), hook_event_name: 'PostToolUseFailure', error: 'failed', is_interrupt: interrupted });
  }
  assert.deepEqual(states, [['failed', 'failed'], ['failed', 'interrupted']]);
});
