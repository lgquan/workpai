import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeProgress } from './claude-progress.mjs';
import { workerSubagentEvent, workerSubagentProjection, workerTodoProjection } from './native-progress.mjs';
import { groupSubagentProgress, interruptWorkerSubagents, latestWorkerChecklist,
  updateGroupChecklist, updateWorkerChecklist, updateWorkerSubagent } from './worker-progress.mjs';

const at = second => new Date(second * 1000).toISOString();
const scope = { sessionId: 'session', promptId: 'prompt', inputIds: ['first'], groupDispatch: true, at: at(1) };
const item = { id: 'a', content: 'Check files', status: 'pending' };

test('a subagent that acquires a run ID settles its original progress row', async () => {
  const task = { id: 'task', activity: [{ id: 'call', state: 'completed' }] };
  const scope = { sessionId: 'session', promptId: 'prompt', inputIds: ['prompt'], groupDispatch: true };
  const progress = createClaudeProgress(new Set(scope.inputIds), event => {
    updateWorkerSubagent(task, event, { ...scope, at: new Date().toISOString() });
  });
  const start = { type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'child',
    tool_use_id: 'call', description: 'Check files' };
  await progress.observe({ ...start, is_backgrounded: false });
  const first = task.subagents[0];
  await progress.observe({ ...start, is_backgrounded: true, run_id: 'run-1' });
  assert.equal(first.runId, 'run-1');
  await progress.observe({ type: 'system', subtype: 'task_notification', task_id: 'child',
    run_id: 'run-1', status: 'completed', summary: 'Verified' });
  assert.equal(task.subagents.length, 1);
  assert.equal(task.subagents[0], first);
  assert.equal(first.id, 'subagent:task:prompt:child');
  assert.equal(first.state, 'completed');
  assert.equal(first.summary, 'Verified');
  assert.deepEqual(groupSubagentProgress(task, 'session', 'prompt'), { running: 0, phase: 'summarizing' });
});

test('late run IDs enrich a single subagent and stale progress cannot reopen a terminal run', () => {
  const task = { id: 'task' };
  const update = (fields, second) => updateWorkerSubagent(task, { type: 'subagent', id: 'child', state: 'running', ...fields },
    { ...scope, at: at(second) });
  assert.equal(update({ id: 'invalid id' }, 1), false);
  assert.equal(update({ parentId: 'child', toolCount: 3, durationMs: 500, activeTool: 'Read', phase: 'running-tool' }, 1), true);
  const first = task.subagents[0];
  assert.equal(update({ runId: 'run-1', parentId: 'parent', toolCount: 1, durationMs: 20, activeTool: '', phase: 'unknown' }, 2), true);
  assert.equal(task.subagents.length, 1);
  assert.equal(task.subagents[0], first);
  assert.equal(first.id, 'subagent:task:prompt:child');
  assert.equal(first.parentId, 'parent');
  assert.equal(first.toolCount, 3);
  assert.equal(first.durationMs, 500);
  assert.equal(first.activeTool, undefined);
  assert.equal(first.phase, 'running-tool');
  assert.equal(update({ runId: 'run-1', state: 'completed' }, 3), true);
  assert.equal(update({ runId: 'run-1', state: 'completed', summary: 'done' }, 4), true);
  assert.equal(update({ runId: 'run-1', state: 'failed' }, 5), false);
  assert.equal(update({ runId: 'run-1' }, 6), false);
  assert.equal(update({ runId: 'run-2' }, 7), true);
  assert.deepEqual(groupSubagentProgress(task, 'session', 'first'), { running: 1, phase: 'waiting' });
  interruptWorkerSubagents(task, at(8));
  assert.deepEqual(task.subagents.map(row => [row.runId, row.state, row.finishedAt, row.summary]), [
    ['run-1', 'completed', at(3), 'done'], ['run-2', 'interrupted', at(8), undefined],
  ]);
});

test('checklist snapshots replace atomically, coalesce shared input IDs and preserve older turns', () => {
  const task = { id: 'task' };
  const update = (change, second, inputIds) => updateWorkerChecklist(task, [task], { type: 'checklist', ...change },
    { ...scope, inputIds, at: at(second) });
  assert.equal(update({ operation: 'create', item }, 1, ['first']), true);
  const first = latestWorkerChecklist([task], 'session');
  assert.equal(update({ operation: 'snapshot', items: [item, { ...item, id: 'b', status: 'invalid' }] }, 2, ['first']), false);
  assert.equal(update({ operation: 'update', item: { id: 'missing', status: 'deleted' } }, 2, ['first']), false);
  assert.equal(update({ operation: 'snapshot', items: [item] }, 2, ['first']), false);
  assert.deepEqual(first.items, [item]);
  assert.equal(first.updatedAt, at(1));
  assert.equal(update({ operation: 'update', item: { id: item.id, status: 'completed' } }, 3, ['first', 'second', 'second']), true);
  assert.deepEqual(first.inputIds, ['first', 'second']);
  assert.equal(update({ operation: 'update', item: { id: item.id, status: 'deleted' } }, 3, ['third']), true);
  assert.deepEqual(first.items, [{ ...item, status: 'completed' }]);
  assert.deepEqual(latestWorkerChecklist([task], 'session').items, []);
  assert.equal(latestWorkerChecklist([task], 'other'), undefined);
});

test('a dispatch cannot delete or import another session’s items even with matching checklist IDs', () => {
  const task = {};
  const remove = { type: 'checklist', operation: 'update', item: { id: item.id, status: 'deleted' } };
  assert.equal(updateGroupChecklist(task, { type: 'checklist', operation: 'create', item }, 'a'), true);
  assert.equal(updateGroupChecklist(task, remove, 'b'), false);
  assert.equal(updateGroupChecklist(task, { ...remove, readOnly: true }, 'a'), false);
  assert.deepEqual(task.groupChecklist, { sessionId: 'a', items: [item] });
  assert.equal(updateGroupChecklist(task, remove, 'a'), true);
  assert.deepEqual(task.groupChecklist.items, []);
});

test('native progress rejects invalid records and clears one call without mutating a prior view', () => {
  const projection = workerSubagentProjection;
  const event = (callId, progress) => ({ type: workerSubagentEvent, data: { callId, progress } });
  const child = { state: 'running', phase: 'reasoning', at: at(1) };
  const first = projection.apply(projection.init(), event('a', child));
  const second = projection.apply(first, event('b', child));
  assert.equal(projection.apply(second, { type: 'turn/start' }), second);
  assert.throws(() => projection.apply(second, event('a', { ...child, retryAttempt: -1 })), { name: 'ZodError' });
  assert.throws(() => projection.apply(second, event('a', { ...child, phase: 'unknown' })), { name: 'ZodError' });
  assert.deepEqual(projection.apply(second, event('a', null)), { b: child });
  assert.deepEqual(projection.wire.view(second), { a: child, b: child });

  const todos = workerTodoProjection.apply(null, { type: 'todo/write', data: { todos: [item] } });
  assert.deepEqual(todos, [{ content: item.content, status: item.status }]);
  assert.equal(workerTodoProjection.apply(todos, event('a', null)), todos);
  assert.equal(workerTodoProjection.apply(todos, { type: 'turn/start' }), null);
});
