import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClaudeBackground } from './claude-background.mjs';

const child = { task_id: 'agent', run_id: 'run1', task_type: 'local_agent' };
const second = { task_id: 'shell', run_id: 'run2', task_type: 'local_bash' };
const started = frame => ({ type: 'system', subtype: 'task_started', is_backgrounded: true, ...frame });
const notified = (frame, status = 'completed') => ({ type: 'system', subtype: 'task_notification', ...frame, status });
const snapshot = (...tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });
const reply = (runId, result = 'Done') => ({
  type: 'result', subtype: 'success', result, usage: { input_tokens: 10, output_tokens: 2 },
  origin: { kind: 'task-notification', producer: 'session-task', runId },
});
const parent = { type: 'result', subtype: 'success', user_message_uuid: 'human', usage: { input_tokens: 15, output_tokens: 2 },
  result: 'Started' };

test('background events join early, reordered and coalesced replies to the original and steered inputs once', async () => {
  const events = [];
  const work = createClaudeBackground(event => events.push(event));
  await work.observe(snapshot(child, second));
  await work.observe(started({ ...child, tool_use_id: 'call' }));
  await work.observe(started(second));
  await work.observe(notified(second, 'failed'));
  await work.observe(snapshot(child));
  assert.equal(work.result(parent), undefined);
  assert.equal(work.result({ ...parent, user_message_uuid: 'steered' }), undefined);
  assert.equal(work.result(reply(undefined, 'Monitor output')), undefined);
  assert.ok(work.result(reply('other-run')).ignored);
  await work.observe(snapshot());
  await work.observe(notified({ ...child, run_id: 'run0' }));
  await work.observe(notified(child));
  await work.observe(notified(child));
  assert.equal(work.result(reply(second.run_id, '')), undefined);
  const settled = work.result(reply(child.run_id));
  assert.deepEqual(settled.message.user_message_uuids, ['human', 'steered']);
  assert.equal(settled.message.result, 'Done');
  assert.equal(settled.usage.inputTokens, 60);
  assert.ok(work.result(reply(child.run_id)).ignored);
  assert.deepEqual(events.filter(e => e.status !== 'running').map(e => [e.taskId, e.status]),
    [['shell', 'failed'], ['agent', 'completed']]);
  assert.equal(events.at(-1).toolUseId, 'call');
});

test('replaced runs cannot end or charge a new turn, even when the delayed result is an error', async () => {
  const events = [];
  const work = createClaudeBackground(event => events.push(event));
  await work.observe(started(child));
  work.result(parent);
  const resumed = { ...child, run_id: 'run2' };
  await work.observe(started(resumed));
  assert.deepEqual(events.map(e => [e.runId, e.status]),
    [['run1', 'running'], ['run1', 'interrupted'], ['run2', 'running']]);
  await work.observe(notified(child));
  assert.ok(work.result({ ...reply(child.run_id), is_error: true, subtype: 'error_during_execution',
    user_message_uuid: 'unrelated' }).ignored);
  await work.observe(notified(resumed));
  const answer = reply(resumed.run_id);
  assert.ok(work.result({ ...answer, origin: { ...answer.origin, producer: 'external' } }).ignored);
  const settled = work.result({ ...answer, origin: { kind: 'task-notification', runId: resumed.run_id } });
  assert.deepEqual(settled.message.user_message_uuids, ['human']);
  assert.equal(settled.usage.inputTokens, 25);
  assert.equal(settled.usage.complete, true);
});

test('a folded notification covers only its own run and waits for other background work', async () => {
  const work = createClaudeBackground(() => {});
  await work.observe(started(second));
  await work.observe(started(child));
  await work.observe(notified(second));
  await work.observe({ type: 'user', isReplay: true, parent_tool_use_id: null,
    origin: { kind: 'task-notification', producer: 'session-task', runId: second.run_id } });
  assert.equal(work.result(parent), undefined);
  await work.observe(notified(child));
  const final = work.result(reply(child.run_id, 'Both checks finished.'));
  assert.equal(final.message.result, 'Both checks finished.');
  assert.deepEqual(final.message.user_message_uuids, ['human']);
  assert.ok(work.result(reply(second.run_id)).ignored);
});

