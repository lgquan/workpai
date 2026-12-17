import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeliveryEvidence, toolDeliveryEvidence } from './delivery-evidence.mjs';

const commandTool = 'mcp__workpai_workspace__pwsh';
const patchTool = 'mcp__workpai_workspace__apply_patch';
const historyTool = 'mcp__workpai_workspace__save_from_history';
const ledgerTool = 'mcp__workpai_project_ledger__update_project_ledger';
const report = { exitCode: 0, timedOut: false, stdout: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\n', stderr: '' };
const receipt = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const completed = { type: 'activity', state: 'completed' };
function runTests(tracker, command = 'node --test', result = report) {
  const evidence = toolDeliveryEvidence(commandTool, { command }, receipt(result), 'completed');
  tracker.observe({ ...completed, tool: commandTool, evidence });
}

test('a checkmark or model claim never replaces the missing test run in a mixed request', () => {
  const tracker = createDeliveryEvidence({ prompt: '改首页、完成英文适配、跑测试' });
  tracker.observe({ type: 'started', sessionId: 'session' });
  tracker.observe({ ...completed, tool: 'Edit', target: 'index.html' });
  tracker.observe({ ...completed, tool: 'Write', target: 'locales/en.json' });
  tracker.observe({ type: 'checklist', operation: 'snapshot', items: [{ id: 'tests', status: 'completed' }] });
  tracker.observe({ type: 'chat-turn', output: '改好了，所有测试均通过。' });
  const summary = tracker.summary();
  assert.match(summary, /已写入首页文件 index.html/u);
  assert.match(summary, /已写入英文资源 locales\/en.json/u);
  assert.match(summary, /测试待验证/u);
  assert.doesNotMatch(summary, /测试通过|用户已验收/u);
});

test('only explicit work is checked, and the current input outranks a prior conversation prompt', () => {
  for (const prompt of ['今天天气怎么样', '不要改首页，不用跑测试', '怎么运行测试？', 'How do I run tests?', "Don't run tests.", '用英文回答']) {
    const tracker = createDeliveryEvidence({ prompt });
    tracker.observe({ ...completed, tool: 'Write', target: 'index.html' });
    runTests(tracker);
    assert.equal(tracker.summary(), undefined);
  }
  const tracker = createDeliveryEvidence({ prompt: '改首页', attemptInputId: 'next', chatInputs: [{ id: 'next', text: 'Run the tests' }] });
  assert.match(tracker.summary(), /测试待验证/u);
  assert.doesNotMatch(tracker.summary(), /首页/u);
});

test('negated and historical work is excluded without losing the adjacent request', () => {
  for (const prompt of ['请更新首页，不需要跑测试', '改首页但无须跑测试', '改首页，没必要跑测试',
    'Update the homepage but don’t run tests', 'No need to run tests. Update the home page.']) {
    assert.equal(createDeliveryEvidence({ prompt }).summary(), '首页修改待验证。', prompt);
  }
  for (const prompt of ['帮我跑测试，不需要改首页', '不改首页，跑测试', '跑测试，暂不更新项目记录',
    '运行测试，但是不必再保存', 'Run tests without changing the homepage']) {
    assert.equal(createDeliveryEvidence({ prompt }).summary(), '测试待验证。', prompt);
  }
  for (const prompt of ['刚才我改首页了，跑测试也通过了', '请改首页，但暂时不要动，先评估', '不想运行测试']) {
    assert.equal(createDeliveryEvidence({ prompt }).summary(), undefined, prompt);
  }
});

test('the latest test outcome must match the latest write, even to the same file', () => {
  const tracker = createDeliveryEvidence({ prompt: '改首页，再运行单元测试' });
  const write = { ...completed, tool: 'Edit', target: 'src/pages/index.vue' };
  tracker.observe(write);
  runTests(tracker, 'node --test', { ...report, exitCode: 1 });
  assert.match(tracker.summary(), /测试命令执行失败/u);
  runTests(tracker);
  assert.match(tracker.summary(), /报告显示通过/u);
  tracker.observe(write);
  assert.match(tracker.summary(), /需重新验证/u);
  assert.doesNotMatch(tracker.summary(), /显示通过/u);
  runTests(tracker, 'node --test', { ...report, stdout: 'Tests: 2 passed, 2 total' });
  assert.match(tracker.summary(), /报告显示通过/u);
});

test('suspicious or compound commands and unsupported shell receipts cannot certify test success', () => {
  for (const command of ['echo npm test', 'npm test && echo done', 'npm test; exit 0', 'node --test | cat', 'pytest --collect-only', 'node --test --help']) {
    assert.equal(toolDeliveryEvidence(commandTool, { command }, receipt(report), 'completed'), undefined);
  }
  for (const override of [{ stdout: 'tests all passed' }, { timedOut: true }, { sandbox: { denied: true } },
    { truncated: true }, { exitCode: null }, { exitCode: '0' }, { stderr: 'FAIL test' }, { stdout: 'ℹ tests 10\nℹ pass 1\nℹ fail 0\n' }]) {
    const tracker = createDeliveryEvidence({ prompt: '执行测试' });
    runTests(tracker, 'node --test', { ...report, ...override });
    assert.match(tracker.summary(), /待验证/u);
    assert.doesNotMatch(tracker.summary(), /通过/u);
  }
  for (const response of [{ stdout: report.stdout, stderr: '', interrupted: false }, { ...report, backgroundTaskId: 'late' }]) {
    assert.equal(toolDeliveryEvidence('Bash', { command: 'node --test' }, response, 'completed').tests, 'unknown');
  }
});

test('a different suite cannot erase an error, and a concurrent edit invalidates an older check', () => {
  const tracker = createDeliveryEvidence({ prompt: '跑测试' });
  runTests(tracker, 'npm run test:unit', { ...report, exitCode: 1 });
  runTests(tracker, 'npm run test:e2e');
  assert.match(tracker.summary(), /执行失败/u);
  runTests(tracker, 'npm run test:unit');
  assert.match(tracker.summary(), /报告显示通过/u);
  const concurrent = createDeliveryEvidence({ prompt: '跑测试' });
  concurrent.observe({ type: 'activity', tool: commandTool, id: 'test', state: 'running' });
  concurrent.observe({ ...completed, tool: 'Write', id: 'write', target: 'home.html' });
  const evidence = toolDeliveryEvidence(commandTool, { command: 'node --test' }, receipt(report), 'completed');
  concurrent.observe({ ...completed, tool: commandTool, id: 'test', evidence });
  assert.match(concurrent.summary(), /需重新验证/u);
});

test('subsequent turns cannot provide proof for an already settled request', () => {
  const tracker = createDeliveryEvidence({ prompt: '跑测试', attemptInputId: 'original' });
  tracker.observe({ type: 'chat-turn', status: 'completed', inputIds: ['original'] });
  runTests(tracker);
  assert.match(tracker.summary(), /测试待验证/u);
});

test('patch evidence requires a matching receipt and drops deleted or moved artifacts', () => {
  const tracker = createDeliveryEvidence({ prompt: '更新首页，添加英文支持' });
  const apply = (input, changed) => {
    const response = [{ type: 'text', text: 'Success. Updated the following files:\n' + changed }];
    const evidence = toolDeliveryEvidence(patchTool, { input: '*** Begin Patch\n' + input + '\n*** End Patch' }, response, 'completed');
    tracker.observe({ ...completed, tool: patchTool, evidence });
  };
  apply('*** Add File: index.html\n+home', 'A other.txt');
  assert.match(tracker.summary(), /首页修改待验证/u);
  apply('*** Add File: index.html\n+home\n*** Add File: en.json\n+{}', 'A index.html\nA en.json');
  assert.match(tracker.summary(), /已写入首页文件.*已写入英文资源/u);
  apply('*** Delete File: en.json\n*** Update File: index.html\n*** Move to: old.html\n@@\n-home\n+old', 'D en.json\nM old.html');
  assert.match(tracker.summary(), /首页修改待验证.*英文适配待验证/u);
});

test('explicit file requests require the named workspace file and an acknowledged write', () => {
  const tracker = createDeliveryEvidence({ prompt: '请保存为报告.md' });
  for (const target of ['other.md', '../报告.md', 'D:\\secrets\\报告.md']) tracker.observe({ ...completed, tool: 'Write', target });
  tracker.observe({ ...completed, state: 'failed', tool: 'Edit', target: '报告.md' });
  tracker.observe({ ...completed, tool: 'Read', target: '报告.md' });
  assert.match(tracker.summary(), /文件写入待验证/u);
  const save = saved => toolDeliveryEvidence(historyTool, { action: 'save', path: '报告.md' }, receipt({ saved, path: '报告.md' }), 'completed');
  assert.equal(save(false), undefined);
  tracker.observe({ ...completed, tool: historyTool, evidence: save(true) });
  assert.match(tracker.summary(), /文件已写入 报告.md/u);
  assert.doesNotMatch(tracker.summary(), /secrets/u);
});

test('only current task writes supply ledger state and unfinished checklist items stay visible', () => {
  const tracker = createDeliveryEvidence({ prompt: '跑测试后同步项目记录' });
  const response = receipt({ task: { id: 'task', status: 'in_review', title: '保密' } });
  assert.equal(toolDeliveryEvidence('mcp__workpai_project_ledger__read_project_ledger', {}, response, 'completed'), undefined);
  assert.match(tracker.summary(), /项目记录更新待验证/u);
  tracker.observe({ ...completed, tool: ledgerTool, evidence: toolDeliveryEvidence(ledgerTool, {}, response, 'completed') });
  tracker.observe({ type: 'checklist', operation: 'create', item: { id: 'current', status: 'pending' } });
  assert.match(tracker.summary(), /测试待验证.*项目记录已更新.*待验收.*未完成项/u);
  tracker.observe({ type: 'checklist', operation: 'update', item: { id: 'current', status: 'completed' } });
  assert.doesNotMatch(tracker.summary(), /保密|未完成项/u);
});
