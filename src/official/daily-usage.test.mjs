import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { observeModelUsage, openDailyUsage } from './daily-usage.mjs';
import { openWorkerState } from './worker/worker-state.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-daily-usage-'));
  let journal;
  let workers;
  t.after(async () => {
    await journal?.close();
    workers?.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    open() {
      journal = openDailyUsage(root, assert.fail);
      return journal;
    },
    async seed(tasks) {
      workers = await openWorkerState(root, () => ({ tasks }));
      return workers;
    },
  };
}

test('gateway and DSH cache buckets count once, including after a restart and a late receipt', async t => {
  const { open } = await fixture(t);
  let journal = open();
  const startedAt = Date.now();
  const receipt = { requestId: 'worker', startedAt, success: true };
  const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800, reasoningTokens: 70 };
  journal.record(receipt);
  journal.record({ ...receipt, usage });
  await journal.close();
  journal = open();
  journal.record({ ...receipt, usage });
  const observe = observeModelUsage(journal.record);
  const chunks = [{ type: 'usage', usage: { inputTokens: 150, outputTokens: 2 } },
    { type: 'usage', usage: { ...usage, inputTokens: 180, cacheWriteTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' } }];
  assert.deepEqual(await Array.fromAsync(observe({}, () => chunks)), chunks);
  const snapshot = await journal.response().json();
  assert.deepEqual(snapshot.days, [{ day: snapshot.since, requests: 2, tokens: 2200, known: 2, successes: 2 }]);
});

test('missing data, reported zero and failures stay distinct and use the local start date', async t => {
  const { open } = await fixture(t);
  const journal = open();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(23, 59, 59, 999);
  journal.record({ requestId: 'missing', startedAt: yesterday, success: true });
  journal.record({ requestId: 'zero', startedAt: Date.now(), success: true, usage: { inputTokens: 0, outputTokens: 0 } });
  journal.record({ requestId: 'old', startedAt: 1, success: true });
  const observe = observeModelUsage(journal.record);
  await Array.fromAsync(observe({}, () => [{ type: 'finish', reason: { kind: 'error' } }]));
  const { days, since } = await journal.response().json();
  assert.equal(days.length, 2);
  assert.deepEqual(days[0], { day: yesterday.toLocaleDateString('sv-SE'), requests: 1, known: 0, tokens: 0, successes: 1 });
  assert.deepEqual(days[1], { day: since, requests: 2, known: 1, tokens: 0, successes: 1 });
});

test('backfill crosses batches, deduplicates Worker replays and distinguishes Marina retry attempts', async t => {
  const { seed, open } = await fixture(t);
  const time = Date.now() - 60000;
  const usage = { inputTokens: 12, outputTokens: 3, complete: true };
  const sample = { requestId: 'shared', startedAt: new Date(time).toISOString(), usage };
  const tasks = Array.from({ length: 18 }, (_, index) => ({ id: `worker-${index}`, workspace: tmpdir(),
    turnMetrics: [{ usage, requests: [{ ...sample, requestId: `step-${index}` }, sample] }] }));
  const store = await seed(tasks);
  const router = {
    async *usageHistory() {
      const data = { turn: 1, step: 2, stream: [{ time, chunk: { type: 'usage', usage } }] };
      yield { id: 'marina', events: [
        { type: 'assistant/attempt', data }, { type: 'llm/retry-started', data },
        { type: 'assistant/attempt', data }, { type: 'assistant/message', data },
        { type: 'assistant/message', time: Date.now() + 1000, data: { turn: 2, step: 1, usage } },
      ] };
    },
  };
  let journal = open();
  journal.record(sample);
  await journal.start(store, router);
  await journal.close();
  journal = open();
  await journal.start({}, {});
  const result = await journal.response().json();
  assert.equal(result.partial, false);
  assert.equal(result.days[0].requests, 21);
  assert.equal(result.days[0].tokens, 315);
});
