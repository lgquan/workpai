import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTaskMonitor } from './task-monitor.mjs';

const item = { runId: 'first', workspaceId: 'workspace', directory: 'project', conversationId: 'chat', origin: 'marina', destination: 'desktop' };

test('monitor recovers exact turns, deduplicates interaction alerts and drops inaccessible or cancelled watches', async t => {
  let saved;
  const events = new Map();
  const ctx = { storageDomain: { open: async () => ({ table: () => ({ get: () => structuredClone(saved),
    put: (_, rows) => { saved = structuredClone(rows); } }) }) },
    on(name, fn) { events.set(name, fn); return () => events.delete(name); }, logger: console };
  const runs = new Map([[item.runId, { phase: 'question', questions: [{ id: 'a' }] }]]);
  const deliveries = [];
  const start = () => createTaskMonitor(ctx, { read: row => runs.get(row.runId),
    deliver: async (row, run, id, valid) => {
      assert.ok(valid());
      deliveries.push([row.runId, run.phase, id]);
      return run.phase === 'failed' ? 'retry' : 'sent';
    } });
  let monitor = await start();
  t.after(() => monitor.close());
  await Promise.all([monitor.follow(item), monitor.follow(item)]);
  await delay(200);
  assert.equal(saved.length, 1);
  assert.equal(deliveries.length, 1);
  await monitor.close();
  monitor = await start();
  await delay(200);
  assert.equal(deliveries.length, 1);
  runs.set('first', { phase: 'failed', status: 'failed' });
  events.get('workpai/project-worker-changed')('chat');
  await delay(200);
  assert.equal(saved.length, 1);
  monitor.refresh();
  await delay(200);
  assert.equal(deliveries.length, 3);
  assert.equal(deliveries[1][2], deliveries[2][2]);
  await monitor.cancel('first', 'desktop');
  await monitor.follow({ ...item, runId: 'gone' });
  runs.set('second', { phase: 'completed', status: 'completed' });
  await monitor.follow({ ...item, runId: 'second' });
  await delay(200);
  assert.equal(deliveries.length, 4);
  assert.equal(deliveries.at(-1)[0], 'second');
  assert.deepEqual(saved, []);
});
