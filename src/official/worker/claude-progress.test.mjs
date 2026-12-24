import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeProgress } from './claude-progress.mjs';

test('projects foreground Claude subagent runs and preserves their originating input and parent', async () => {
  const events = [];
  const progress = createClaudeProgress(new Set(['first-input', 'other-input']), event => events.push(event));
  const task = (subtype, fields) => progress.observe({ type: 'system', subtype, ...fields });
  await progress.observe({ type: 'assistant', user_message_uuids: ['first-input', 'third-party'],
    message: { content: [{ type: 'tool_use', id: 'launch', name: 'Agent' }] } });
  await task('task_started', { task_id: 'parent', task_type: 'local_agent', run_id: 'run-1', tool_use_id: 'launch',
    description: 'Check the viewport', subagent_type: 'general-purpose', is_backgrounded: false });
  await task('task_started', { task_id: 'other', task_type: 'local_bash', description: 'Run tests' });
  await task('task_started', { task_id: 'detached', task_type: 'local_agent', is_backgrounded: true });
  await progress.observe({ type: 'assistant', user_message_uuid: 'other-input', parent_tool_use_id: 'launch' });
  await task('task_started', { task_id: 'nested', task_type: 'local_agent', parent_task_id: 'parent' });
  await task('task_progress', { task_id: 'parent', run_id: 'run-1', description: 'Reading fixture.txt',
    last_tool_name: 'Read', usage: { duration_ms: 50, tool_uses: 1 } });
  await task('task_updated', { task_id: 'parent', run_id: 'run-1', patch: { status: 'completed' } });
  await task('task_progress', { task_id: 'parent', run_id: 'run-1', last_tool_name: 'Late' });
  await progress.finishTool({ tool_use_id: 'launch', tool_name: 'Agent', tool_response: { agentId: 'parent',
    status: 'completed', content: [{ type: 'text', text: 'Viewport checked' }, { type: 'thinking', text: 'Hidden' }],
    totalDurationMs: 100, totalToolUseCount: 2 } });
  await task('task_notification', { task_id: 'nested', status: 'stopped' });
  await task('task_started', { task_id: 'parent', task_type: 'local_agent', run_id: 'run-2' });
  await task('task_notification', { task_id: 'parent', run_id: 'run-1', status: 'failed' });
  await task('task_notification', { task_id: 'parent', run_id: 'run-2', status: 'failed' });
  await task('task_started', { task_id: 'another', task_type: 'local_agent', tool_use_id: 'second-call' });
  await task('task_notification', { task_id: 'another', status: 'completed', summary: 'Verified notification' });
  await progress.finishTool({ tool_use_id: 'second-call', tool_name: 'Agent', tool_response: { agentId: 'another',
    status: 'completed', content: [{ type: 'text', text: 'Child result with SDK metadata' }], totalDurationMs: 20 } });

  assert.deepEqual(events.map(({ id, state }) => [id, state]), [
    ['parent', 'running'], ['nested', 'running'], ['parent', 'running'], ['parent', 'completed'],
    ['parent', 'completed'], ['nested', 'interrupted'], ['parent', 'running'], ['parent', 'failed'],
    ['another', 'running'], ['another', 'completed'], ['another', 'completed'],
  ]);
  const { phaseSince, lastActivityAt, ...start } = events[0];
  assert.deepEqual(start, { type: 'subagent', id: 'parent', runId: 'run-1', toolUseId: 'launch',
    label: 'Check the viewport', agentType: 'general-purpose', inputIds: ['first-input'], state: 'running', phase: 'waiting-model' });
  assert.equal(phaseSince, lastActivityAt);
  assert.equal(events[1].parentId, 'parent');
  assert.deepEqual(events[1].inputIds, ['first-input']);
  assert.equal(events[2].lastTool, 'Read');
  assert.equal(events[4].summary, 'Viewport checked');
  assert.equal(events[4].durationMs, 100);
  assert.equal(events[4].toolCount, 2);
  assert.equal(events.at(-1).summary, 'Verified notification');
});