test('unrelated, premature and child replays cannot turn a progress reply into a final answer', async () => {
  const work = createClaudeBackground(() => {});
  const origin = { kind: 'task-notification', producer: 'session-task', runId: second.run_id };
  const replay = { type: 'user', isReplay: true, parent_tool_use_id: null, origin };
  await work.observe(started(second));
  await work.observe(replay);
  await work.observe(notified(second));
  await work.observe({ ...replay, origin: { ...origin, runId: 'old-run' } });
  await work.observe({ ...replay, origin: { ...origin, producer: 'external' } });
  await work.observe({ ...replay, origin: { ...origin, subkind: 'scheduled-trigger' } });
  await work.observe({ ...replay, origin: { kind: 'human' } });
  await work.observe({ ...replay, parent_tool_use_id: 'agent' });
  await work.observe({ ...replay, isReplay: false });
  assert.equal(work.result(parent), undefined);
  assert.equal(work.result(reply(second.run_id)).message.result, 'Done');
});

test('a missing parent cannot stand in for the actual background reply', async () => {
  const work = createClaudeBackground(() => {});
  await work.observe(started({ ...child, parent_task_id: 'no-longer-tracked' }));
  await work.observe(notified(child));
  assert.equal(work.result(parent), undefined);
  assert.equal(work.result(reply(child.run_id)).message.result, 'Done');
});

test('a child with its own parent needs a terminal notification and the root summary', async () => {
  const events = [];
  const work = createClaudeBackground(event => events.push(event));
  await work.observe(started(child));
  await work.observe(started({ ...second, parent_task_id: child.task_id }));
  assert.equal(work.result(parent), undefined);
  await work.observe(notified(second));
  assert.equal(events.at(-1).parentTaskId, child.task_id);
  await work.observe(notified(child));
  assert.equal(work.result(reply(child.run_id)).message.result, 'Done');
});

test('foreground tool answers arriving during backgrounding do not require a second model turn', async () => {
  const work = createClaudeBackground(() => {});
  await work.observe(started({ ...second, is_backgrounded: false, tool_use_id: 'call' }));
  await work.observe({ type: 'system', subtype: 'task_updated', ...second, patch: { is_backgrounded: true } });
  work.finishTool({ tool_use_id: 'call', tool_name: 'PowerShell', tool_response: { stdout: 'ready' } });
  await work.observe(notified(second));
  assert.equal(work.result(parent).message.result, 'Started');
});

test('only a missing notification or summary waits on a deadline, never the active job or model', async () => {
  const work = createClaudeBackground(() => {}, 10);
  async function* stream() {
    yield started(child);
    yield parent;
    await delay(25);
    yield notified(child);
    yield { type: 'system', subtype: 'status', status: 'requesting' };
    await delay(25);
    yield reply(child.run_id);
  }
  const completed = [];
  for await (const message of work.messages(stream())) {
    await work.observe(message);
    if (message.type === 'result') completed.push(work.result(message)?.message.result);
  }
  assert.deepEqual(completed, [undefined, 'Done']);

  for (const end of [notified(child), snapshot()]) {
    const waiting = createClaudeBackground(() => {}, 10);
    await waiting.observe(started(child));
    waiting.result(parent);
    await waiting.observe(end);
    await assert.rejects(waiting.messages({ async *[Symbol.asyncIterator]() { await delay(40); } }).next(), /最终回复/);
  }
});

test('child cancellation and missing reports never present an early reply as final delivery', async () => {
  for (const mode of ['empty', 'stop', 'restart']) {
    const work = createClaudeBackground(() => {});
    await work.observe(started(child));
    work.result(parent);
    if (mode === 'empty') {
      await work.observe(notified(child));
      assert.throws(() => work.result(reply(child.run_id, '')), /最终回复/);
    } else {
      await assert.rejects(work.observe({ ...notified(child, 'stopped'),
        ...(mode === 'restart' && { reason: 'worker_restart' }) }), /最终回复/);
    }
  }
});

test('SDK failure cancels outstanding runs once and records unconfirmed stops as interrupted', async () => {
  const events = [];
  const work = createClaudeBackground(e => events.push(e));
  const stopped = [];
  const run = { async stopTask(id) { stopped.push(id); } };
  await work.observe(started(child));
  await work.observe(started({ ...second, ambient: true }));
  work.result(parent);
  const error = work.result({ type: 'result', subtype: 'error_during_execution', is_error: true });
  assert.deepEqual(error.message.user_message_uuids, ['human']);
  await work.stop(run);
  await work.close(run);
  assert.deepEqual(stopped, ['agent']);
  assert.equal(events.at(-1).status, 'interrupted');
});