test('attributes model output, retries and overlapping tools to their own Claude child', async () => {
  const events = [];
  const progress = createClaudeProgress(new Set(), event => events.push(event));
  const start = (id, call) => progress.observe({
    type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: id, tool_use_id: call,
  });
  const latest = id => events.findLast(event => event.id === id);
  await start('css', 'css-call');
  await start('html', 'html-call');
  await progress.modelActivity({ type: 'start', requestId: 'unowned' });
  await progress.modelActivity({ type: 'output', requestId: 'unowned', outputKind: 'reasoning' });
  assert.equal(latest('css').phase, 'waiting-model');

  const seedCss = { id: 'css-seed', agentId: 'css', tool: 'Read' };
  const seedHtml = { id: 'html-seed', agentId: 'html', tool: 'Read' };
  for (const tool of [seedCss, seedHtml]) {
    await progress.beginChildTool(tool);
    await progress.settleChildTool({ ...tool, state: 'completed' });
  }
  await progress.modelActivity({ type: 'start', requestId: 'ambiguous', toolResultIds: ['css-seed', 'html-seed'] });
  await progress.modelActivity({ type: 'output', requestId: 'ambiguous', outputKind: 'reasoning' });
  assert.equal(latest('css').phase, 'waiting-model');
  await progress.modelActivity({ type: 'start', requestId: 'css-response', toolResultIds: ['css-seed'] });
  await progress.modelActivity({ type: 'output', requestId: 'css-response', outputKind: 'reasoning' });
  assert.equal(latest('css').phase, 'reasoning');
  assert.equal(latest('html').phase, 'waiting-model');
  await progress.modelActivity({ type: 'start', requestId: 'html-response', toolResultIds: ['html-seed'] });
  await progress.modelActivity({ type: 'output', requestId: 'html-response', outputKind: 'reasoning' });
  assert.equal(latest('html').phase, 'reasoning');
  await progress.modelActivity({ type: 'output', requestId: 'html-response', outputKind: 'text' });
  assert.equal(latest('html').phase, 'receiving-text');

  const grep = { id: 'grep', agentId: 'css', tool: 'Grep', target: 'site.html' };
  const read = { id: 'read', agentId: 'css', tool: 'Read', target: 'site.html' };
  await progress.beginChildTool(grep);
  await progress.beginChildTool(read);
  await progress.settleChildTool({ ...read, state: 'completed' });
  const parallel = latest('css');
  assert.equal(parallel.phase, 'running-tool');
  assert.equal(parallel.activeTool, 'Grep');
  assert.equal(parallel.toolState, 'completed');
  assert.equal(parallel.toolTarget, 'site.html');
  await progress.settleChildTool({ ...grep, state: 'failed' });
  assert.equal(latest('css').phase, 'waiting-model');
  assert.equal(latest('css').activeTool, undefined);
  assert.equal(latest('css').toolState, 'failed');
  await progress.observe({ type: 'tool_progress', subagent_retry: { agent_id: 'css', attempt: 1, max_retries: 2 } });
  assert.equal(latest('css').phase, 'retrying-model');
  assert.equal(latest('css').retryAttempt, 1);
  await progress.modelActivity({ type: 'start', requestId: 'css-retry', toolResultIds: ['grep'] });
  await progress.modelActivity({ type: 'output', requestId: 'css-retry', outputKind: 'reasoning' });
  assert.equal(latest('css').phase, 'reasoning');
  await progress.observe({ type: 'system', subtype: 'task_notification', task_id: 'css', status: 'completed' });
  await progress.modelActivity({ type: 'output', requestId: 'css-retry', outputKind: 'text' });
  assert.equal(latest('css').state, 'completed');
  assert.equal(latest('html').phase, 'receiving-text');
});

test('conflicting child tool IDs and superseded model responses never claim another child’s progress', async () => {
  const events = [];
  const progress = createClaudeProgress(new Set(), event => events.push(event));
  for (const agentId of ['first', 'second']) {
    await progress.observe({ type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: agentId });
    for (const id of [agentId, 'shared']) {
      const tool = { agentId, id, tool: 'Read' };
      await progress.beginChildTool(tool);
      await progress.settleChildTool({ ...tool, state: 'completed' });
    }
  }
  const start = (requestId, ...toolResultIds) => progress.modelActivity({ type: 'start', requestId, toolResultIds });
  await start('ambiguous', 'shared', 'first');
  await start('old', 'first');
  await start('current', 'first');
  events.length = 0;
  for (const requestId of ['ambiguous', 'old']) {
    await progress.modelActivity({ type: 'output', requestId, outputKind: 'text' });
    await progress.modelActivity({ type: 'end', requestId });
  }
  await progress.modelActivity({ type: 'output', requestId: 'current', outputKind: 'reasoning' });
  await progress.modelActivity({ type: 'end', requestId: 'current' });
  assert.deepEqual(events.map(({ id, phase }) => [id, phase]), [['first', 'reasoning'], ['first', 'waiting-next']]);
});

test('projects only acknowledged checklist changes in the main Claude thread', async () => {
  const events = [];
  const progress = createClaudeProgress(new Set(['first-input', 'next-input']), event => events.push(event));
  await progress.observe({ type: 'assistant', user_message_uuid: 'first-input', message: {
    content: [{ type: 'tool_use', id: 'create', name: 'TaskCreate' }],
  } });
  await progress.observe({ type: 'stream_event', user_message_uuid: 'next-input', event: {} });
  await progress.finishTool({ tool_name: 'TaskCreate', tool_use_id: 'create', tool_input: { subject: 'Before validation' },
    tool_response: { task: { id: '1', subject: 'Inspect layout' } } });
  await progress.finishTool({ tool_name: 'TaskUpdate', tool_use_id: 'update', tool_input: { status: 'completed' },
    tool_response: { success: false, taskId: '1' } });
  await progress.finishTool({ tool_name: 'TaskUpdate', tool_use_id: 'update', tool_input: { subject: 'Review layout' },
    tool_response: { success: true, taskId: '1', updatedFields: ['subject', 'status'],
      statusChange: { from: 'pending', to: 'in_progress' } } });
  await progress.finishTool({ tool_name: 'TaskUpdate', prompt_id: 'next-input', tool_input: { status: 'deleted' },
    tool_response: { success: true, taskId: '1', updatedFields: ['status'] } });
  await progress.finishTool({ tool_name: 'TaskGet', tool_response: { task: null } });
  await progress.finishTool({ tool_name: 'TaskGet', tool_response: { task: { id: '5', subject: 'Persisted', status: 'completed' } } });
  await progress.finishTool({ tool_name: 'TaskList', tool_response: { tasks: [{ id: 'bad' }] } });
  await progress.finishTool({ tool_name: 'TaskList', tool_response: { tasks: [] } });
  await progress.finishTool({ tool_name: 'TodoWrite', agent_id: 'child', tool_response: { newTodos: [] } });
  await progress.finishTool({ tool_name: 'TodoWrite', tool_response: { newTodos: [{ content: 'Other checklist', status: 'pending' }] } });

  assert.deepEqual(events, [
    { type: 'checklist', operation: 'create', item: { id: '1', content: 'Inspect layout', status: 'pending' }, inputIds: ['first-input'] },
    { type: 'checklist', operation: 'update', item: { id: '1', content: 'Review layout', status: 'in_progress' },
      inputIds: ['next-input'], inferredInputIds: true },
    { type: 'checklist', operation: 'update', item: { id: '1', status: 'deleted' }, inputIds: ['next-input'], inferredInputIds: true },
    { type: 'checklist', operation: 'update', item: { id: '5', content: 'Persisted', status: 'completed' },
      inputIds: ['next-input'], inferredInputIds: true, readOnly: true },
    { type: 'checklist', operation: 'snapshot', items: [], inputIds: ['next-input'], inferredInputIds: true, readOnly: true },
    { type: 'checklist', operation: 'snapshot', items: [{ id: 'todo:0', content: 'Other checklist', status: 'pending' }],
      inputIds: ['next-input'], inferredInputIds: true },
  ]);
});
